-- ============================================================
-- RLS HARDENING
-- ============================================================
-- The repo is public, and several RLS policies let a signed-in
-- student write straight to tables through the REST API (anon key
-- + their own JWT), bypassing the edge functions:
--
--   * insert a booking marked paid by membership (free class)
--   * edit any column of their own bookings: move a used booking to
--     a future session, or re-confirm a refunded one
--   * book an available 1-to-1 with any price / payment status
--   * clear their own admin block or late-cancellation block
--   * insert late cancellations against anyone (blocking them)
--
-- Every legitimate write already goes through edge functions
-- (service role) or vetted SECURITY DEFINER functions. Released app
-- builds write directly only to: profile fields (name, phone, push
-- token, notification prefs, default 1-to-1 price), cancelling their
-- own unpaid card booking, and cash bookings / cash 1-to-1s, which
-- reject_new_cash_payment already refuses. Those all keep working,
-- with the same error messages: the guards below are BEFORE triggers
-- named to fire after reject_new_cash_payment.
--
-- The guards are SECURITY INVOKER on purpose: current_user is then
-- the role doing the write. Client requests run as anon/authenticated;
-- edge functions run as service_role and SECURITY DEFINER functions /
-- cron as postgres, which stay trusted.
-- ============================================================


-- ------------------------------------------------------------
-- 1. Bookings
-- ------------------------------------------------------------

-- Students never create bookings directly any more (cash was the only
-- client-side insert, and cash is refused). Edge functions and
-- join_session_waitlist() bypass RLS.
drop policy if exists "Students insert own bookings" on bookings;

create or replace function guard_client_booking_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;

  if get_user_role() = 'admin' then
    return new;
  end if;

  -- Teachers keep their existing rights over bookings in their sessions
  -- (policy "Teachers confirm cash payment for their sessions").
  if get_user_role() = 'teacher' and exists (
    select 1 from class_sessions s
    where s.id = old.session_id and s.teacher_id = auth.uid()
  ) then
    return new;
  end if;

  -- The one change a student makes directly: abandoning an unpaid card
  -- booking when they close the payment sheet. Nothing else may change.
  if old.student_id = auth.uid()
     and old.status = 'confirmed'
     and old.payment_method = 'app'
     and old.payment_status = 'pending'
     and new.status = 'cancelled'
     and to_jsonb(new) - 'status' - 'cancelled_at'
         = to_jsonb(old) - 'status' - 'cancelled_at'
  then
    return new;
  end if;

  raise exception 'Bookings can only be changed through the app.'
    using errcode = '42501';
end;
$$;

revoke execute on function guard_client_booking_update() from public, anon, authenticated;

drop trigger if exists zz_guard_client_booking_update on bookings;
create trigger zz_guard_client_booking_update
  before update on bookings
  for each row execute function guard_client_booking_update();


-- ------------------------------------------------------------
-- 2. Unpaid card bookings release their place
-- ------------------------------------------------------------
-- create-payment-intent / claim-waitlist-spot hold a confirmed place
-- while the card payment is pending. The app cancels it if the sheet
-- is closed, but a client that never pays would hold the place
-- forever. Record when the payment started and release it after
-- 30 minutes (a real payment completes in seconds). If a payment
-- still succeeds afterwards, stripe-webhook refunds it.

alter table bookings add column if not exists payment_pending_since timestamptz;

create or replace function track_booking_payment_pending()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.status = 'confirmed'
     and new.payment_method = 'app'
     and new.payment_status = 'pending'
     and (
       tg_op = 'INSERT'
       or old.status is distinct from 'confirmed'
       or old.payment_method is distinct from 'app'
       or old.payment_status is distinct from 'pending'
       or old.stripe_payment_intent_id is distinct from new.stripe_payment_intent_id
     )
  then
    new.payment_pending_since := now();
  end if;
  return new;
end;
$$;

revoke execute on function track_booking_payment_pending() from public, anon, authenticated;

drop trigger if exists bookings_track_payment_pending on bookings;
create trigger bookings_track_payment_pending
  before insert or update on bookings
  for each row execute function track_booking_payment_pending();

-- Unpaid card bookings that already exist get the same window, counted
-- from deployment.
update bookings
   set payment_pending_since = now()
 where status = 'confirmed'
   and payment_method = 'app'
   and payment_status = 'pending'
   and payment_pending_since is null;

-- Free places are offered to the waitlist through the promote-waitlist
-- edge function, called with pg_net. Each run calls it for every
-- upcoming class that has a free place and someone waiting: places
-- released here, places freed when the app abandons an unpaid booking,
-- and any earlier call that failed. promote-waitlist skips waitlisters
-- who already hold an active offer, so repeat calls are harmless.
--
-- It needs two Vault secrets, set once per project (never in a
-- migration: the repo is public):
--   project_url       https://<ref>.supabase.co
--   service_role_key  the project's service-role key
-- Without them the job still releases places and logs a warning.
create extension if not exists pg_net with schema extensions;

create or replace function release_unpaid_card_bookings()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count    integer;
  v_sessions uuid[];
  v_session  uuid;
  v_url      text;
  v_key      text;
begin
  -- Session times are naive UK local times.
  update bookings b
     set status = 'cancelled',
         cancelled_at = now()
    from class_sessions s
   where s.id = b.session_id
     and (s.session_date + s.start_time) > (now() at time zone 'Europe/London')
     and b.status = 'confirmed'
     and b.payment_method = 'app'
     and b.payment_status = 'pending'
     and b.payment_pending_since < now() - interval '30 minutes';
  get diagnostics v_count = row_count;

  select array_agg(s.id)
    into v_sessions
    from class_sessions s
    join class_templates t on t.id = s.template_id
   where not s.is_cancelled
     and (s.session_date + s.start_time) > (now() at time zone 'Europe/London')
     and exists (
       select 1 from bookings w
        where w.session_id = s.id and w.status = 'waitlisted'
     )
     and (
       select count(*) from bookings c
        where c.session_id = s.id and c.status = 'confirmed'
     ) < coalesce(s.capacity, t.capacity);

  if v_sessions is not null then
    select decrypted_secret into v_url
      from vault.decrypted_secrets where name = 'project_url';
    select decrypted_secret into v_key
      from vault.decrypted_secrets where name = 'service_role_key';

    if v_url is null or v_key is null then
      raise warning 'release_unpaid_card_bookings: Vault secrets project_url / service_role_key not set; waitlists not offered';
    else
      foreach v_session in array v_sessions loop
        perform net.http_post(
          url     := v_url || '/functions/v1/promote-waitlist',
          headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'Authorization', 'Bearer ' || v_key,
            'apikey', v_key
          ),
          body    := jsonb_build_object('sessionId', v_session)
        );
      end loop;
    end if;
  end if;

  return v_count;
end;
$$;

revoke execute on function release_unpaid_card_bookings() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'release-unpaid-card-bookings') then
    perform cron.unschedule('release-unpaid-card-bookings');
  end if;
end $$;

select cron.schedule(
  'release-unpaid-card-bookings',
  '*/10 * * * *',
  $cron$ select release_unpaid_card_bookings(); $cron$
);


-- ------------------------------------------------------------
-- 3. 1-to-1s
-- ------------------------------------------------------------
-- Students book 1-to-1s through create-payment-intent or
-- book_one_to_one_with_block(). The direct "Students book available
-- one_to_ones" update was only used by the old cash flow, which
-- reject_new_cash_payment refuses. The policy stays so that flow keeps
-- its waiver / card-only messages; the guard refuses everything else.

create or replace function guard_client_one_to_one_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;

  if get_user_role() = 'admin' then
    return new;
  end if;

  -- Creators / assigned teachers keep their existing rights
  -- (policy "Creators update own one_to_ones").
  if old.creator_id = auth.uid() or old.teacher_id = auth.uid() then
    return new;
  end if;

  raise exception 'Please book this 1-to-1 through the app.'
    using errcode = '42501';
end;
$$;

revoke execute on function guard_client_one_to_one_update() from public, anon, authenticated;

drop trigger if exists zz_guard_client_one_to_one_update on one_to_ones;
create trigger zz_guard_client_one_to_one_update
  before update on one_to_ones
  for each row execute function guard_client_one_to_one_update();


-- ------------------------------------------------------------
-- 4. Profiles
-- ------------------------------------------------------------
-- Users may edit their own name, phone, push token, notification
-- preferences and default 1-to-1 price. Billing and moderation
-- fields are admin / server only.

create or replace function guard_profile_protected_fields()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;

  if get_user_role() = 'admin' then
    return new;
  end if;

  if new.id is distinct from old.id
     or new.role is distinct from old.role
     or new.stripe_customer_id is distinct from old.stripe_customer_id
     or new.is_manually_blocked is distinct from old.is_manually_blocked
     or new.late_cancel_unblocked_until is distinct from old.late_cancel_unblocked_until
     or new.deleted_at is distinct from old.deleted_at
     or new.created_at is distinct from old.created_at
  then
    raise exception 'You can''t change that part of your profile.'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

revoke execute on function guard_profile_protected_fields() from public, anon, authenticated;

drop trigger if exists zz_guard_profile_protected_fields on profiles;
create trigger zz_guard_profile_protected_fields
  before update on profiles
  for each row execute function guard_profile_protected_fields();

-- Profiles are created by handle_new_user() (SECURITY DEFINER), which
-- bypasses RLS. This policy only let clients insert profile rows.
drop policy if exists "Service role insert profiles" on profiles;


-- ------------------------------------------------------------
-- 5. Late cancellations
-- ------------------------------------------------------------
-- Inserted only by cancel-booking / cancel-one-to-one (service role,
-- which bypasses RLS). The policy applied to every role, so anyone
-- could record strikes against another user.
drop policy if exists "Service role insert late cancellations" on late_cancellations;
