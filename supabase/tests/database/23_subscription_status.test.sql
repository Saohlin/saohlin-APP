begin;
select plan(9);

insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000a7', 'android@test.local',
   '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1990-01-01","gender":"female"},"consent":{"accepted":true}}', '{}');

create function pg_temp.as_user(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub":"%s","role":"authenticated"}', p_user), true);
$$;
grant execute on function pg_temp.as_user(text) to authenticated;
create temp table m (v jsonb) on commit drop;
grant all on m to authenticated;

-- A Google Play subscription that renews.
set local role service_role;
select public.payments_apply('00000000-0000-0000-0000-0000000000a7', true, 'saohlin_monthly_founding', 'play_store',
  '2026-12-29 10:00+00', true, 'g-1', 'INITIAL_PURCHASE');
reset role;

set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a7');
insert into m select public.get_me() -> 'entitlement';
reset role;
select is((select v ->> 'active' from m), 'true', 'a Play Store subscriber is a member');
select is((select v ->> 'store' from m), 'play_store', 'the store is shown');
select is((select (v ->> 'renewsAt')::timestamptz from m), '2026-12-29 10:00+00'::timestamptz, 'the next renewal date is shown');
select is((select v ->> 'billingProblem' from m), 'false', 'no payment problem');

-- The card fails: Google retries during the grace period; access stays, the app warns.
set local role service_role;
select public.payments_apply('00000000-0000-0000-0000-0000000000a7', true, 'saohlin_monthly_founding', 'play_store',
  '2027-01-05 10:00+00', false, 'g-2', 'BILLING_ISSUE', true);
reset role;
delete from m;
set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a7');
insert into m select public.get_me() -> 'entitlement';
reset role;
select is((select v ->> 'active' from m), 'true', 'still a member during the grace period');
select is((select v ->> 'billingProblem' from m), 'true', '... with the payment problem flagged');
select is((select v ->> 'renewsAt' from m), null, 'no renewal date while it does not renew');

-- Paid again: the flag clears.
set local role service_role;
select public.payments_apply('00000000-0000-0000-0000-0000000000a7', true, 'saohlin_monthly_founding', 'play_store',
  '2027-01-29 10:00+00', true, 'g-3', 'RENEWAL', false);
reset role;
select is((select billing_issue from public.entitlements where user_id = '00000000-0000-0000-0000-0000000000a7'), false,
  'a successful renewal clears the problem');

set local role authenticated;
select throws_ok(
  $$ select public.payments_apply('00000000-0000-0000-0000-0000000000a7', true, null, null, null, true, null, null, false) $$,
  '42501', null, 'the app still cannot write a subscription');
reset role;

select * from finish();
rollback;
