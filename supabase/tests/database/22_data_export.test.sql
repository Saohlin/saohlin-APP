begin;
select plan(13);

insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000d1', 'export@test.local',
   '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1990-01-01","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000d2', 'other@test.local',
   '{"profile":{"displayName":"Eva","vocative":"Evo","dateOfBirth":"1991-02-02","gender":"female"},"consent":{"accepted":true}}', '{}');

create function pg_temp.as_user(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub":"%s","role":"authenticated"}', p_user), true);
$$;
grant execute on function pg_temp.as_user(text) to authenticated;

-- Some of Jana's data, encrypted with her key, and one line of Eva's.
insert into public.journal_entries (user_id, client_entry_id, entry_date, title_enc, excerpt_enc, body_enc, body_chars)
values ('00000000-0000-0000-0000-0000000000d1', gen_random_uuid(), '2026-11-20',
        private.encrypt('00000000-0000-0000-0000-0000000000d1', 'Ráno u řeky'),
        private.encrypt('00000000-0000-0000-0000-0000000000d1', 'Dnes jsem'),
        private.encrypt('00000000-0000-0000-0000-0000000000d1', 'Dnes jsem cítila klid.'), 21),
       ('00000000-0000-0000-0000-0000000000d2', gen_random_uuid(), '2026-11-20',
        private.encrypt('00000000-0000-0000-0000-0000000000d2', 'Evin den'),
        private.encrypt('00000000-0000-0000-0000-0000000000d2', 'Tajné'),
        private.encrypt('00000000-0000-0000-0000-0000000000d2', 'Tajné Evino.'), 12);
insert into public.conversations (id, user_id, origin, started_at)
values ('00000000-0000-4000-8000-0000000000c1', '00000000-0000-0000-0000-0000000000d1', 'chat', now() - interval '1 day');
insert into public.messages (conversation_id, user_id, role, client_msg_id, content_enc, status, input_method, created_at)
values ('00000000-0000-4000-8000-0000000000c1', '00000000-0000-0000-0000-0000000000d1', 'user', gen_random_uuid(),
        private.encrypt('00000000-0000-0000-0000-0000000000d1', 'Jak najdu klid?'), 'complete', 'voice', now() - interval '1 day');

create temp table x (v jsonb) on commit drop;
grant all on x to authenticated;

set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000d1');
insert into x select public.export_my_data();
select is((select v #>> '{account,email}' from x), 'export@test.local', 'the export is of the signed-in account');
select is((select v #>> '{profile,displayName}' from x), 'Jana', 'profile is included');
select is((select v #>> '{profile,dateOfBirth}' from x), '1990-01-01', 'encrypted fields come out readable');
select is((select v #>> '{journal,0,text}' from x), 'Dnes jsem cítila klid.', 'the journal, decrypted');
select is((select jsonb_array_length(v -> 'journal') from x), 1, 'only her own journal');
select ok((select position('Tajné Evino' in v::text) = 0 from x), 'nothing of another user');
select is((select v #>> '{conversations,0,messages,0,text}' from x), 'Jak najdu klid?', 'conversations with messages');
select is((select v #>> '{conversations,0,messages,0,by}' from x), 'voice', 'a voice message is marked');
select ok((select v ? 'consents' and v ? 'whatClaudiaAiRemembers' and v ? 'cardDraws' and v ? 'feedback' from x),
  'consents, memory, cards and feedback sections are there');
select ok((select position('\x' in v::text) = 0 from x), 'no encrypted bytes in the export');
select throws_ok($$ select public.export_my_data() $$, '54000', null, 'a second export within a minute is refused');
reset role;

set local role anon;
select throws_ok($$ select public.export_my_data() $$, '42501', null, 'signed out: not allowed');
reset role;
select is((select count(*)::int from public.usage_ledger where kind = 'export'), 1, 'the export is noted, without content');

select * from finish();
rollback;
