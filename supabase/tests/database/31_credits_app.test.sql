begin;
select plan(24);

-- m: a member. x: her membership has ended, credits are left. n: new, nothing yet. u: unlimited test access.
insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data)
select ('00000000-0000-0000-0000-0000000000' || n)::uuid, n || '@test.local',
  '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1990-01-01","gender":"female"},"consent":{"accepted":true}}', '{}'
from unnest(array['b1','b2','b3','b4']) n;
insert into auth.users (id, email, raw_app_meta_data) values ('00000000-0000-0000-0000-0000000000ad', 'admin@test.local', '{"saohlin_admin": true}');
create function pg_temp.m() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000b1'::uuid $$;
create function pg_temp.x() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000b2'::uuid $$;
create function pg_temp.n() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000b3'::uuid $$;
create function pg_temp.u() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000b4'::uuid $$;
create function pg_temp.be(p uuid) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub":"%s","role":"authenticated"}', p), true) $$;
insert into public.entitlements (user_id, active, plan, period_ends_at) values (pg_temp.m(), true, 'founding', now() + interval '20 days');
insert into public.entitlements (user_id, active, plan, period_ends_at) values (pg_temp.x(), true, 'founding', now() + interval '1 day');
select ops.grant_test_access('b4@test.local');
create temp table t (k text primary key, v jsonb) on commit drop;
grant all on t to authenticated;

select private.credit_add(pg_temp.x(), 'purchase', 400, 'purchase:x');
select private.credit_hold(pg_temp.x(), 'reply', 'reply:x1', 10);

insert into public.cards (id, position, name, status, art_path) values
  ('11111111-0000-4000-8000-000000000001', 901, 'První', 'published', '11111111-0000-4000-8000-000000000001/11111111-1111-1111-1111-111111111111.webp'),
  ('11111111-0000-4000-8000-000000000002', 902, 'Druhá', 'published', '11111111-0000-4000-8000-000000000002/11111111-1111-1111-1111-111111111111.webp');

-- get_me ---------------------------------------------------------------------------------------
select pg_temp.be(pg_temp.x());
select is(public.get_me() -> 'credits', '{"on": false, "available": 390, "welcome": 100}'::jsonb, 'credits off: the app is told so');
update public.app_config set value = '"all"' where key = 'credits.access';
select is(public.get_me() -> 'credits', '{"on": true, "available": 390, "welcome": 100}'::jsonb, 'on: what is left, without what is held');
select pg_temp.be(pg_temp.n());
select is(public.get_me() -> 'credits', '{"on": true, "available": 0, "welcome": 100}'::jsonb, 'a new account has none');
select ok(public.get_me() -> 'entitlement' ->> 'active' = 'false', 'the rest of the answer is unchanged');

-- While the membership runs -----------------------------------------------------------------------
select pg_temp.be(pg_temp.x());
insert into t values ('e', public.journal_save('22222222-0000-4000-8000-000000000001', 'Dokud jsem členka.'));
select is((select v ->> 'kind' from t where k = 'e'), 'ok', 'a member writes');
insert into t values ('d', public.draw_card('11111111-0000-4000-8000-000000000001'));
select is((select v ->> 'cardName' from t where k = 'd'), 'První', 'and draws');

-- After it has ended --------------------------------------------------------------------------------
update public.entitlements set period_ends_at = now() - interval '1 hour', active = false where user_id = pg_temp.x();
select ok(not private.has_membership(pg_temp.x()), 'the membership has ended; credits are not a membership');
select is(public.journal_save(gen_random_uuid(), 'Nový zápis') ->> 'code', 'PAYWALL', 'no new entry');
select is(public.journal_save('22222222-0000-4000-8000-000000000001', 'Dokud jsem členka.') ->> 'kind', 'ok', 'a retry of a save that went through still answers');
select is(public.journal_get((select (v -> 'entry' ->> 'id')::uuid from t where k = 'e')) ->> 'body', 'Dokud jsem členka.', 'old entries can be read');
select is(public.journal_save(null, 'Opravený text', null, null, (select (v -> 'entry' ->> 'id')::uuid from t where k = 'e'), 1) ->> 'kind', 'ok', 'and corrected');
select is(public.journal_delete((select (v -> 'entry' ->> 'id')::uuid from t where k = 'e')) ->> 'kind', 'ok', 'and deleted');
select is((public.journal_home() ->> 'total')::int, 0, 'the journal screen opens');
select lives_ok($$ select public.export_my_data() $$, 'and the export of all data');
select is(public.draw_card('11111111-0000-4000-8000-000000000002') ->> 'cardName', 'První', 'the card already drawn today stays');
delete from public.card_draws where user_id = pg_temp.x();
select throws_ok($$ select public.draw_card('11111111-0000-4000-8000-000000000002') $$, 'P0001', 'MEMBERSHIP_REQUIRED', 'a new card needs the membership');
select is(public.card_today(), null, 'nothing was drawn');

-- A chat answer saved to the journal is a new entry
select private.user_dek(pg_temp.x());
insert into public.conversations (id, user_id) values ('33333333-0000-4000-8000-000000000001', pg_temp.x());
insert into public.messages (id, conversation_id, user_id, role, status, content_enc, client_msg_id)
values ('33333333-0000-4000-8000-000000000002', '33333333-0000-4000-8000-000000000001', pg_temp.x(), 'user', 'complete', private.encrypt(pg_temp.x(), 'Ahoj'), gen_random_uuid());
select is(public.journal_save_message('33333333-0000-4000-8000-000000000002', gen_random_uuid()) ->> 'code', 'PAYWALL', 'a message cannot be saved to the journal either');

-- Others ----------------------------------------------------------------------------------------------
select pg_temp.be(pg_temp.n());
select is(public.journal_save(gen_random_uuid(), 'Bez členství') ->> 'code', 'PAYWALL', 'a new account without a membership cannot write');
select pg_temp.be(pg_temp.u());
select is(public.journal_save(gen_random_uuid(), 'Test') ->> 'kind', 'ok', 'test access counts as a membership');
update public.app_config set value = '"off"' where key = 'credits.access';
select pg_temp.be(pg_temp.n());
select is(public.journal_save(gen_random_uuid(), 'Bez členství') ->> 'code', 'PAYWALL', 'the same with credits off');
update public.app_config set value = '3' where key = 'trial.total_replies';
select is(public.journal_save(gen_random_uuid(), 'Na zkoušku') ->> 'kind', 'ok', 'free replies, if ever switched on, open the journal as before');
select ok(not has_function_privilege('authenticated', 'private.has_membership(uuid)', 'execute'), 'users cannot ask about others');
select throws_ok($$ select set_config('request.jwt.claims', '', true), public.draw_card('11111111-0000-4000-8000-000000000002') $$, '42501', null, 'signed out: nothing');

select * from finish();
rollback;
