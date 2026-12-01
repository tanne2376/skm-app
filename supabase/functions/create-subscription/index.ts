import { corsHeaders, corsResponse, jsonResponse, errorResponse } from '../_shared/cors.ts';
import { createAdminClient, getUserFromToken } from '../_shared/supabase.ts';
import { stripe } from '../_shared/stripe.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) return errorResponse('Unauthorized', 401);

  const user = await getUserFromToken(authHeader);
  if (!user) return errorResponse('Unauthorized', 401);

  const { tier, childId } = await req.json() as {
    tier: 'unlimited' | 'kids';
    childId?: string;
  };

  // 2x/week is retired; older app builds may still offer it.
  if ((tier as string) === 'two_per_week') {
    return errorResponse('The 2x per week membership is no longer available. Please choose Unlimited.', 400);
  }
  if (!['unlimited', 'kids'].includes(tier)) {
    return errorResponse('Invalid membership tier.', 400);
  }
  // A kids membership is per child; adult memberships are for the account holder.
  if ((tier === 'kids') !== !!childId) {
    return errorResponse('Kids memberships are taken out for a child; adult memberships are not.', 400);
  }

  const adminClient = createAdminClient();

  // These lookups don't depend on each other: run them together.
  let existingQuery = adminClient
    .from('memberships')
    .select('id')
    .eq('student_id', user.id)
    .in('status', ['active', 'cancelling', 'past_due']);
  existingQuery = childId ? existingQuery.eq('child_id', childId) : existingQuery.is('child_id', null);
  const [childResult, existingResult, profileResult] = await Promise.all([
    childId
      ? adminClient.from('children').select('full_name').eq('id', childId).eq('parent_id', user.id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    existingQuery.maybeSingle(),
    adminClient.from('profiles').select('stripe_customer_id').eq('id', user.id).single(),
  ]);

  let childName: string | null = null;
  if (childId) {
    if (childResult.error) return errorResponse('Could not check this child.', 500);
    if (!childResult.data) return errorResponse('Child not found on this account.', 404);
    childName = childResult.data.full_name;
  }

  // Block if this person already has a membership (one adult membership per
  // account, one kids membership per child)
  if (existingResult.error) return errorResponse('Could not check existing memberships.', 500);
  if (existingResult.data) {
    return errorResponse(
      childId ? `${childName} already has an active kids membership.` : 'You already have an active membership.',
      409,
    );
  }

  if (profileResult.error) return errorResponse('Could not load your profile.', 500);
  const profile = profileResult.data;

  // Get or create Stripe customer
  let customerId: string;
  if (profile?.stripe_customer_id) {
    customerId = profile.stripe_customer_id;
  } else {
    const customer = await stripe.customers.create({
      email: user.email,
      metadata: { supabase_user_id: user.id },
    });
    customerId = customer.id;
    await adminClient
      .from('profiles')
      .update({ stripe_customer_id: customerId })
      .eq('id', user.id);
  }

  // Ephemeral key required by PaymentSheet to manage saved payment methods.
  // It only needs the customer, so create it alongside everything below.
  const ephemeralKeyPromise = stripe.ephemeralKeys.create(
    { customer: customerId },
    { apiVersion: '2025-03-31.basil' },
  );
  // Don't report it unhandled if we return early; it's awaited at the end.
  ephemeralKeyPromise.catch(() => {});

  // An existing customer may have a subscription in flight or invoice items
  // left from an abandoned attempt; a brand-new customer has neither.
  const isExistingCustomer = !!profile?.stripe_customer_id;
  const [subs, pendingItems] = isExistingCustomer
    ? await Promise.all([
      stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 }),
      stripe.invoiceItems.list({ customer: customerId, pending: true }),
    ])
    : [null, null];

  // A paid subscription only gets its membership row when the webhook lands.
  // Until then the check above can't see it, so check Stripe too: a second
  // purchase for the same person would be charged but then rejected.
  if (subs) {
    const adultPrices = [Deno.env.get('STRIPE_PRICE_TWO_PER_WEEK'), Deno.env.get('STRIPE_PRICE_UNLIMITED')];
    const inFlight = subs.data.some((sub: any) =>
      ['active', 'trialing', 'past_due'].includes(sub.status)
      && (childId
        ? sub.metadata?.child_id === childId
        : !sub.metadata?.child_id && adultPrices.includes(sub.items.data[0]?.price?.id)));
    if (inFlight) {
      return errorResponse('Your payment for this membership is still being processed. Please check back in a minute.', 409);
    }
  }

  const PRICES = {
    unlimited: { priceId: Deno.env.get('STRIPE_PRICE_UNLIMITED'), amount: 10000, label: 'Unlimited' },
    kids: { priceId: Deno.env.get('STRIPE_PRICE_KIDS'), amount: 4000, label: `Kids (${childName})` },
  } as const;
  const { priceId, amount, label } = PRICES[tier]; // amount in pence
  if (!priceId) {
    console.error(`Stripe price for ${tier} is not configured.`);
    return errorResponse('This membership is not available yet.', 500);
  }

  // Clean up any pending invoice items left from previous failed attempts.
  // Finish this before adding the new charge: if a delete fails, we stop
  // without leaving a fresh first-month item pending on the customer.
  if (pendingItems?.data.length) {
    await Promise.all(pendingItems.data.map((item: any) => stripe.invoiceItems.del(item.id)));
  }

  // Add a one-time invoice item so the first invoice charges the full monthly
  // amount immediately (the subscription itself won't prorate because we set
  // proration_behavior to 'none').
  await stripe.invoiceItems.create({
    customer: customerId,
    amount,
    currency: 'gbp',
    description: `SKM ${label} — first month`,
  });

  // Create subscription with billing anchored to the 1st of every month.
  // proration_behavior 'none' means no prorated charge for the partial first
  // period — the one-time invoice item above covers it instead.
  const subscription = await stripe.subscriptions.create({
    customer: customerId,
    items: [{ price: priceId }],
    billing_cycle_anchor_config: { day_of_month: 1 },
    proration_behavior: 'none',
    payment_behavior: 'default_incomplete',
    payment_settings: { save_default_payment_method: 'on_subscription' },
    // stripe-webhook reads these to create the membership row
    metadata: { supabase_user_id: user.id, tier, child_id: childId ?? '' },
    expand: ['latest_invoice.confirmation_secret'],
  });

  const latestInvoice = subscription.latest_invoice as any;
  const confirmationSecret = latestInvoice?.confirmation_secret;
  const clientSecret = confirmationSecret?.client_secret;

  if (!clientSecret) {
    await stripe.subscriptions.cancel(subscription.id);
    return errorResponse('Failed to initialise payment for membership.', 500);
  }

  const ephemeralKey = await ephemeralKeyPromise;

  return jsonResponse({
    subscriptionId: subscription.id,
    clientSecret,
    ephemeralKeySecret: ephemeralKey.secret,
    customerId,
  });
});
