begin;
select plan(17);

-- u1 new user, u2 second user, t1 test access (Claudia / developer).
insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000f1', 'buyer@test.local',
   '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1990-01-01","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000f2', 'second@test.local',
   '{"profile":{"displayName":"Eva","vocative":"Evo","dateOfBirth":"1991-02-02","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000f3', 'tester@test.local',
   '{"profile":{"displayName":"Claudia","vocative":"Claudie","dateOfBirth":"1985-05-05","gender":"female"},"consent":{"accepted":true}}', '{}');
select ops.grant_test_access('tester@test.local');

-- No free trial at launch.
select is(private.config_int('trial.total_replies', 5), 0, 'the free trial is off');
select is(private.trial_remaining('00000000-0000-0000-0000-0000000000f1'), 0, 'a new user has no free replies');
select is(public.begin_turn('00000000-0000-0000-0000-0000000000f1', gen_random_uuid()) ->> 'decision', 'paywall',
  'a new user is asked to subscribe before the first reply');

-- Only the service role may store a subscription.
set local role authenticated;
select throws_ok(
  $$ select public.payments_apply('00000000-0000-0000-0000-0000000000f1', true, 'p', 'app_store', now() + interval '1 month', true) $$,
  '42501', null, 'a signed-in user cannot grant themselves a subscription');
reset role;

-- A purchase opens the app.
set local role service_role;
select is(public.payments_apply('00000000-0000-0000-0000-0000000000f1', true, 'saohlin_monthly', 'app_store',
  now() + interval '1 month', true, 'evt-1', 'INITIAL_PURCHASE') ->> 'active', 'true', 'after a purchase the user is paid');
reset role;
select ok(private.is_paid('00000000-0000-0000-0000-0000000000f1'), 'is_paid agrees');
select is((select plan::text from public.entitlements where user_id = '00000000-0000-0000-0000-0000000000f1'), 'founding',
  'Private Members are on the founding plan');
select is((select store::text from public.entitlements where user_id = '00000000-0000-0000-0000-0000000000f1'), 'app_store',
  'the store is recorded');
select isnt(public.begin_turn('00000000-0000-0000-0000-0000000000f1', null) ->> 'decision', 'paywall',
  'a subscriber gets replies');

-- The same webhook event twice changes nothing the second time.
set local role service_role;
select is(public.payments_apply('00000000-0000-0000-0000-0000000000f1', false, 'saohlin_monthly', 'app_store',
  now() - interval '1 day', false, 'evt-1', 'INITIAL_PURCHASE') ->> 'duplicate', 'true', 'a redelivered event is ignored');
reset role;
select ok(private.is_paid('00000000-0000-0000-0000-0000000000f1'), '... and the user stays paid');

-- Expiry closes it again; the plan joined on is kept.
set local role service_role;
select public.payments_apply('00000000-0000-0000-0000-0000000000f1', false, 'saohlin_monthly', 'app_store',
  now() - interval '1 day', false, 'evt-2', 'EXPIRATION');
reset role;
select ok(not private.is_paid('00000000-0000-0000-0000-0000000000f1'), 'an expired subscription is not paid');
select is((select plan::text from public.entitlements where user_id = '00000000-0000-0000-0000-0000000000f1'), 'founding',
  'the founding plan is kept for when they come back');

-- A sync without an event id (from the app) works, and an unknown user is refused.
set local role service_role;
select is(public.payments_apply('00000000-0000-0000-0000-0000000000f2', true, 'saohlin_monthly', 'app_store',
  now() + interval '1 month', true) ->> 'active', 'true', 'a sync from the app opens it too');
select is(public.payments_apply('00000000-0000-0000-0000-0000000000ff', true, null, null, null, null) ->> 'reason', 'no_user',
  'an unknown user is refused');

-- Test access is never touched by a sync.
select is(public.payments_apply('00000000-0000-0000-0000-0000000000f3', false, null, null, now() - interval '1 day', false)
  ->> 'testAccess', 'true', 'a test-access account is left alone');
reset role;
select ok(private.is_unlimited('00000000-0000-0000-0000-0000000000f3'), '... and keeps unlimited access');

select * from finish();
rollback;
