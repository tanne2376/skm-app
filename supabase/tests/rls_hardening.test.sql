-- ============================================================
-- Integration test: RLS hardening (20261213120000_rls_hardening)
-- ============================================================
-- Runs every known direct-API exploit as a signed-in student (each
-- must be refused or have no effect), then every direct write a
-- released app build makes (each must still work, with the same
-- error messages for the refused cash flows).
--
-- How to run (against the local Supabase dev DB):
--   supabase start
--   supabase db reset
--   psql "$(supabase status -o env | awk -F= '/^DB_URL=/{print $2}' | tr -d '\"')" \
--        -v ON_ERROR_STOP=1 -f supabase/tests/rls_hardening.test.sql
--
-- Wrapped in BEGIN/ROLLBACK: leaves no state behind.
-- ============================================================

begin;

-- Run one statement as a client role and report 'ok' or the error.
-- The subtransaction rolls back the role switch if the statement fails.
create function pg_temp.as_user(p_uid uuid, p_role text, p_sql text)
returns text
language plpgsql
as $$
begin
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', p_uid, 'role', p_role)::text,
    true
  );
  execute format('set local role %I', p_role);
  execute p_sql;
  reset role;
  return 'ok';
exception when others then
  reset role;
  return sqlerrm;
end;
$$;

do $$
declare
  v_student  uuid := gen_random_uuid();
  v_victim   uuid := gen_random_uuid();
  v_teacher  uuid := gen_random_uuid();
  v_admin    uuid := gen_random_uuid();
  v_template uuid;
  v_future   uuid;
  v_future2  uuid;
  v_past     uuid;
  v_started  uuid;  -- class that started a minute ago (UK time)
  v_used     uuid;  -- student's booking for a past class
  v_refunded uuid;  -- student's cancelled + refunded booking
  v_pending  uuid;  -- student's unpaid card booking
  v_victim_b uuid;
  v_oto      uuid;
  v_r        text;
begin
  -- ---------------- fixtures ----------------
  insert into auth.users (id, email, raw_user_meta_data) values
    (v_student, 'rls-student@example.test', '{"full_name":"RLS Student"}'),
    (v_victim,  'rls-victim@example.test',  '{"full_name":"RLS Victim"}'),
    (v_teacher, 'rls-teacher@example.test', '{"full_name":"RLS Teacher"}'),
    (v_admin,   'rls-admin@example.test',   '{"full_name":"RLS Admin"}');
  update profiles set role = 'teacher' where id = v_teacher;
  update profiles set role = 'admin'   where id = v_admin;
  update profiles set is_manually_blocked = true, stripe_customer_id = 'cus_rls_student'
   where id = v_student;
  update profiles set stripe_customer_id = 'cus_rls_victim' where id = v_victim;

  insert into waivers (user_id, signer_name, emergency_contact_name, emergency_contact_phone, photo_consent, signature)
  select u, 'Signer', 'Contact', '07000000000', true, '<svg/>'
    from unnest(array[v_student, v_victim, v_admin]) u;

  insert into class_templates (name, day_of_week, start_time, end_time, capacity, price, level)
  values ('RLS Test Template', 1, '10:00', '11:00', 10, 1500, 'general')
  returning id into v_template;

  insert into class_sessions (template_id, session_date, start_time, end_time, teacher_id)
  values (v_template, current_date + 7, '10:00', '11:00', v_teacher) returning id into v_future;
  insert into class_sessions (template_id, session_date, start_time, end_time, teacher_id)
  values (v_template, current_date + 14, '10:00', '11:00', v_teacher) returning id into v_future2;
  insert into class_sessions (template_id, session_date, start_time, end_time, teacher_id)
  values (v_template, current_date - 7, '10:00', '11:00', v_teacher) returning id into v_past;
  insert into class_sessions (template_id, session_date, start_time, end_time, teacher_id)
  select v_template, t::date, t::time, '23:59:59.999'::time, v_teacher
    from (select (now() at time zone 'Europe/London') - interval '1 minute' as t) x
  returning id into v_started;

  insert into bookings (session_id, student_id, status, payment_method, payment_status, stripe_payment_intent_id)
  values (v_past, v_student, 'confirmed', 'app', 'paid', 'pi_rls_used') returning id into v_used;
  insert into bookings (session_id, student_id, status, payment_method, payment_status, stripe_payment_intent_id, cancelled_at)
  values (v_future2, v_student, 'cancelled', 'app', 'refunded', 'pi_rls_refunded', now()) returning id into v_refunded;
  insert into bookings (session_id, student_id, status, payment_method, payment_status, stripe_payment_intent_id)
  values (v_future, v_student, 'confirmed', 'app', 'pending', 'pi_rls_pending') returning id into v_pending;
  insert into bookings (session_id, student_id, status, payment_method, payment_status, stripe_payment_intent_id)
  values (v_future, v_victim, 'confirmed', 'app', 'pending', 'pi_rls_victim') returning id into v_victim_b;

  insert into one_to_ones (creator_id, teacher_id, title, price, session_date, start_time, end_time)
  values (v_teacher, v_teacher, 'RLS 1-to-1', 4000, current_date + 3, '12:00', '13:00')
  returning id into v_oto;

  -- Unpaid card bookings are timestamped when the payment starts.
  if (select payment_pending_since from bookings where id = v_pending) is null then
    raise exception 'FAIL: payment_pending_since not set on an unpaid card booking';
  end if;

  -- ================= exploits: must not work =================

  -- 1. Free class: insert a booking marked paid by membership.
  v_r := pg_temp.as_user(v_student, 'authenticated', format(
    $q$insert into bookings (session_id, student_id, status, payment_method, payment_status)
       values (%L, %L, 'confirmed', 'membership', 'paid')$q$, v_future2, v_student));
  if exists (select 1 from bookings where session_id = v_future2 and student_id = v_student and status = 'confirmed') then
    raise exception 'FAIL 1: student inserted a free booking (%)', v_r;
  end if;

  -- 2. Reuse a past booking for a future class.
  v_r := pg_temp.as_user(v_student, 'authenticated', format(
    'update bookings set session_id = %L where id = %L', v_future2, v_used));
  if (select session_id from bookings where id = v_used) <> v_past then
    raise exception 'FAIL 2: student moved a used booking (%)', v_r;
  end if;

  -- 3. Re-confirm a refunded booking.
  v_r := pg_temp.as_user(v_student, 'authenticated', format(
    $q$update bookings set status = 'confirmed', payment_status = 'paid' where id = %L$q$, v_refunded));
  if (select status from bookings where id = v_refunded) <> 'cancelled' then
    raise exception 'FAIL 3: student re-confirmed a refunded booking (%)', v_r;
  end if;

  -- 4. Mark an unpaid card booking as paid.
  v_r := pg_temp.as_user(v_student, 'authenticated', format(
    $q$update bookings set payment_status = 'paid' where id = %L$q$, v_pending));
  if (select payment_status from bookings where id = v_pending) <> 'pending' then
    raise exception 'FAIL 4: student marked their own booking paid (%)', v_r;
  end if;

  -- 4b. Cancel while sneaking in another change.
  v_r := pg_temp.as_user(v_student, 'authenticated', format(
    $q$update bookings set status = 'cancelled', stripe_payment_intent_id = 'pi_rls_victim' where id = %L$q$, v_pending));
  if (select status from bookings where id = v_pending) <> 'confirmed' then
    raise exception 'FAIL 4b: cancel with extra column changes was allowed (%)', v_r;
  end if;

  -- 5. Free 1-to-1.
  v_r := pg_temp.as_user(v_student, 'authenticated', format(
    $q$update one_to_ones set student_id = %L, status = 'booked', price = 0,
         payment_method = 'app', payment_status = 'paid' where id = %L$q$, v_student, v_oto));
  if (select status from one_to_ones where id = v_oto) <> 'available' then
    raise exception 'FAIL 5: student booked a free 1-to-1 (%)', v_r;
  end if;

  -- 6. Lift their own block.
  v_r := pg_temp.as_user(v_student, 'authenticated', format(
    $q$update profiles set is_manually_blocked = false, late_cancel_unblocked_until = '2099-01-01' where id = %L$q$, v_student));
  if not (select is_manually_blocked from profiles where id = v_student) then
    raise exception 'FAIL 6: student lifted their own block (%)', v_r;
  end if;

  -- 7. Change their Stripe customer.
  v_r := pg_temp.as_user(v_student, 'authenticated', format(
    $q$update profiles set stripe_customer_id = 'cus_rls_other' where id = %L$q$, v_student));
  if (select stripe_customer_id from profiles where id = v_student) <> 'cus_rls_student' then
    raise exception 'FAIL 7: student changed their Stripe customer (%)', v_r;
  end if;

  -- 8. Record late cancellations against someone else (signed in, and anon).
  v_r := pg_temp.as_user(v_student, 'authenticated', format(
    $q$insert into late_cancellations (user_id, booking_id, session_id, session_start_time, cancelled_at)
       values (%L, %L, %L, now(), now())$q$, v_victim, v_victim_b, v_future));
  v_r := pg_temp.as_user(null, 'anon', format(
    $q$insert into late_cancellations (user_id, booking_id, session_id, session_start_time, cancelled_at)
       values (%L, %L, %L, now(), now())$q$, v_victim, v_victim_b, v_future));
  if exists (select 1 from late_cancellations where user_id = v_victim) then
    raise exception 'FAIL 8: a client recorded a late cancellation for another user';
  end if;

  -- 9. Anyone inserting profile rows.
  v_r := pg_temp.as_user(null, 'anon', format(
    $q$insert into profiles (id, full_name, role) values (%L, 'x', 'admin')$q$, gen_random_uuid()));
  if v_r = 'ok' then
    raise exception 'FAIL 9: anon inserted a profile';
  end if;

  -- ================= legitimate app writes: must still work =================

  -- 10. Own profile fields (settings, push token, notification prefs, 1-to-1 price).
  v_r := pg_temp.as_user(v_student, 'authenticated', format(
    $q$update profiles set full_name = 'Renamed', phone = '07123456789', push_token = 'ExponentPushToken[x]',
         notification_preferences = '{"class_joined": false}', oto_default_price = 3000 where id = %L$q$, v_student));
  if v_r <> 'ok' or (select full_name from profiles where id = v_student) <> 'Renamed' then
    raise exception 'FAIL 10: student could not edit their own profile (%)', v_r;
  end if;

  -- 11. Old cash booking flow: same card-only message as before.
  v_r := pg_temp.as_user(v_student, 'authenticated', format(
    $q$insert into bookings (session_id, student_id, status, payment_method, payment_status)
       values (%L, %L, 'confirmed', 'cash', 'pending')$q$, v_future2, v_student));
  if v_r not like 'Cash payments are no longer accepted%' then
    raise exception 'FAIL 11: cash booking gave a different error: %', v_r;
  end if;

  -- 12. Old cash 1-to-1 flow: same card-only message as before.
  v_r := pg_temp.as_user(v_student, 'authenticated', format(
    $q$update one_to_ones set student_id = %L, status = 'booked', payment_method = 'cash', payment_status = 'pending'
       where id = %L and status = 'available'$q$, v_student, v_oto));
  if v_r not like 'Cash payments are no longer accepted%' then
    raise exception 'FAIL 12: cash 1-to-1 gave a different error: %', v_r;
  end if;

  -- 13. Closing the payment sheet cancels the unpaid card booking.
  v_r := pg_temp.as_user(v_student, 'authenticated', format(
    $q$update bookings set status = 'cancelled', cancelled_at = now() where stripe_payment_intent_id = 'pi_rls_pending'$q$));
  if v_r <> 'ok' or (select status from bookings where id = v_pending) <> 'cancelled' then
    raise exception 'FAIL 13: student could not abandon their unpaid card booking (%)', v_r;
  end if;

  -- 14. Teacher updates a booking in their own session (checked on the row:
  --     an RLS-filtered update succeeds without changing anything).
  v_r := pg_temp.as_user(v_teacher, 'authenticated', format(
    $q$update bookings set payment_status = 'paid' where id = %L$q$, v_victim_b));
  if v_r <> 'ok' or (select payment_status from bookings where id = v_victim_b) <> 'paid' then
    raise exception 'FAIL 14: teacher could not update a booking in their session (%)', v_r;
  end if;

  -- 15. Teacher edits their own 1-to-1.
  v_r := pg_temp.as_user(v_teacher, 'authenticated', format(
    $q$update one_to_ones set title = 'Renamed 1-to-1', price = 4500 where id = %L$q$, v_oto));
  if v_r <> 'ok' or (select price from one_to_ones where id = v_oto) <> 4500 then
    raise exception 'FAIL 15: teacher could not edit their 1-to-1 (%)', v_r;
  end if;

  -- 16. Admin manages blocks and roles.
  v_r := pg_temp.as_user(v_admin, 'authenticated', format(
    $q$update profiles set is_manually_blocked = false, late_cancel_unblocked_until = current_date where id = %L$q$, v_student));
  if v_r <> 'ok' or (select is_manually_blocked from profiles where id = v_student) then
    raise exception 'FAIL 16: admin could not unblock a user (%)', v_r;
  end if;
  v_r := pg_temp.as_user(v_admin, 'authenticated', format(
    $q$update profiles set role = 'teacher' where id = %L$q$, v_victim));
  if v_r <> 'ok' then
    raise exception 'FAIL 16b: admin could not promote a user (%)', v_r;
  end if;

  -- 17. Edge functions (service role) still write freely.
  v_r := pg_temp.as_user(null, 'service_role', format(
    $q$insert into late_cancellations (user_id, booking_id, session_id, session_start_time, cancelled_at)
       values (%L, %L, %L, now(), now())$q$, v_victim, v_victim_b, v_future));
  if v_r <> 'ok' then
    raise exception 'FAIL 17: service role could not record a late cancellation (%)', v_r;
  end if;
  v_r := pg_temp.as_user(null, 'service_role', format(
    $q$update profiles set stripe_customer_id = 'cus_rls_new' where id = %L$q$, v_student));
  if v_r <> 'ok' then
    raise exception 'FAIL 17b: service role could not set a Stripe customer (%)', v_r;
  end if;

  -- 18. Unpaid card bookings release their place after 30 minutes,
  --     but only for classes that haven't happened yet.
  insert into bookings (session_id, student_id, status, payment_method, payment_status, stripe_payment_intent_id)
  values (v_future2, v_victim, 'confirmed', 'app', 'pending', 'pi_rls_stale');
  insert into bookings (session_id, student_id, status, payment_method, payment_status, stripe_payment_intent_id)
  values (v_past, v_victim, 'confirmed', 'app', 'pending', 'pi_rls_old');
  insert into bookings (session_id, student_id, status, payment_method, payment_status, stripe_payment_intent_id)
  values (v_started, v_victim, 'confirmed', 'app', 'pending', 'pi_rls_started');
  update bookings set payment_pending_since = now() - interval '31 minutes'
   where stripe_payment_intent_id in ('pi_rls_stale', 'pi_rls_old', 'pi_rls_started');
  insert into bookings (session_id, student_id, status, payment_method, payment_status, stripe_payment_intent_id)
  values (v_future2, v_student, 'confirmed', 'app', 'pending', 'pi_rls_fresh');

  -- Someone is waiting for both future classes.
  insert into bookings (session_id, student_id, status, payment_method, payment_status, waitlist_position)
  select sid, v_admin, 'waitlisted', 'app', 'pending', 1 from unnest(array[v_future, v_future2]) sid;

  -- Released places are offered through promote-waitlist via pg_net.
  -- Placeholder secrets if the project has none; nothing is sent because
  -- the transaction rolls back.
  if not exists (select 1 from vault.secrets where name = 'project_url') then
    perform vault.create_secret('https://example.invalid', 'project_url');
  end if;
  if not exists (select 1 from vault.secrets where name = 'service_role_key') then
    perform vault.create_secret('test-key', 'service_role_key');
  end if;

  perform release_unpaid_card_bookings();

  if not exists (
    select 1 from net.http_request_queue
     where url like '%/functions/v1/promote-waitlist'
       and convert_from(body, 'UTF8') like '%' || v_future2 || '%'
  ) then
    raise exception 'FAIL 18e: released place was not offered to the waitlist';
  end if;
  if exists (
    select 1 from net.http_request_queue
     where convert_from(body, 'UTF8') like '%' || v_started || '%'
  ) then
    raise exception 'FAIL 18f: waitlist offer queued for a class nobody is waiting for';
  end if;
  -- A class that already had a free place (e.g. an earlier offer that
  -- failed to send) is offered again.
  if not exists (
    select 1 from net.http_request_queue
     where convert_from(body, 'UTF8') like '%' || v_future || '%'
  ) then
    raise exception 'FAIL 18g: open place with a waitlist was not offered';
  end if;

  if (select status from bookings where stripe_payment_intent_id = 'pi_rls_stale') <> 'cancelled' then
    raise exception 'FAIL 18: stale unpaid booking was not released';
  end if;
  if (select status from bookings where stripe_payment_intent_id = 'pi_rls_fresh') <> 'confirmed' then
    raise exception 'FAIL 18b: a fresh unpaid booking was released';
  end if;
  if (select status from bookings where stripe_payment_intent_id = 'pi_rls_old') <> 'confirmed' then
    raise exception 'FAIL 18c: a booking for a past class was changed';
  end if;
  if (select status from bookings where stripe_payment_intent_id = 'pi_rls_started') <> 'confirmed' then
    raise exception 'FAIL 18d: a booking for a class that already started today was changed';
  end if;

  raise notice 'PASS: rls_hardening';
end $$;

rollback;
