begin;
select plan(41);

-- a: on credits, no membership. b: somebody else.
insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000a1', 'a@test.local',
   '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1990-01-01","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000a2', 'b@test.local',
   '{"profile":{"displayName":"Petra","vocative":"Petro","dateOfBirth":"1991-01-01","gender":"female"},"consent":{"accepted":true}}', '{}');
create function pg_temp.a() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000a1'::uuid $$;
create function pg_temp.b() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000a2'::uuid $$;
-- m(1) .. m(9): the answers below.
create function pg_temp.m(n int) returns uuid language sql immutable as $$ select ('00000000-0000-4000-8000-0000000000b' || n)::uuid $$;
create function pg_temp.bal() returns text language sql as $$ select balance || '/' || held from public.credit_accounts where user_id = pg_temp.a() $$;
create function pg_temp.as_user(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub":"%s","role":"authenticated"}', p_user), true) $$;
create temp table t (k text primary key, v jsonb) on commit drop;
grant all on t to authenticated, service_role;
create function pg_temp.job(p_k text) returns uuid language sql as $$ select (v ->> 'job')::uuid from t where k = p_k $$;
grant execute on function pg_temp.as_user(uuid), pg_temp.a(), pg_temp.b(), pg_temp.m(int) to authenticated;

insert into public.conversations (id, user_id, origin) values
  ('00000000-0000-4000-8000-0000000000c1', pg_temp.a(), 'chat'),
  ('00000000-0000-4000-8000-0000000000c2', pg_temp.b(), 'chat');
insert into public.messages (id, conversation_id, user_id, role, content_enc, status)
select pg_temp.m(n), '00000000-0000-4000-8000-0000000000c1', pg_temp.a(), 'assistant', private.encrypt(pg_temp.a(), body), 'complete'
from (values (1, repeat('a', 300)), (2, repeat('a', 301)), (3, repeat('č', 860)), (4, 'Jsem tady s tebou.'), (5, 'Ano. 🌸'), (6, repeat('x', 6001)),
             (7, repeat('a', 3000)), (8, repeat('a', 3000))) as x(n, body);
insert into public.messages (id, conversation_id, user_id, role, content_enc, status) values
  (pg_temp.m(9), '00000000-0000-4000-8000-0000000000c2', pg_temp.b(), 'assistant', private.encrypt(pg_temp.b(), 'Cizí odpověď.'), 'complete');
insert into public.message_meta (message_id, user_id, model, mode, crisis_flag) values (pg_temp.m(4), pg_temp.a(), 'x', 'HRANICE', true);
update public.app_config set value = '"all"' where key = 'tts.access';
update public.app_config set value = '100' where key = 'limits.tts_per_minute';

-- The price -----------------------------------------------------------------------------------
select is(private.voice_price(pg_temp.m(1), 1), 10, '1 character: 10');
select is(private.voice_price(pg_temp.m(1), 300), 10, '300: 10');
select is(private.voice_price(pg_temp.m(1), 301), 20, '301: 20');
select is(private.voice_price(pg_temp.m(1), 860), 30, '860: 30');
select is(private.voice_price(pg_temp.m(1), 0), 0, 'nothing: 0');
select is(private.voice_price(pg_temp.m(4), 860), 0, 'crisis help: 0');

-- Off: as before ------------------------------------------------------------------------------
select is(public.tts_begin(pg_temp.a(), pg_temp.m(1)) ->> 'code', 'NOT_AVAILABLE', 'off: listening needs a membership');
set local role authenticated;
select pg_temp.as_user(pg_temp.a());
select is(public.voice_prices(array[pg_temp.m(1)]), '{}'::jsonb, 'off: no prices');
reset role;

-- On: the prices the app shows -----------------------------------------------------------------
update public.app_config set value = '"all"' where key = 'credits.access';
set local role authenticated;
select ok(public.tts_available(), 'credits need no membership');
select is(public.voice_prices(array[pg_temp.m(1), pg_temp.m(2), pg_temp.m(3), pg_temp.m(4), pg_temp.m(5), pg_temp.m(9)]),
  jsonb_build_object(pg_temp.m(1), 10, pg_temp.m(2), 20, pg_temp.m(3), 30, pg_temp.m(4), 0, pg_temp.m(5), 10),
  'a price per answer; somebody else''s is left out');
select is(public.voice_prices(null), '{}'::jsonb, 'no answers, no prices');
select throws_ok($$ select public.voice_prices(array(select gen_random_uuid() from generate_series(1, 101))) $$, '22023', null, 'at most 100 at once');
reset role;

-- No credits ------------------------------------------------------------------------------------
select is(public.tts_begin(pg_temp.a(), pg_temp.m(3)), '{"ok": false, "code": "NO_CREDITS", "available": 0, "needed": 30}'::jsonb, 'refused, with the numbers');
select is((select count(*)::int from public.tts_audio), 0, 'nothing is started');
select is((select count(*)::int from public.usage_ledger where kind = 'tts'), 0, 'and nothing counted');
select is(public.tts_begin(pg_temp.a(), pg_temp.m(4)) ->> 'isNew', 'true', 'crisis help is read aloud with 0 credits');

-- Held, joined, charged when the file is stored ---------------------------------------------------
select private.credit_add(pg_temp.a(), 'purchase', 100, 'purchase:v1');
insert into t values ('j3', public.tts_begin(pg_temp.a(), pg_temp.m(3)));
select is(pg_temp.bal(), '100/30', '30 held');
select is(public.tts_begin(pg_temp.a(), pg_temp.m(3)) ->> 'isNew', 'false', 'a second tap joins');
select is(pg_temp.bal(), '100/30', 'and holds nothing more');
select public.tts_finish(pg_temp.job('j3'), true, 'x/3.mp3', 1000, true);
select is(pg_temp.bal(), '70/0', 'charged when stored');
select public.tts_finish(pg_temp.job('j3'), true, 'x/3.mp3', 1000, true);
select is(pg_temp.bal(), '70/0', 'finishing twice charges once');
select is(public.tts_begin(pg_temp.a(), pg_temp.m(3)) ->> 'saved', 'x/3.mp3', 'a replay is the saved file');
select is(pg_temp.bal(), '70/0', 'and free');
set local role authenticated;
select is(public.voice_prices(array[pg_temp.m(3)]), jsonb_build_object(pg_temp.m(3), 0), 'the app shows it as free');
reset role;

-- The saved file is deleted after 90 days: made again, free, also with no credits ---------------------
update public.tts_audio set created_at = now() - interval '91 days' where id = pg_temp.job('j3');
select ops.tts_sweep();
select ok(not exists (select 1 from public.tts_audio where message_id = pg_temp.m(3)), 'the file is gone');
select private.credit_add(pg_temp.a(), 'refund', -70, 'refund:v1');
insert into t values ('j3b', public.tts_begin(pg_temp.a(), pg_temp.m(3)));
select is((select v ->> 'isNew' from t where k = 'j3b'), 'true', 'made again with 0 credits');
select public.tts_finish(pg_temp.job('j3b'), true, 'x/3b.mp3', 1000, true);
select is(pg_temp.bal(), '0/0', 'and not charged again');
update public.app_config set value = '99' where key = 'tts.settings_version';
select is(public.tts_begin(pg_temp.a(), pg_temp.m(3)) ->> 'isNew', 'true', 'free after a change of the voice settings too');
select private.credit_add(pg_temp.a(), 'purchase', 1000, 'purchase:v2');

-- Failures -----------------------------------------------------------------------------------------
insert into t values ('j2', public.tts_begin(pg_temp.a(), pg_temp.m(2)));
select is(pg_temp.bal(), '1000/20', '20 held');
select public.tts_finish(pg_temp.job('j2'), false, null, null, false);
select is(pg_temp.bal(), '1000/0', 'a failure gives them back');
insert into t values ('j2b', public.tts_begin(pg_temp.a(), pg_temp.m(2)));
select is(pg_temp.bal(), '1000/20', 'a new try holds again');
update public.tts_audio set updated_at = now() - interval '4 minutes' where id = pg_temp.job('j2b');
select ops.tts_sweep();
select is(pg_temp.bal(), '1000/0', 'the function died: the sweep gives them back');
select public.tts_finish(pg_temp.job('j2b'), true, 'x/2.mp3', 1000, true);
select is(pg_temp.bal(), '1000/0', 'a file that comes after the sweep is not stored and not charged');
select is(public.tts_begin(pg_temp.a(), pg_temp.m(6)) ->> 'code', 'TOO_LONG', 'too long: refused');
select is(pg_temp.bal(), '1000/0', 'before anything is held');

-- No daily limit, still a limit per minute ------------------------------------------------------------
insert into t values ('j7', public.tts_begin(pg_temp.a(), pg_temp.m(7)));
insert into t values ('j8', public.tts_begin(pg_temp.a(), pg_temp.m(8)));
insert into public.usage_ledger (user_id, kind, quantity, created_at) values (pg_temp.a(), 'tts', 8000, now() - interval '5 minutes');
insert into t values ('j1', public.tts_begin(pg_temp.a(), pg_temp.m(1)));
select is((select v ->> 'isNew' from t where k = 'j1'), 'true', 'more than 8,000 characters in a day');
select is(pg_temp.bal(), '1000/210', 'each held at its own price');
update public.app_config set value = '1' where key = 'limits.tts_per_minute';
select is(public.tts_begin(pg_temp.a(), pg_temp.m(5)) ->> 'code', 'RATE_LIMITED', 'the limit per minute stays');

-- Rights and the balance --------------------------------------------------------------------------------
select is(public.tts_begin(pg_temp.a(), pg_temp.m(9)) ->> 'code', 'NOT_FOUND', 'somebody else''s answer');
select ok(not has_function_privilege('authenticated', 'public.tts_begin(uuid, uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public.tts_finish(uuid, boolean, text, int, boolean)', 'execute')
  and not has_function_privilege('anon', 'public.voice_prices(uuid[])', 'execute'), 'who may call what');
select is((select count(*)::int from ops.credit_mismatches()), 0, 'every balance matches its ledger');

select * from finish();
rollback;
