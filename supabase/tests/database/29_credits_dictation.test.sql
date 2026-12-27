begin;
select plan(45);

insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000a1', 'a@test.local',
   '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1990-01-01","gender":"female"},"consent":{"accepted":true}}', '{}');
create function pg_temp.a() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000a1'::uuid $$;
-- k(1), k(2) ...: fingerprints of different recordings.
create function pg_temp.k(n int) returns text language sql immutable as $$ select md5('recording ' || n) $$;
create function pg_temp.bal() returns text language sql as $$ select balance || '/' || held from public.credit_accounts where user_id = pg_temp.a() $$;
create function pg_temp.used(p_seconds int) returns void language sql as $$
  insert into public.usage_ledger (user_id, kind, quantity, created_at)
  values (pg_temp.a(), 'stt', p_seconds, greatest(private.prague_day_start(), now() - interval '5 minutes')) $$;
create function pg_temp.fresh() returns void language sql as $$ delete from public.usage_ledger where user_id = pg_temp.a() $$;
create function pg_temp.as_user(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub":"%s","role":"authenticated"}', p_user), true) $$;
grant execute on function pg_temp.as_user(uuid), pg_temp.a() to authenticated;
update public.app_config set value = '"all"' where key = 'stt.access';
update public.app_config set value = '100' where key = 'limits.stt_per_minute';

-- The price -----------------------------------------------------------------------------------
select is(private.stt_price(pg_temp.a(), 1), 0, '0:01 free');
select is(private.stt_price(pg_temp.a(), 120), 0, '2:00 free');
select is(private.stt_price(pg_temp.a(), 121), 10, '2:01: 10');
select is(private.stt_price(pg_temp.a(), 420), 10, '7:00: 10');
select is(private.stt_price(pg_temp.a(), 421), 20, '7:01: 20');
select is(private.stt_price(pg_temp.a(), 600), 20, '10:00: 20');
select pg_temp.used(3480);   -- one long row counts as its 2 free minutes only
select is(private.stt_free_left(pg_temp.a()), 3480, 'only the free part counts');
select pg_temp.fresh();
select pg_temp.used(120) from generate_series(1, 29);
select is(private.stt_free_left(pg_temp.a()), 120, '58 free minutes used: 2 left');
select is(private.stt_price(pg_temp.a(), 121), 10, 'the last 2 free minutes still count');
select pg_temp.used(60);
select is(private.stt_price(pg_temp.a(), 60), 0, 'what is left can be used');
select is(private.stt_price(pg_temp.a(), 61), 10, 'more than what is left: charged from the first second');
select pg_temp.used(60);
select is(private.stt_price(pg_temp.a(), 1), 10, 'after 60 free minutes: 10 for up to 5 minutes');
select is(private.stt_price(pg_temp.a(), 600), 20, 'and 20 for 10');
select pg_temp.fresh();

-- Off: as before ------------------------------------------------------------------------------
select is(public.stt_begin(pg_temp.a(), 600) ->> 'ok', 'true', 'off: no key needed (the deployed function)');
select pg_temp.used(3590);
select is(public.stt_begin(pg_temp.a(), 30, pg_temp.k(1)) ->> 'code', 'DAILY_LIMIT', 'off: the daily limit');
select pg_temp.fresh();
set local role authenticated;
select pg_temp.as_user(pg_temp.a());
select is(public.dictation_rules(), '{"on": false}'::jsonb, 'off: no rules for the app');
reset role;

-- On, without credits -------------------------------------------------------------------------
update public.app_config set value = '"all"' where key = 'credits.access';
set local role authenticated;
select is(public.dictation_rules(), '{"on": true, "credits": 10, "blockSeconds": 300, "freeSeconds": 120, "freeSecondsLeftToday": 3600, "maxSeconds": 600}'::jsonb, 'the rules for the app');
reset role;
select is(public.stt_begin(pg_temp.a(), 120, pg_temp.k(1)) ->> 'ok', 'true', '0 credits: a short message still works');
select is(public.stt_begin(pg_temp.a(), 121, pg_temp.k(1)), '{"ok": false, "code": "NO_CREDITS", "available": 0, "needed": 10}'::jsonb, 'a paid length does not');
select pg_temp.used(100) from generate_series(1, 2);
select is(public.stt_begin(pg_temp.a(), 100, pg_temp.k(1)) ->> 'ok', 'true', 'up to 5 minutes a day');
select is(public.stt_begin(pg_temp.a(), 101, pg_temp.k(1)) ->> 'code', 'NO_CREDITS', 'and not more');
select pg_temp.fresh();
select throws_ok($$ select public.stt_begin(pg_temp.a(), 10) $$, '22023', null, 'with credits the recording needs its key');
select throws_ok($$ select public.stt_begin(pg_temp.a(), 10, 'x:y') $$, '22023', null, 'and a real one');
select is((select count(*)::int from public.credit_ledger), 0, 'nothing charged so far');

-- On, with credits ----------------------------------------------------------------------------
select private.credit_add(pg_temp.a(), 'purchase', 50, 'purchase:d1');
select public.stt_begin(pg_temp.a(), 90, pg_temp.k(2));
select public.stt_log(pg_temp.a(), 90, pg_temp.k(2));
select is(pg_temp.bal(), '50/0', 'a short message is free');
select is(public.stt_begin(pg_temp.a(), 300, pg_temp.k(3)) ->> 'model', 'gpt-transcribe', 'a paid one starts, with the settings');
select is(pg_temp.bal(), '50/10', '10 held');
select public.stt_log(pg_temp.a(), 300, pg_temp.k(3));
select is(pg_temp.bal(), '40/0', 'charged with the text');
select is(public.stt_begin(pg_temp.a(), 300, pg_temp.k(3)) ->> 'ok', 'true', 'the same recording again');
select public.stt_log(pg_temp.a(), 300, pg_temp.k(3));
select is(pg_temp.bal(), '40/0', 'is not charged again');
select public.stt_begin(pg_temp.a(), 500, pg_temp.k(4));
select is(pg_temp.bal(), '40/20', '20 held for more than 7 minutes');
select public.stt_release(pg_temp.a(), pg_temp.k(4));
select is(pg_temp.bal(), '40/0', 'a failure gives them back');
select lives_ok($$ select public.stt_release(pg_temp.a(), pg_temp.k(99)) $$, 'releasing nothing is fine');
select public.stt_begin(pg_temp.a(), 500, pg_temp.k(4));
select public.stt_log(pg_temp.a(), 500, pg_temp.k(4));
select is(pg_temp.bal(), '20/0', 'the retry is charged once');
select public.stt_begin(pg_temp.a(), 500, pg_temp.k(5));
select public.stt_log(pg_temp.a(), 500, null);
select is(pg_temp.bal(), '20/20', 'no text: counted, not charged');
select public.stt_release(pg_temp.a(), pg_temp.k(5));

-- All credits held by something else: refused with the numbers ----------------------------------------
select private.credit_hold(pg_temp.a(), 'reply', 'reply:d', 10);
select is(public.stt_begin(pg_temp.a(), 500, pg_temp.k(6)), '{"ok": false, "code": "NO_CREDITS", "available": 10, "needed": 20}'::jsonb, 'not enough for this length');
select private.credit_release(pg_temp.a(), 'reply:d');
-- Already paid for and now at 0: the text is still delivered.
select private.credit_add(pg_temp.a(), 'refund', -20, 'refund:d1');
select is(public.stt_begin(pg_temp.a(), 500, pg_temp.k(4)) ->> 'ok', 'true', 'a paid recording works with 0 credits');

-- Nobody is blocked by the day --------------------------------------------------------------------------
select private.credit_add(pg_temp.a(), 'purchase', 100, 'purchase:d2');
select pg_temp.fresh();
select pg_temp.used(600) from generate_series(1, 40);
select is(public.stt_begin(pg_temp.a(), 30, pg_temp.k(7)) ->> 'ok', 'true', 'after 400 minutes in a day dictation goes on');
select is(pg_temp.bal(), '100/10', 'at the normal price');
set local role authenticated;
select is(public.dictation_rules() ->> 'freeSecondsLeftToday', '0', 'and the app knows');
reset role;
select is(public.stt_begin(pg_temp.a(), 700, pg_temp.k(8)) ->> 'code', 'TOO_LONG', '10 minutes at most');
update public.app_config set value = '1' where key = 'limits.stt_per_minute';
insert into public.usage_ledger (user_id, kind, quantity) values (pg_temp.a(), 'stt', 5);
select is(public.stt_begin(pg_temp.a(), 30, pg_temp.k(9)) ->> 'code', 'RATE_LIMITED', 'the limit per minute stays');

-- Rights and the balance -----------------------------------------------------------------------------------
select ok(not has_function_privilege('authenticated', 'public.stt_begin(uuid, int, text)', 'execute')
  and not has_function_privilege('authenticated', 'public.stt_log(uuid, int, text)', 'execute')
  and not has_function_privilege('authenticated', 'public.stt_release(uuid, text)', 'execute'), 'closed to the app');
select ok(has_function_privilege('service_role', 'public.stt_begin(uuid, int, text)', 'execute')
  and has_function_privilege('service_role', 'public.stt_log(uuid, int, text)', 'execute')
  and has_function_privilege('service_role', 'public.stt_release(uuid, text)', 'execute'), 'open to the function');
select is((select count(*)::int from ops.credit_mismatches()), 0, 'every balance matches its ledger');

select * from finish();
rollback;
