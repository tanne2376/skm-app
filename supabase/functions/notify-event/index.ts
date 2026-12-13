import { corsResponse, jsonResponse, errorResponse } from '../_shared/cors.ts';
import { createAdminClient, getUserFromToken } from '../_shared/supabase.ts';
import { notifyMany } from '../_shared/notify.ts';

/**
 * Lightweight edge function for sending notifications from client-side events
 * that don't go through a server-side booking flow (1-to-1 creation, session
 * time changes).
 *
 * The caller must own what they're announcing: the 1-to-1's creator, or an
 * admin / the session's teacher for a time change. Otherwise any signed-in
 * user could push messages to every member.
 *
 * The cash events (class_booked_cash, one_to_one_booked_cash) are gone: cash
 * bookings are refused by the database, so older builds never reach them.
 */

type EventType =
  | 'one_to_one_created'
  | 'class_time_changed';

interface EventPayload {
  event: EventType;
  sessionId?: string;
  oneToOneId?: string;
  oldTime?: string;
  newTime?: string;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) return errorResponse('Unauthorized', 401);

  const user = await getUserFromToken(authHeader);
  if (!user) return errorResponse('Unauthorized', 401);

  let payload: EventPayload;
  try {
    payload = await req.json() as EventPayload;
  } catch {
    return errorResponse('Invalid JSON payload', 400);
  }
  const adminClient = createAdminClient();

  // ── one_to_one_created: notify all students + teachers ────────────────
  if (payload.event === 'one_to_one_created' && payload.oneToOneId) {
    const { data: oto } = await adminClient
      .from('one_to_ones')
      .select('title, creator_id, teacher_id, session_date, start_time')
      .eq('id', payload.oneToOneId)
      .single();

    if (!oto) return errorResponse('1-to-1 not found', 404);
    if (oto.creator_id !== user.id) return errorResponse('Forbidden', 403);

    const { data: teacher } = await adminClient
      .from('profiles')
      .select('full_name')
      .eq('id', oto.teacher_id)
      .single();

    // Notify all students and teachers except the creator
    const { data: recipients } = await adminClient
      .from('profiles')
      .select('id')
      .in('role', ['student', 'teacher'])
      .neq('id', user.id);

    await notifyMany({
      adminClient,
      userIds: (recipients ?? []).map((r: any) => r.id),
      type: 'one_to_one_available',
      title: 'New 1-to-1 available',
      body: `${teacher?.full_name ?? 'A teacher'} opened a session: "${oto.title}" on ${oto.session_date} at ${oto.start_time.slice(0, 5)}.`,
      data: { oneToOneId: payload.oneToOneId },
    });
  }

  // ── class_time_changed: notify all booked students (not admins) ───────
  else if (payload.event === 'class_time_changed' && payload.sessionId) {
    const [{ data: session }, { data: caller }] = await Promise.all([
      adminClient
        .from('class_sessions')
        .select('session_date, start_time, teacher_id, class_templates(name)')
        .eq('id', payload.sessionId)
        .single(),
      adminClient
        .from('profiles')
        .select('role')
        .eq('id', user.id)
        .single(),
    ]);

    if (!session) return errorResponse('Session not found', 404);
    const isAdmin = caller?.role === 'admin';
    const isSessionTeacher = (session as any).teacher_id === user.id;
    if (!isAdmin && !isSessionTeacher) return errorResponse('Forbidden', 403);

    const sessionName = (session as any).class_templates?.name ?? 'Class';

    // Get all confirmed + waitlisted bookings for this session
    const { data: bookings } = await adminClient
      .from('bookings')
      .select('student_id')
      .eq('session_id', payload.sessionId)
      .in('status', ['confirmed', 'waitlisted']);

    const recipientIds = (bookings ?? []).map((b: any) => b.student_id);
    if ((session as any).teacher_id && !recipientIds.includes((session as any).teacher_id)) {
      recipientIds.push((session as any).teacher_id);
    }

    // Filter out admins (they made the change)
    const { data: adminProfiles } = await adminClient
      .from('profiles')
      .select('id')
      .eq('role', 'admin');
    const adminIds = new Set((adminProfiles ?? []).map((a: any) => a.id));
    const filtered = recipientIds.filter((id: string) => !adminIds.has(id));

    // The new time comes from the session row, not the request; only the old
    // time (which the row no longer holds) is taken from the caller, and only
    // in HH:MM form.
    const oldTime = /^\d{2}:\d{2}$/.test(payload.oldTime ?? '') ? payload.oldTime : null;
    const newTime = String((session as any).start_time ?? '').slice(0, 5);
    const timeInfo = oldTime && newTime
      ? `Time changed from ${oldTime} to ${newTime}.`
      : 'The schedule has been updated.';

    await notifyMany({
      adminClient,
      userIds: filtered,
      type: 'class_time_changed',
      title: 'Class time changed',
      body: `${sessionName} on ${session.session_date}: ${timeInfo}`,
      data: { sessionId: payload.sessionId },
    });
  }

  else {
    // Unknown event type
    console.warn(`[notify-event] Unknown event type: ${payload.event}`);
    return errorResponse(`Unknown event type: ${payload.event}`, 400);
  }

  return jsonResponse({ ok: true });
});
