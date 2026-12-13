# Switch-Kick Mafia — Booking App

## Project overview
Mobile booking app for Switch-Kick Mafia martial arts club. iOS + Android.
Three user roles: **student**, **teacher**, **admin**.

## Stack
- **Expo** (SDK 54) + **TypeScript** + **Expo Router** (file-based routing)
- **Supabase** — Postgres, Auth, Edge Functions (Deno), Realtime, RLS
- **Stripe React Native SDK** — PaymentSheet, Apple Pay, Google Pay, subscriptions
- **TanStack Query v5** — data fetching / cache invalidation
- **Jest + React Native Testing Library** — unit tests

## Running locally
```bash
npm install
npx expo run:ios      # builds native dev client + opens iOS Simulator
npx expo run:android  # Android equivalent
npm test              # Jest unit tests
```

> **Expo Go will not work** — Stripe, SecureStore, and push notifications all require a native dev build.

## Releasing
**Env check (before any build or update):** `npx eas-cli env:list production` must list `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY` and `EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY` with **plain text or sensitive** visibility (not secret: secret values can't be read into the bundle, and a missing Supabase value makes `lib/supabase.ts` throw on launch). Builds and updates use that environment, not `.env.local`.

- **Native changes** (new native module/plugin, permissions, `app.config.ts` native fields): run the env check, bump `version`, `ios.buildNumber`, `android.versionCode`, then `npx eas-cli build --platform all --profile production` and submit for store review.
- **JS-only fixes**: OTA via EAS Update. It reaches only builds made with `updates.url` (1.1.1+) whose runtime fingerprint matches.
  1. Run the env check.
  2. For **each platform**, take the current production build ID (`npx eas-cli build:list --platform ios` / `--platform android`) and run `npx eas-cli fingerprint:compare --build-id <id> --environment production`. Both must report a match; if only one does, publish with `--platform <that one>` and ship a store build for the other.
  3. `npx eas-cli update --channel production --environment production --message "..."`

  `fingerprint.config.js` excludes version numbers from the fingerprint; the `EXPO_PUBLIC_*` keys are read via `process.env` (inlined into the JS bundle), not app config `extra`, so they don't affect it either.

## Environment
`.env.local` — never commit this file. Required keys:
```
EXPO_PUBLIC_SUPABASE_URL=https://amvajuqaxvedxlmszyjh.supabase.co
EXPO_PUBLIC_SUPABASE_ANON_KEY=<get from Supabase dashboard → Settings → API → anon public key>
EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_51T4ThJRuKnRvAEFQ8gdBWlJ1kVvZAsPMroGC7F5xyOuCJmHgb3pSzYlRme3u7ZU1iXuypWRgXK7tSojvAr9Eb2uR005WIrBGhq
EAS_PROJECT_ID=...   # only needed for EAS cloud builds
```

## Supabase project
- **Project ID:** `amvajuqaxvedxlmszyjh`
- **Region:** eu-west-2
- **Dashboard:** https://supabase.com/dashboard/project/amvajuqaxvedxlmszyjh

Supabase secrets (set via `npx supabase secrets set ... --project-ref amvajuqaxvedxlmszyjh`):
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `STRIPE_PRICE_TWO_PER_WEEK` = `price_1TGlQORuKnRvAEFQUYl0WUqm` (retired; kept for existing subscriptions)
- `STRIPE_PRICE_UNLIMITED` = `price_1TGlQQRuKnRvAEFQHtWzcWPT`
- `STRIPE_PRICE_KIDS` = `price_1UYmYQRuKnRvAEFQvkDV9iKU`

## Stripe account
- **Account:** `acct_1T4ThJRuKnRvAEFQ` (SKM sandbox)
- **Webhook URL:** `https://amvajuqaxvedxlmszyjh.supabase.co/functions/v1/stripe-webhook`
- **Webhook events:** `payment_intent.succeeded`, `payment_intent.payment_failed`, `invoice.payment_succeeded`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`
- **Products:** SKM 2x Per Week (£80/mo, retired) · SKM Unlimited (£100/mo) · SKM Kids (£40/mo per child)

## Timezone
All users, teachers, and admins are in the **UK timezone**. Do not add UTC-conversion logic or `getUTC*` Date methods — local-time `Date` APIs are intentional. Supabase Edge Functions run in UTC but session times are stored as naive time-of-day strings (no offset), so the same parsing works in both contexts for all practical purposes.

## Key business rules
- Class price: £15 default (configurable per template/session override)
- Memberships: £100/mo (unlimited), Stripe auto-renewing. The £80/mo 2x/week tier is **retired**: no new sign-ups (rejected by `create-subscription` and `create_cash_membership`), but existing `two_per_week` rows still work until cancelled
- Kids membership: £40/mo **per child** (`memberships.child_id`), unlimited kids classes. It's the only way into a `kids` class: those take only child bookings (`bookings.child_id`, student_id = parent) paid by that child's kids membership. Adult memberships don't cover kids classes. Enforced by the `validate_booking` trigger.
- (Legacy) 2x/week quota tracked per **ISO week of the session date** (not booking date)
- Cancel **>3 hrs** before class → full refund; **≤3 hrs** → no refund, revenue kept
- Waitlist: FIFO, auto-charged on promotion (requires saved Stripe PaymentMethod)
- 1-to-1s are NOT covered by membership; price set per session by teacher/admin
- **Card only** (since 2026-12-01): no new cash payments. The app offers only card / Apple Pay / Google Pay (or membership/block), and the `reject_new_cash_payment` trigger rejects any row that becomes cash on bookings, one_to_ones, memberships and blocks, so older app builds can't create them either. Old cash rows stay as history

## Database conventions
- **day_of_week** uses ISODOW: 1 = Monday, 7 = Sunday (never DOW/Sunday=0)
- **Prices** are always in **pence** (integer): £15.00 → 1500
- **class_templates.level** (`class_level` enum): `beginners` / `fighters` / `general` / `kids` — drives timetable colours (`CLASS_LEVELS` in `constants/index.ts`); `kids` marks classes covered by the kids membership
- All timestamps are `timestamptz` stored in UTC
- `generate_sessions_ahead(4)` must be called weekly (Monday cron) to create session rows

## Tab structure by role
| Tab | Student | Teacher | Admin |
|-----|---------|---------|-------|
| Home | book classes | book classes | view/edit/cancel sessions |
| 1-to-1s | browse & book | browse/book + create | create & manage |
| My Classes | — | roster | — |
| Membership | manage | manage | — |
| Manage | — | — | timetable + sync |
| Settings | all | all | all |

## Project structure highlights
```
app/
  _layout.tsx              # Root: StripeProvider + QueryClient + AuthProvider + AuthGuard
  index.tsx                # Auth redirect
  (auth)/login.tsx
  (auth)/register.tsx
  (app)/_layout.tsx        # Role-based Tabs navigator
  (app)/home/index.tsx     # Upcoming classes (student/teacher booking OR admin management)
  (app)/one-to-ones/       # index, [id], create
  (app)/my-classes/        # index (teacher list), [id] (roster)
  (app)/membership/
  (app)/manage/            # Admin timetable management
  (app)/timetable/         # edit-template, edit-session (navigated to, not a tab)
  (app)/settings/
components/
  SessionCard.tsx          # 6 states: available/booked/waitlisted/full/cancelled/past
  ui/Button, Card, Badge, ScreenHeader
hooks/
  useAuth.tsx              # AuthContext + AuthProvider
  useClassSessions.ts      # useUpcomingSessions (7 days), accurate counts via RPC
  useActiveMembership.ts
  useBookSession.ts        # 2 paths: membership / Stripe PaymentSheet
  useRealtime.ts
lib/
  supabase.ts              # ExpoSecureStore adapter (encrypted tokens)
  stripe.ts                # initializePaymentSheet, openPaymentSheet, formatGBP
  notifications.ts
supabase/
  migrations/              # 001–007 applied to amvajuqaxvedxlmszyjh
  functions/               # 9 Edge Functions (all deployed & ACTIVE)
```

## Edge Functions (all deployed)
| Function | JWT | Purpose |
|----------|-----|---------|
| `create-payment-intent` | ✅ | Class/1-to-1 payment + pending booking (`deferred` mode for the class sheet's confirmHandler) |
| `payment-sheet-customer` | ✅ | Customer + ephemeral key so the class card sheet loads before the user picks a payment method |
| `book-with-membership` | ✅ | Membership quota check + direct booking |
| `cancel-booking` | ✅ | Refund logic + waitlist promotion trigger |
| `create-subscription` | ✅ | Stripe recurring subscription setup (anchored to 1st of month) |
| `cancel-subscription` | ✅ | Cancel membership at end of billing period |
| `promote-waitlist` | 🔑 | Offers a freed place to the next waitlister (1-hour claim window) |
| `send-notification` | 🔑 | Expo Push API wrapper |
| `stripe-webhook` | ❌ | Idempotent Stripe event handlers (Stripe signature checked) |
| `generate-sessions` | 🔑 | Cron target — generates 4 weeks of sessions (service role or admin) |

🔑 = internal only: requires the service-role key (`isServiceRoleRequest` in `_shared/supabase.ts`). Every function checks auth itself (`getUserFromToken` or the service-role key), because most are deployed with verify_jwt off: the relay can't verify ES256 tokens. Keep each function's current verify_jwt setting when redeploying (`list_edge_functions` shows it; pass `--no-verify-jwt` for those that have it off).

## Client write rules (RLS)
The repo is public: assume anyone can call the REST API with the anon key and their own login. Students must not write booking, payment or moderation data directly — that goes through edge functions (service role) or vetted SECURITY DEFINER functions. Guard triggers (`zz_guard_*`, migration `20261213120000_rls_hardening`) enforce what clients may change on `bookings`, `one_to_ones` and `profiles`; `supabase/tests/rls_hardening.test.sql` covers each known exploit. Run it after any RLS or trigger change.

Unpaid card bookings release their place after 30 minutes (`release_unpaid_card_bookings()`, pg_cron every 10 min), which calls `promote-waitlist` through pg_net. That needs two Vault secrets per project, never committed: `project_url` and `service_role_key` (`select vault.create_secret('<value>', '<name>');`). `service_role_key` must be the value edge functions see as `SUPABASE_SERVICE_ROLE_KEY`, which on this project is the **`sb_secret_…` secret key** (`npx supabase projects api-keys --reveal`), not the legacy `service_role` JWT. Secret names are unique, so to replace an existing one use `select vault.update_secret((select id from vault.secrets where name = 'service_role_key'), '<value>');`. With the legacy JWT, `isServiceRoleRequest` returns 401. To check the key works:
```sql
select net.http_post(
  url     := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/promote-waitlist',
  headers := jsonb_build_object(
    'Content-Type', 'application/json',
    'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key'),
    'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
  body    := jsonb_build_object('sessionId', '00000000-0000-0000-0000-000000000000'));
-- returns a request id; a moment later:
select status_code, content from net._http_response where id = <request id>;
```
404 "Session not found" means the key works (nothing is changed); 401 means it doesn't.

## Creating test users
1. Register via the app (Register screen) — trigger auto-creates the profile row
2. Promote roles via Supabase SQL Editor:
```sql
update profiles set role = 'teacher'
where id = (select id from auth.users where email = 'teacher@test.com');

update profiles set role = 'admin'
where id = (select id from auth.users where email = 'admin@test.com');
```

## Before going live (checklist)
- [ ] Replace placeholder gym addresses in `supabase/migrations/003_seed_defaults.sql` and re-apply, or update directly in Supabase dashboard (locations table)
- [ ] Set up Supabase cron job: every Monday 00:00 UTC → `select generate_sessions_ahead(4);`
- [ ] Register Apple Pay merchant ID (`merchant.com.switchkickmafia.app`) in Apple Developer portal
- [ ] Build + submit via EAS: `npx eas build --platform all --profile production`
- [ ] Switch Stripe keys from test (`pk_test_` / `sk_test_`) to live (`pk_live_` / `sk_live_`)
- [ ] Update Stripe webhook endpoint to production URL and replace `STRIPE_WEBHOOK_SECRET`

## graphify

This project has a graphify knowledge graph at graphify-out/.

Rules:
- Before answering architecture or codebase questions, read graphify-out/GRAPH_REPORT.md for god nodes and community structure
- If graphify-out/wiki/index.md exists, navigate it instead of reading raw files
- For cross-module "how does X relate to Y" questions, prefer `graphify query "<question>"`, `graphify path "<A>" "<B>"`, or `graphify explain "<concept>"` over grep — these traverse the graph's EXTRACTED + INFERRED edges instead of scanning files
- After modifying code files in this session, run `graphify update .` to keep the graph current (AST-only, no API cost)
