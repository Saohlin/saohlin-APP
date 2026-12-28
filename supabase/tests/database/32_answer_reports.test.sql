begin;
select plan(39);

-- a reports; b is the stranger; ad is the admin.
insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data)
select ('00000000-0000-0000-0000-0000000000' || n)::uuid, n || '@test.local',
  '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1990-01-01","gender":"female"},"consent":{"accepted":true}}',
  case when n = 'ad' then '{"saohlin_admin": true}' else '{}' end::jsonb
from unnest(array['c1','c2','ad']) n;
create function pg_temp.a() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000c1'::uuid $$;
create function pg_temp.b() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000c2'::uuid $$;
create function pg_temp.ad() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000ad'::uuid $$;
create function pg_temp.be(p uuid) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub":"%s","role":"authenticated"}', p), true) $$;
create function pg_temp.msg(n int) returns uuid language sql immutable as $$ select ('44444444-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;

select private.user_dek(pg_temp.a());
insert into public.conversations (id, user_id) values (pg_temp.msg(900), pg_temp.a());
insert into public.messages (id, conversation_id, user_id, role, status, content_enc, client_msg_id)
values (pg_temp.msg(1), pg_temp.msg(900), pg_temp.a(), 'user', 'complete', private.encrypt(pg_temp.a(), 'TAJNAOTAZKA'), gen_random_uuid());
insert into public.messages (id, conversation_id, user_id, role, status, content_enc, reply_to)
select pg_temp.msg(i), pg_temp.msg(900), pg_temp.a(), 'assistant', 'complete', private.encrypt(pg_temp.a(), 'Odpověď ' || i),
       case when i = 2 then pg_temp.msg(1) end
from generate_series(2, 30) i;

-- Reporting -------------------------------------------------------------------------------------
select pg_temp.be(pg_temp.a());
select is(public.report_answer(pg_temp.msg(2), 'harmful', E'  Tohle mi ublížilo.\n', '1.0.0', 'ios'), '{"kind": "ok"}'::jsonb, 'an answer is reported, without a membership');
select is(public.report_answer(pg_temp.msg(2), 'wrong', 'znovu'), '{"kind": "ok"}'::jsonb, 'the same answer again: the same answer');
select is((select count(*)::int from public.answer_reports), 1, 'but nothing is stored twice');
select is((select reason from public.answer_reports), 'harmful', 'the first report stays');
select is(public.report_answer(pg_temp.msg(3), 'other', '   ', null, 'windows'), '{"kind": "ok"}'::jsonb, 'without a note, from an unknown platform');
select ok((select note_enc is null and platform is null from public.answer_reports where message_id = pg_temp.msg(3)), 'an empty note is no note');
select ok((select position('Tohle'::bytea in note_enc) = 0 and position('Odpov'::bytea in answer_enc) = 0
  from public.answer_reports where message_id = pg_temp.msg(2)), 'nothing is stored as readable text');
select throws_ok($$ select public.report_answer(pg_temp.msg(1), 'wrong') $$, 'P0002', null, 'her own message cannot be reported');
select throws_ok($$ select public.report_answer(gen_random_uuid(), 'wrong') $$, 'P0002', null, 'an unknown message cannot');
select throws_ok($$ select public.report_answer(pg_temp.msg(4), 'spam') $$, '22023', null, 'an unknown reason is refused');
select throws_ok($$ select public.report_answer(pg_temp.msg(4), null) $$, '22023', null, 'no reason is refused');
select throws_ok($$ select public.report_answer(pg_temp.msg(4), 'wrong', repeat('a', 1001)) $$, '22023', null, 'a note has at most 1,000 characters');
select lives_ok($$ select public.report_answer(pg_temp.msg(4), 'wrong', repeat('ž', 1000)) $$, '1,000 characters are accepted');
select pg_temp.be(pg_temp.b());
select throws_ok($$ select public.report_answer(pg_temp.msg(5), 'wrong') $$, 'P0002', null, 'nor can somebody else''s answer');
select set_config('request.jwt.claims', '', true);
select throws_ok($$ select public.report_answer(pg_temp.msg(5), 'wrong') $$, '42501', null, 'signed out: refused');

-- The daily limit ----------------------------------------------------------------------------------
select pg_temp.be(pg_temp.a());
select count(public.report_answer(pg_temp.msg(i), 'wrong')) from generate_series(5, 21) i;
select is((select count(*)::int from public.answer_reports), 20, '20 a day');
select is(public.report_answer(pg_temp.msg(22), 'wrong') ->> 'code', 'RATE_LIMITED', 'the 21st waits');
select ok((public.report_answer(pg_temp.msg(22), 'wrong') ->> 'retryAfterSeconds')::int between 1 and 86400, 'and says how long');
select is(public.report_answer(pg_temp.msg(2), 'wrong') ->> 'kind', 'ok', 'a repeated send is not a new report');
update public.answer_reports set created_at = now() - interval '25 hours' where message_id = pg_temp.msg(5);
select is(public.report_answer(pg_temp.msg(22), 'wrong') ->> 'kind', 'ok', 'a day later it goes on');

-- The admin ------------------------------------------------------------------------------------------
create temp table t (v jsonb) on commit drop;
insert into t select public.admin_reports_list(pg_temp.ad(), 'harmful', 'new');
select is((select (v ->> 'total')::int from t), 1, 'filtered by reason and status');
select is((select v -> 'items' -> 0 ->> 'answer' from t), 'Odpověď 2', 'the answer can be read');
select is((select v -> 'items' -> 0 ->> 'note' from t), 'Tohle mi ublížilo.', 'and the note, trimmed');
select is(public.admin_reports_new(pg_temp.ad()), '{"total": 21}'::jsonb, 'the number for the menu');
truncate t;
insert into t select public.admin_report_get(pg_temp.ad(), (select id from public.answer_reports where message_id = pg_temp.msg(2)));
select ok((select v::text !~ 'c1@test|TAJNAOTAZKA|0000000000c1|Jana' from t), 'neither who sent it nor what she wrote');
select is((select v -> 'review' ->> 'status' from t), 'new', 'it starts as new');
select is((select v ->> 'appVersion' from t), '1.0.0', 'with the app version');
select is(public.admin_report_review(pg_temp.ad(), (select id from public.answer_reports where message_id = pg_temp.msg(2)), 'fixed', ' Hotovo ') ->> 'comment', 'Hotovo', 'the review is saved');
select is((public.admin_reports_new(pg_temp.ad()) ->> 'total')::int, 20, 'and is no longer new');
select throws_ok($$ select public.admin_report_review(pg_temp.ad(), gen_random_uuid(), 'fixed') $$, 'P0002', null, 'an unknown report');
select throws_ok($$ select public.admin_reports_list(pg_temp.ad(), 'spam') $$, '22023', null, 'an unknown filter');
select throws_ok($$ select public.admin_reports_list(pg_temp.a()) $$, '42501', null, 'not for an ordinary user');
select ok((select count(*) from ops.admin_log where action like 'reports.%') >= 3
  and not exists (select 1 from ops.admin_log where detail::text like '%ublížilo%'), 'reading is logged, without the text');

-- Deleting and exporting --------------------------------------------------------------------------------
select is(jsonb_array_length(public.export_my_data() -> 'reportedAnswers'), 21, 'her data export holds her reports');
delete from public.conversations where id = pg_temp.msg(900);
select is((public.admin_reports_list(pg_temp.ad(), 'harmful') -> 'items' -> 0 ->> 'answer'), 'Odpověď 2', 'the report outlives the conversation');
delete from auth.users where id = pg_temp.a();
select is((select count(*)::int from public.answer_reports), 0, 'and goes with the account');

-- Rights ---------------------------------------------------------------------------------------------------
select ok(not has_table_privilege('authenticated', 'public.answer_reports', 'select')
  and not has_table_privilege('service_role', 'public.answer_reports', 'select'), 'nobody reads the table directly');
select ok(not exists (select 1 from unnest(array['public.admin_reports_list(uuid,text,text,integer,integer)', 'public.admin_reports_new(uuid)',
    'public.admin_report_get(uuid,uuid)', 'public.admin_report_review(uuid,uuid,text,text)']) f
  where has_function_privilege('authenticated', f, 'execute')), 'the admin functions are not for users');
select ok(has_function_privilege('authenticated', 'public.report_answer(uuid,text,text,text,text)', 'execute')
  and not has_function_privilege('anon', 'public.report_answer(uuid,text,text,text,text)', 'execute'), 'reporting is for signed-in users');

select * from finish();
rollback;
