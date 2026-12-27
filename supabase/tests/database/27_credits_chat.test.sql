begin;
select plan(31);

-- a: ordinary user, no membership. t: a tester with unlimited test access.
insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000a1', 'a@test.local',
   '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1990-01-01","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000a3', 't@test.local',
   '{"profile":{"displayName":"Eva","vocative":"Evo","dateOfBirth":"1992-03-03","gender":"female"},"consent":{"accepted":true}}', '{}');
select ops.set_tester('t@test.local', true);
select ops.grant_test_access('t@test.local');
update public.app_config set value = '100' where key = 'limits.rate_per_minute';
insert into public.cards (id, position, name, status, art_path) values
  ('00000000-0000-4000-8000-00000000ca4d', 1, 'Důvěra', 'published', '00000000-0000-4000-8000-00000000ca4d/11111111-1111-1111-1111-111111111111.webp');

create temp table t (k text primary key, v jsonb) on commit drop;
grant all on t to authenticated, service_role;
create function pg_temp.a() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000a1'::uuid $$;
create function pg_temp.t() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000a3'::uuid $$;
create function pg_temp.v(p_k text) returns jsonb language sql as $$ select v from t where k = p_k $$;
create function pg_temp.msg(p_k text) returns uuid language sql as $$ select (v ->> 'userMessageId')::uuid from t where k = p_k $$;
create function pg_temp.bal(u uuid) returns text language sql as $$ select balance || '/' || held from public.credit_accounts where user_id = u $$;
create function pg_temp.st(p_k text) returns text language sql as $$ select status::text from public.messages where id = pg_temp.msg(p_k) $$;
create function pg_temp.as_user(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub":"%s","role":"authenticated"}', p_user), true) $$;
grant execute on function pg_temp.as_user(uuid), pg_temp.a(), pg_temp.t(), pg_temp.v(text) to authenticated;

-- Settings -----------------------------------------------------------------------------------
select is((select value ->> 'default' from public.app_config where key = 'chat.variants'), 'D', 'version D for everyone');
select ok(char_length((select value ->> 'NO_CREDITS' from public.app_config where key = 'chat.limit_messages')) > 20, 'a text for no credits');
select ok(has_function_privilege('service_role', 'public.await_credits(uuid, uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public.await_credits(uuid, uuid)', 'execute'), 'await_credits is for the server only');

-- Off: as before ------------------------------------------------------------------------------
insert into t values ('off', public.start_turn(pg_temp.a(), gen_random_uuid(), 'Ahoj'));
select is(pg_temp.v('off') ->> 'code', 'PAYWALL', 'off: no membership, the paywall');
select is((select count(*)::int from public.credit_accounts), 0, 'off: no credit account is made');

-- On, with credits --------------------------------------------------------------------------
update public.app_config set value = '"all"' where key = 'credits.access';
select private.credit_add(pg_temp.a(), 'purchase', 30, 'purchase:t1');
insert into t values ('m1', public.start_turn(pg_temp.a(), '10000000-0000-0000-0000-000000000001', 'Ahoj'));
select is(pg_temp.v('m1') ->> 'kind', 'turn', 'credits open the chat without a membership');
select is(pg_temp.v('m1') -> 'noCredits', 'false'::jsonb, 'and it is paid for');
select is(pg_temp.v('m1') -> 'trialRemaining', 'null'::jsonb, 'no trial count with credits');
select is(pg_temp.bal(pg_temp.a()), '30/10', '10 held');
insert into t values ('f1', public.finish_turn(pg_temp.a(), pg_temp.msg('m1'), 'Odpověď.', 'PROZKOUMANI'));
select is((pg_temp.v('f1') ->> 'charged')::int, 10, 'charged with the reply');
select is((pg_temp.v('f1') ->> 'available')::int, 20, 'and says what is left');
select is(pg_temp.bal(pg_temp.a()), '20/0', 'balance 20');

-- Failure and retry ---------------------------------------------------------------------------
insert into t values ('m2', public.start_turn(pg_temp.a(), '10000000-0000-0000-0000-000000000002', 'Druhá'));
select public.fail_turn(pg_temp.a(), pg_temp.msg('m2'));
select is(pg_temp.bal(pg_temp.a()), '20/0', 'a failure gives the hold back');
insert into t values ('m2b', public.start_turn(pg_temp.a(), '10000000-0000-0000-0000-000000000002', 'Druhá'));
select is(pg_temp.v('m2b') -> 'retry', 'true'::jsonb, 'the retry is a retry');
select is(pg_temp.bal(pg_temp.a()), '20/10', 'and holds again');
select is((select count(*)::int from public.usage_ledger where message_id = pg_temp.msg('m2') and kind = 'reply'), 1, 'one reply in the usage, not two');
-- The switch is turned off while the reply is being written: still charged, by its hold.
update public.app_config set value = '"off"' where key = 'credits.access';
select is((public.finish_turn(pg_temp.a(), pg_temp.msg('m2'), 'Odpověď.', 'PROZKOUMANI') ->> 'charged')::int, 10, 'the hold decides, not the switch');
update public.app_config set value = '"all"' where key = 'credits.access';

-- Free replies -------------------------------------------------------------------------------
insert into t values ('m3', public.start_turn(pg_temp.a(), gen_random_uuid(), 'Třetí'));
select is((public.finish_turn(pg_temp.a(), pg_temp.msg('m3'), 'Pomoc.', 'HRANICE', '{"crisisFlag": true}') ->> 'charged')::int, 0, 'crisis help is free');
insert into t values ('m4', public.start_turn(pg_temp.a(), gen_random_uuid(), 'Čtvrtá'));
select is((public.finish_turn(pg_temp.a(), pg_temp.msg('m4'), 'Půl', 'PROZKOUMANI', '{"interrupted": true}') ->> 'charged')::int, 0, 'half a reply is free');
select is(pg_temp.bal(pg_temp.a()), '10/0', 'both holds are back');

-- No credits ---------------------------------------------------------------------------------
select private.credit_add(pg_temp.a(), 'refund', -5, 'refund:t1');
insert into t values ('m5', public.start_turn(pg_temp.a(), '10000000-0000-0000-0000-000000000005', 'Pátá'));
select is(pg_temp.v('m5') -> 'noCredits', 'true'::jsonb, '5 credits: start_turn says so');
select is((pg_temp.v('m5') ->> 'available') || '/' || (pg_temp.v('m5') ->> 'needed'), '5/10', 'with the numbers');
select ok(pg_temp.v('m5') -> 'context' ->> 'message' = 'Pátá', 'and hands over the message for the crisis check');
select public.await_credits(pg_temp.a(), pg_temp.msg('m5'));
select is(pg_temp.st('m5'), 'awaiting_entitlement', 'then the message waits');
select private.credit_add(pg_temp.a(), 'purchase', 400, 'purchase:t2');
select is(public.start_turn(pg_temp.a(), gen_random_uuid(), null, null, 'text', pg_temp.msg('m5')) -> 'noCredits', 'false'::jsonb, 'after a purchase it is answered');
select is(pg_temp.bal(pg_temp.a()), '405/10', 'and held');

-- A tester runs out of credits too --------------------------------------------------------------
update public.app_config set value = '"testers"' where key = 'credits.access';
insert into t values ('t1', public.start_turn(pg_temp.t(), gen_random_uuid(), 'Ahoj'));
select is(pg_temp.v('t1') -> 'noCredits', 'true'::jsonb, 'unlimited test access does not replace credits');

-- Cards and the journal: the chat turn decides, after its crisis check -------------------------------
update public.app_config set value = '"all"' where key = 'credits.access';
set local role authenticated;
select pg_temp.as_user(pg_temp.t());
insert into t values ('draw', public.draw_card('00000000-0000-4000-8000-00000000ca4d'));
select is(public.card_reading((pg_temp.v('draw') ->> 'id')::uuid) ->> 'kind', 'ok', 'a card reading opens');
insert into t values ('entry', public.journal_save('60000000-0000-0000-0000-000000000001', 'Dnes bylo ticho.'));
select is(public.journal_share((pg_temp.v('entry') -> 'entry' ->> 'id')::uuid) ->> 'kind', 'ok', 'a journal entry can be shared');
reset role;

-- Rights and the balance --------------------------------------------------------------------
select ok(not has_function_privilege('authenticated', 'public.start_turn(uuid, uuid, text, uuid, public.input_method, uuid, public.conversation_origin)', 'execute')
  and not has_function_privilege('authenticated', 'public.finish_turn(uuid, uuid, text, public.response_mode, jsonb, jsonb, boolean)', 'execute')
  and not has_function_privilege('authenticated', 'public.fail_turn(uuid, uuid)', 'execute'), 'the turn functions stay closed to the app');
select is((select count(*)::int from ops.credit_mismatches()), 0, 'every balance matches its ledger');

select * from finish();
rollback;
