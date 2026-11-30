import { corsResponse, jsonResponse, errorResponse } from '../_shared/cors.ts';
import { createAdminClient, getUserFromToken } from '../_shared/supabase.ts';
import { membershipWeekStart } from '../_shared/membershipWeek.ts';
import { notify, notifyMany } from '../_shared/notify.ts';
import { runInBackground } from '../_shared/background.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) return errorResponse('Unauthorized', 401);

  const user = await getUserFromToken(authHeader);
  if (!user) return errorResponse('Unauthorized', 401);

  const { session_id, membership_id, child_id } = await req.json() as {
    session_id: string;
    membership_id: string;
    child_id?: string; // set when booking a kids class for a child
  };

  const adminClient = createAdminClient();

  // The eligibility lookups don't depend on each other: run them together.
  const [blockedResult, membershipResult, sessionResult] = await Promise.all([
    adminClient.rpc('is_user_booking_blocked', { p_user_id: user.id }),
    // Verify membership belongs to this user and is usable
    // (cancelling memberships remain entitled to classes until period end)
    adminClient
      .from('memberships')
      .select('*')
      .eq('id', membership_id)
      .eq('student_id', user.id)
      .in('status', ['active', 'cancelling'])
      .maybeSingle(),
    adminClient
      .from('class_sessions')
      .select('session_date, start_time, teacher_id, capacity, class_templates(name, capacity, level)')
      .eq('id', session_id)
      .maybeSingle(),
  ]);

  if (blockedResult.error) return errorResponse('Failed to check booking eligibility', 500);
  if (blockedResult.data) {
    return errorResponse('You are blocked from booking classes this month due to 3 or more late cancellations.', 403);
  }

  if (membershipResult.error) return errorResponse('Failed to check membership', 500);
  const membership = membershipResult.data;
  if (!membership) return errorResponse('Membership not found or inactive', 403);

  if (sessionResult.error) return errorResponse('Failed to load session', 500);
  const session = sessionResult.data as any;
  if (!session) return errorResponse('Session not found', 404);

  // Kids classes take the child's kids membership; every other class takes the
  // account holder's own. The bookings trigger enforces the same.
  const isKidsClass = session.class_templates?.level === 'kids';
  if (isKidsClass) {
    if (!child_id || membership.tier !== 'kids' || membership.child_id !== child_id) {
      return errorResponse('Kids classes need an active kids membership for this child.', 403);
    }
  } else if (child_id || membership.tier === 'kids') {
    return errorResponse('Kids memberships only cover kids classes.', 403);
  }

  // Cash memberships become unusable once the 72-hour grace expires unconfirmed
  if (membership.payment_method === 'cash' && membership.payment_status === 'pending') {
    const { data: graceExpired, error: graceError } = await adminClient.rpc(
      'membership_cash_grace_expired',
      { p_membership_id: membership_id },
    );
    if (graceError) {
      console.error('membership_cash_grace_expired failed:', graceError);
      return errorResponse('Failed to check membership status.', 500);
    }
    if (graceExpired) {
      return errorResponse('Cash payment must be confirmed by a class leader to keep using your membership.', 403);
    }
  }

  // Check 2x/week quota (legacy tier)
  const weekStart = membershipWeekStart(session.session_date, session.start_time);
  if (membership.tier === 'two_per_week') {
    const { count } = await adminClient
      .from('membership_weekly_usage')
      .select('id', { count: 'exact', head: true })
      .eq('membership_id', membership_id)
      .eq('week_start', weekStart);

    if ((count ?? 0) >= 2) {
      return errorResponse('Weekly class quota reached (2/2). Upgrade to unlimited.', 400);
    }
  }

  // Insert booking
  const { data: booking, error: bookingError } = await adminClient
    .from('bookings')
    .insert({
      session_id,
      student_id: user.id,
      child_id: child_id ?? null,
      status: 'confirmed',
      payment_method: 'membership',
      payment_status: 'paid',
    })
    .select('id')
    .single();

  if (bookingError) {
    if (bookingError.code === '23505') return errorResponse('Already booked for this class.', 409);
    if (bookingError.hint === 'class_full') return errorResponse('Class is full', 409);
    if (bookingError.hint === 'waiver_required' || bookingError.hint === 'kids_membership_required') {
      return errorResponse(bookingError.message, 403);
    }
    throw bookingError;
  }

  // Record weekly usage (part of the booking, so it isn't deferred)
  if (membership.tier === 'two_per_week') {
    await adminClient.from('membership_weekly_usage').insert({
      membership_id,
      student_id: user.id,
      booking_id: booking.id,
      week_start: weekStart,
    });
  }

  // The booking is done: tell teacher + admins after responding, so the
  // student isn't kept waiting on push notifications.
  runInBackground('book-with-membership notifications', async () => {
    const [{ data: studentProfile }, { data: admins }] = await Promise.all([
      child_id
        ? adminClient.from('children').select('full_name').eq('id', child_id).single()
        : adminClient.from('profiles').select('full_name').eq('id', user.id).single(),
      adminClient.from('profiles').select('id').eq('role', 'admin'),
    ]);

    const sessionName = session.class_templates?.name ?? 'Class';
    const notifyIds: string[] = [];
    if (session.teacher_id) notifyIds.push(session.teacher_id);
    for (const a of admins ?? []) {
      if (!notifyIds.includes(a.id)) notifyIds.push(a.id);
    }

    await notifyMany({
      adminClient,
      userIds: notifyIds,
      type: 'class_joined',
      title: 'Student joined class',
      body: `${studentProfile?.full_name ?? 'A student'} booked ${sessionName} on ${session.session_date}.`,
      data: { sessionId: session_id },
    });

    // Check if class is now full
    const effectiveCapacity = session.capacity ?? session.class_templates?.capacity ?? 20;
    const { count: confirmedCount } = await adminClient
      .from('bookings')
      .select('id', { count: 'exact', head: true })
      .eq('session_id', session_id)
      .eq('status', 'confirmed');
    if (confirmedCount !== null && confirmedCount >= effectiveCapacity && session.teacher_id) {
      await notify({
        adminClient,
        userId: session.teacher_id,
        type: 'class_full',
        title: 'Class is full',
        body: `${sessionName} on ${session.session_date} has reached capacity (${effectiveCapacity}).`,
        data: { sessionId: session_id },
      });
    }
  });

  return jsonResponse({ booking_id: booking.id });
});
