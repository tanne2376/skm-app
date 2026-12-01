-- Card only: the club no longer takes cash.
--
-- Older app builds (1.1.0) still show cash buttons and write cash rows
-- straight to the database (class bookings, 1-to-1 bookings) or through
-- create_cash_membership / create_cash_block_purchase. Reject any row that
-- becomes cash from now on, whichever path it comes through. Existing cash
-- rows are untouched: confirming or cancelling them still works because
-- their payment_method doesn't change.

create or replace function reject_new_cash_payment()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.payment_method::text = 'cash'
     and (tg_op = 'INSERT' or old.payment_method is distinct from new.payment_method) then
    raise exception 'Cash payments are no longer accepted. Please pay by card, Apple Pay or Google Pay.'
      using errcode = 'P0001', hint = 'card_only';
  end if;
  return new;
end;
$$;

drop trigger if exists reject_new_cash_payment on bookings;
create trigger reject_new_cash_payment
  before insert or update of payment_method on bookings
  for each row execute function reject_new_cash_payment();

drop trigger if exists reject_new_cash_payment on one_to_ones;
create trigger reject_new_cash_payment
  before insert or update of payment_method on one_to_ones
  for each row execute function reject_new_cash_payment();

drop trigger if exists reject_new_cash_payment on memberships;
create trigger reject_new_cash_payment
  before insert or update of payment_method on memberships
  for each row execute function reject_new_cash_payment();

drop trigger if exists reject_new_cash_payment on blocks;
create trigger reject_new_cash_payment
  before insert or update of payment_method on blocks
  for each row execute function reject_new_cash_payment();
