begin;
select plan(58);

-- a and b: two ordinary users. t: a tester.
insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000a1', 'a@test.local',
   '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1990-01-01","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000a2', 'b@test.local',
   '{"profile":{"displayName":"Petra","vocative":"Petro","dateOfBirth":"1991-01-01","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000a3', 't@test.local',
   '{"profile":{"displayName":"Eva","vocative":"Evo","dateOfBirth":"1992-03-03","gender":"female"},"consent":{"accepted":true}}', '{}');
select ops.set_tester('t@test.local', true);

create function pg_temp.a() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000a1'::uuid $$;
create function pg_temp.b() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000a2'::uuid $$;
create function pg_temp.t() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000a3'::uuid $$;
create function pg_temp.bal(u uuid) returns text language sql as $$
  select balance || '/' || held from public.credit_accounts where user_id = u $$;
create function pg_temp.as_user(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub":"%s","role":"authenticated"}', p_user), true) $$;
grant execute on function pg_temp.as_user(uuid), pg_temp.a(), pg_temp.b(), pg_temp.t() to authenticated;

-- Settings and the switch ------------------------------------------------------------------
select is((select value #>> '{}' from public.app_config where key = 'credits.access'), 'off', 'credits start switched off');
select ok(not private.credits_on(pg_temp.a()) and not private.credits_on(pg_temp.t()), 'off: nobody is on credits');
update public.app_config set value = '"testers"' where key = 'credits.access';
select ok(private.credits_on(pg_temp.t()), 'testers: a tester is');
select ok(not private.credits_on(pg_temp.a()), 'testers: an ordinary user is not');
update public.app_config set value = '"all"' where key = 'credits.access';
select ok(private.credits_on(pg_temp.a()), 'all: everybody is');
update public.app_config set value = '"typo"' where key = 'credits.access';
select ok(not private.credits_on(pg_temp.t()), 'an unknown value means off');
update public.app_config set value = '"off"' where key = 'credits.access';

-- Adding credits ----------------------------------------------------------------------------
select ok(private.credit_add(pg_temp.a(), 'welcome', 100, 'welcome:a'), 'welcome credits are added');
select ok(not private.credit_add(pg_temp.a(), 'welcome', 100, 'welcome:a'), 'the same key a second time adds nothing');
select is(pg_temp.bal(pg_temp.a()), '100/0', 'balance 100 after both');
select ok(not private.credit_add(pg_temp.b(), 'welcome', 100, 'welcome:a'), 'a key is unique across users too');
select is(pg_temp.bal(pg_temp.b()), '0/0', 'so the other user gets nothing');
select throws_ok($$ select private.credit_add(pg_temp.a(), 'charge', -10, 'x:1') $$, '22023', null, 'a charge cannot be added directly');
select throws_ok($$ select private.credit_add(pg_temp.a(), 'purchase', -10, 'x:2') $$, '23514', null, 'a purchase cannot be negative');
select throws_ok($$ select private.credit_add(pg_temp.a(), 'refund', 10, 'x:3') $$, '23514', null, 'a refund cannot be positive');
select throws_ok($$ select private.credit_add(pg_temp.a(), 'correction', 10, 'x:4') $$, '23514', null, 'a correction needs a reason');
select throws_ok($$ select private.credit_add(pg_temp.a(), 'purchase', 0, 'x:5') $$, '23514', null, 'a movement of 0 is refused');
select throws_ok($$ select private.credit_add(null, 'purchase', 5, 'x:6') $$, '22023', null, 'no user is refused');
select is(pg_temp.bal(pg_temp.a()), '100/0', 'refused calls change nothing');

-- Hold and settle ---------------------------------------------------------------------------
select is(private.credit_hold(pg_temp.a(), 'reply', 'reply:1', 10), '{"ok": true, "paid": false, "available": 90}'::jsonb, 'hold 10');
select is(pg_temp.bal(pg_temp.a()), '100/10', 'held, not charged yet');
select is(private.credit_hold(pg_temp.a(), 'reply', 'reply:1', 10) ->> 'ok', 'true', 'the same work again joins its hold');
select is(pg_temp.bal(pg_temp.a()), '100/10', 'and holds nothing more');
select is(private.credit_settle(pg_temp.a(), 'reply:1'), 10, 'settle charges 10');
select is(pg_temp.bal(pg_temp.a()), '90/0', 'charged, hold closed');
select is(private.credit_settle(pg_temp.a(), 'reply:1'), 0, 'settling again charges nothing');
select is(pg_temp.bal(pg_temp.a()), '90/0', 'balance unchanged');
select is(private.credit_hold(pg_temp.a(), 'reply', 'reply:1', 10) ->> 'paid', 'true', 'work already paid for is free from now on');
select throws_ok($$ select private.credit_settle(pg_temp.a(), 'reply:none') $$, 'P0002', null, 'settling work never held is an error');
select throws_ok($$ select private.credit_settle(pg_temp.b(), 'reply:1') $$, 'P0002', null, 'another user cannot settle it');

-- Hold and release --------------------------------------------------------------------------
select is(private.credit_hold(pg_temp.a(), 'voice', 'voice:1', 50) ->> 'available', '40', 'hold 50 for a voice reply');
select ok(not private.credit_release(pg_temp.b(), 'voice:1'), 'another user cannot release it');
select ok(private.credit_release(pg_temp.a(), 'voice:1'), 'release after a failure');
select is(pg_temp.bal(pg_temp.a()), '90/0', 'all credits are back');
select ok(not private.credit_release(pg_temp.a(), 'voice:1'), 'releasing twice gives back once');
select is(pg_temp.bal(pg_temp.a()), '90/0', 'balance unchanged by the second release');
select is(private.credit_hold(pg_temp.a(), 'voice', 'voice:1', 50) ->> 'paid', 'false', 'a retry after a failure needs a new hold');
select is(private.credit_settle(pg_temp.a(), 'voice:1'), 50, 'and is charged when it works');

-- Not enough --------------------------------------------------------------------------------
select is(private.credit_hold(pg_temp.a(), 'voice', 'voice:2', 50),
  '{"ok": false, "code": "NO_CREDITS", "available": 40, "needed": 50}'::jsonb, 'too few credits: refused, with the numbers');
select is(private.credit_hold(pg_temp.a(), 'reply', 'reply:2', 40) ->> 'available', '0', 'exactly enough works');
select is(private.credit_hold(pg_temp.a(), 'reply', 'reply:3', 10) ->> 'code', 'NO_CREDITS', 'held credits cannot be held twice');
select throws_ok($$ select private.credit_hold(pg_temp.a(), 'reply', 'reply:4', 0) $$, '22023', null, 'a hold of 0 is refused');

-- Cleanup -----------------------------------------------------------------------------------
select is(ops.credit_sweep(), 0, 'a fresh hold is left alone');
update public.credit_holds set expires_at = now() - interval '1 second' where key = 'reply:2';
select is(ops.credit_sweep(), 1, 'an old hold is given back');
select is(pg_temp.bal(pg_temp.a()), '40/0', 'its credits are back');
select is(private.credit_settle(pg_temp.a(), 'reply:2'), 40, 'a slow reply that still arrived is charged once');
select is(pg_temp.bal(pg_temp.a()), '0/0', 'and the held credits stay correct');

-- A refund after spending -------------------------------------------------------------------
select private.credit_add(pg_temp.a(), 'refund', -30, 'refund:1');
select is(pg_temp.bal(pg_temp.a()), '-30/0', 'the balance can go below zero');
select private.credit_add(pg_temp.a(), 'purchase', 400, 'purchase:1');
select is(pg_temp.bal(pg_temp.a()), '370/0', 'the next pack fills the gap first');

-- The ledger cannot be changed --------------------------------------------------------------
select throws_ok($$ update public.credit_ledger set amount = 999 where key = 'purchase:1' $$, '55000', null, 'a row cannot be edited');
select throws_ok($$ delete from public.credit_ledger where key = 'purchase:1' $$, '55000', null, 'a row cannot be deleted');

-- The app sees its own credits only ---------------------------------------------------------
set local role authenticated;
select pg_temp.as_user(pg_temp.a());
select is(public.my_credits(), '{"on": false, "balance": 370, "held": 0, "available": 370}'::jsonb, 'my_credits');
select is(jsonb_array_length(public.my_credit_history(null, 2)), 2, 'history is paged');
select pg_temp.as_user(pg_temp.t());
select is(public.my_credits() ->> 'balance', '0', 'a user without credits sees 0');
select is(public.my_credit_history(), '[]'::jsonb, 'and nobody else''s history');
select throws_ok($$ select 1 from public.credit_ledger $$, '42501', null, 'no direct reading');
reset role;
set local role service_role;
select throws_ok($$ update public.credit_accounts set balance = 1000000 $$, '42501', null, 'not even the service role can set a balance');
reset role;

-- The check ---------------------------------------------------------------------------------
select is(ops.credit_check(), 0, 'every balance matches its ledger');

-- Deleting the account ----------------------------------------------------------------------
delete from auth.users where id = pg_temp.a();
select is((select count(*)::int from public.credit_ledger where user_id = pg_temp.a())
        + (select count(*)::int from public.credit_holds where user_id = pg_temp.a())
        + (select count(*)::int from public.credit_accounts where user_id = pg_temp.a()), 0, 'deleting an account removes its credits');

select * from finish();
rollback;
