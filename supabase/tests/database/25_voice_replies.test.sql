begin;
select plan(52);

-- t tester (test access), m paying member, u ordinary user without membership.
insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000a1', 'tester@test.local',
   '{"profile":{"displayName":"Eva","vocative":"Evo","dateOfBirth":"1992-03-03","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000a2', 'member@test.local',
   '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1990-01-01","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000a3', 'user@test.local',
   '{"profile":{"displayName":"Petra","vocative":"Petro","dateOfBirth":"1991-01-01","gender":"female"},"consent":{"accepted":true}}', '{}');
select ops.set_tester('tester@test.local', true);
select ops.grant_test_access('tester@test.local');
insert into public.entitlements (user_id, active, plan) values ('00000000-0000-0000-0000-0000000000a2', true, 'founding');

create function pg_temp.as_user(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub":"%s","role":"authenticated"}', p_user), true);
$$;
grant execute on function pg_temp.as_user(text) to authenticated;

-- Conversations and answers. c1 tester, c2 member, c3 member (cleared).
insert into public.conversations (id, user_id, origin) values
  ('00000000-0000-4000-8000-0000000000c1', '00000000-0000-0000-0000-0000000000a1', 'chat'),
  ('00000000-0000-4000-8000-0000000000c2', '00000000-0000-0000-0000-0000000000a2', 'chat');
insert into public.conversations (id, user_id, origin, cleared_at) values
  ('00000000-0000-4000-8000-0000000000c3', '00000000-0000-0000-0000-0000000000a2', 'chat', now());
insert into public.messages (id, conversation_id, user_id, role, client_msg_id, content_enc, status) values
  -- tester: a finished answer, a question of her own, an unfinished answer
  ('00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000c1', '00000000-0000-0000-0000-0000000000a1',
   'assistant', null, private.encrypt('00000000-0000-0000-0000-0000000000a1', 'Vnímám, že stojíš mezi dvěma potřebami. Co potřebuješ?'), 'complete'),
  ('00000000-0000-4000-8000-0000000000b2', '00000000-0000-4000-8000-0000000000c1', '00000000-0000-0000-0000-0000000000a1',
   'user', gen_random_uuid(), private.encrypt('00000000-0000-0000-0000-0000000000a1', 'Jak najdu klid?'), 'complete'),
  ('00000000-0000-4000-8000-0000000000b3', '00000000-0000-4000-8000-0000000000c1', '00000000-0000-0000-0000-0000000000a1',
   'assistant', null, private.encrypt('00000000-0000-0000-0000-0000000000a1', 'Píšu…'), 'pending'),
  -- member: a short answer, a long one, one in the cleared conversation
  ('00000000-0000-4000-8000-0000000000b4', '00000000-0000-4000-8000-0000000000c2', '00000000-0000-0000-0000-0000000000a2',
   'assistant', null, private.encrypt('00000000-0000-0000-0000-0000000000a2', repeat('a', 3000)), 'complete'),
  ('00000000-0000-4000-8000-0000000000b5', '00000000-0000-4000-8000-0000000000c2', '00000000-0000-0000-0000-0000000000a2',
   'assistant', null, private.encrypt('00000000-0000-0000-0000-0000000000a2', repeat('b', 6001)), 'complete'),
  ('00000000-0000-4000-8000-0000000000b6', '00000000-0000-4000-8000-0000000000c3', '00000000-0000-0000-0000-0000000000a2',
   'assistant', null, private.encrypt('00000000-0000-0000-0000-0000000000a2', 'Smazáno.'), 'complete'),
  ('00000000-0000-4000-8000-0000000000b7', '00000000-0000-4000-8000-0000000000c2', '00000000-0000-0000-0000-0000000000a2',
   'assistant', null, private.encrypt('00000000-0000-0000-0000-0000000000a2', repeat('c', 3000)), 'complete'),
  ('00000000-0000-4000-8000-0000000000b8', '00000000-0000-4000-8000-0000000000c2', '00000000-0000-0000-0000-0000000000a2',
   'assistant', null, private.encrypt('00000000-0000-0000-0000-0000000000a2', repeat('d', 3000)), 'complete'),
  ('00000000-0000-4000-8000-0000000000b9', '00000000-0000-4000-8000-0000000000c1', '00000000-0000-0000-0000-0000000000a1',
   'assistant', null, private.encrypt('00000000-0000-0000-0000-0000000000a1', 'Další odpověď.'), 'complete');

create temp table r (k text primary key, v jsonb) on commit drop;
grant all on r to service_role, authenticated;

-- Settings -------------------------------------------------------------------------------
select is((select value #>> '{}' from public.app_config where key = 'tts.access'), 'testers', 'voice replies start for testers only');
select is((select value #>> '{}' from public.app_config where key = 'tts.mode'), 'parts', 'parts mode by default');
select is(private.config_int('limits.tts_max_chars', 0), 6000, 'answers up to 6,000 characters');

-- tts_available, as the app sees it ----------------------------------------------------------
set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select ok(public.tts_available(), 'a tester can listen');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a2');
select ok(not public.tts_available(), 'a member cannot yet (testers first)');
reset role;
update public.app_config set value = '"all"' where key = 'tts.access';
set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a2');
select ok(public.tts_available(), 'access "all": a paying member can listen');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a3');
select ok(not public.tts_available(), '... but not someone without a membership');
reset role;
update public.app_config set value = '"off"' where key = 'tts.access';
set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select ok(not public.tts_available(), 'access "off": nobody, testers included');
reset role;
update public.app_config set value = '"testers"' where key = 'tts.access';

-- tts_begin: which answers --------------------------------------------------------------------
set local role service_role;
insert into r values ('t1', public.tts_begin('00000000-0000-0000-0000-0000000000a1', '00000000-0000-4000-8000-0000000000b1'));
select is((select v ->> 'isNew' from r where k = 't1'), 'true', 'own finished answer: a new job');
select is((select v ->> 'text' from r where k = 't1'), 'Vnímám, že stojíš mezi dvěma potřebami. Co potřebuješ?', '... with the decrypted text for the function');
select is((select v ->> 'model' from r where k = 't1'), 'eleven_multilingual_v2', '... and the model from the settings');
select is(public.tts_begin('00000000-0000-0000-0000-0000000000a1', '00000000-0000-4000-8000-0000000000b2') ->> 'code', 'NOT_FOUND', 'a user message is never voiced');
select is(public.tts_begin('00000000-0000-0000-0000-0000000000a1', '00000000-0000-4000-8000-0000000000b3') ->> 'code', 'NOT_FOUND', 'an unfinished answer is not voiced');
select is(public.tts_begin('00000000-0000-0000-0000-0000000000a1', '00000000-0000-4000-8000-0000000000b4') ->> 'code', 'NOT_FOUND', 'someone else''s answer is not found');
select is(public.tts_begin('00000000-0000-0000-0000-0000000000a2', '00000000-0000-4000-8000-0000000000b4') ->> 'code', 'NOT_AVAILABLE', 'a member before access "all"');
select throws_ok($$ select public.tts_begin(null, '00000000-0000-4000-8000-0000000000b1') $$, '22023', null, 'no user is invalid');
reset role;
select is((select quantity from public.usage_ledger where user_id = '00000000-0000-0000-0000-0000000000a1' and kind = 'tts'),
  char_length('Vnímám, že stojíš mezi dvěma potřebami. Co potřebuješ?'), 'the characters are counted once, at the start');

-- The same answer again while it is being made: the same job, nothing counted ---------------------
set local role service_role;
select public.tts_set_parts(((select v ->> 'job' from r where k = 't1'))::uuid, 2);
insert into r values ('t1b', public.tts_begin('00000000-0000-0000-0000-0000000000a1', '00000000-0000-4000-8000-0000000000b1'));
select is((select v ->> 'job' from r where k = 't1b'), (select v ->> 'job' from r where k = 't1'), 'a second tap joins the running job');
select is((select v ->> 'isNew' from r where k = 't1b'), 'false', '... as not new');
select is((select v ->> 'parts' from r where k = 't1b'), '2', '... and knows the number of parts');
select ok((select v -> 'text' from r where k = 't1b') is null, '... without the text');
reset role;
select is((select count(*)::int from public.usage_ledger where user_id = '00000000-0000-0000-0000-0000000000a1' and kind = 'tts'), 1,
  '... and nothing more is counted');

-- Progress: tts_state is the caller's own job only --------------------------------------------------
set local role service_role;
select public.tts_part_done(((select v ->> 'job' from r where k = 't1'))::uuid, 0);
select is(public.tts_state('00000000-0000-0000-0000-0000000000a1', ((select v ->> 'job' from r where k = 't1'))::uuid) ->> 'partsReady', '1', 'part 0 is ready');
select is(public.tts_state('00000000-0000-0000-0000-0000000000a2', ((select v ->> 'job' from r where k = 't1'))::uuid), null, 'nobody else sees the job');
select public.tts_part_done(((select v ->> 'job' from r where k = 't1'))::uuid, 5);
select is(public.tts_state('00000000-0000-0000-0000-0000000000a1', ((select v ->> 'job' from r where k = 't1'))::uuid) ->> 'partsReady', '1', 'a part number past the total is ignored');

-- Finished: the saved file is replayed without counting ----------------------------------------------
select public.tts_part_done(((select v ->> 'job' from r where k = 't1'))::uuid, 1);
select public.tts_finish(((select v ->> 'job' from r where k = 't1'))::uuid, true, '00000000-0000-0000-0000-0000000000a1/b1.mp3', 120000, true);
select is(public.tts_begin('00000000-0000-0000-0000-0000000000a1', '00000000-0000-4000-8000-0000000000b1') ->> 'saved',
  '00000000-0000-0000-0000-0000000000a1/b1.mp3', 'a replay gets the saved file');
reset role;
select is((select count(*)::int from public.usage_ledger where user_id = '00000000-0000-0000-0000-0000000000a1' and kind = 'tts'), 1,
  '... and costs nothing');

-- A new voice makes new audio --------------------------------------------------------------------------
update public.app_config set value = '"another-voice"' where key = 'tts.voice_id';
set local role service_role;
select is(public.tts_begin('00000000-0000-0000-0000-0000000000a1', '00000000-0000-4000-8000-0000000000b1') ->> 'isNew', 'true', 'after a voice change the answer is made again');
reset role;
update public.app_config set value = '"0v8zEuojABvcIjPuLSbn"' where key = 'tts.voice_id';

-- Members: limits ---------------------------------------------------------------------------------------
update public.app_config set value = '"all"' where key = 'tts.access';
set local role service_role;
select is(public.tts_begin('00000000-0000-0000-0000-0000000000a2', '00000000-0000-4000-8000-0000000000b5') ->> 'code', 'TOO_LONG', 'over 6,000 characters');
select is(public.tts_begin('00000000-0000-0000-0000-0000000000a2', '00000000-0000-4000-8000-0000000000b6') ->> 'code', 'NOT_FOUND', 'a cleared conversation');
select is(public.tts_begin('00000000-0000-0000-0000-0000000000a3', '00000000-0000-4000-8000-0000000000b4') ->> 'code', 'NOT_AVAILABLE', 'no membership');
insert into r values ('m1', public.tts_begin('00000000-0000-0000-0000-0000000000a2', '00000000-0000-4000-8000-0000000000b4'));
select is((select v ->> 'isNew' from r where k = 'm1'), 'true', 'a member: 3,000 characters');
insert into r values ('m2', public.tts_begin('00000000-0000-0000-0000-0000000000a2', '00000000-0000-4000-8000-0000000000b7'));
select is((select v ->> 'isNew' from r where k = 'm2'), 'true', '... and another 3,000');
select is(public.tts_begin('00000000-0000-0000-0000-0000000000a2', '00000000-0000-4000-8000-0000000000b8') ->> 'code', 'DAILY_LIMIT',
  'a third would pass the 8,000 a day');

-- A failure gives the characters back -------------------------------------------------------------------
select public.tts_finish(((select v ->> 'job' from r where k = 'm2'))::uuid, false, null, null, false);
select is(public.tts_state('00000000-0000-0000-0000-0000000000a2', ((select v ->> 'job' from r where k = 'm2'))::uuid) ->> 'status', 'failed', 'a failed job');
select is(public.tts_begin('00000000-0000-0000-0000-0000000000a2', '00000000-0000-4000-8000-0000000000b8') ->> 'isNew', 'true',
  '... gave its characters back, so the third answer fits now');
reset role;

-- Per minute: 6 new answers ------------------------------------------------------------------------------
insert into public.usage_ledger (user_id, kind, quantity)
select '00000000-0000-0000-0000-0000000000a1', 'tts', 1 from generate_series(1, 6);
set local role service_role;
select is(public.tts_begin('00000000-0000-0000-0000-0000000000a1', '00000000-0000-4000-8000-0000000000b9') ->> 'code', 'RATE_LIMITED',
  'more than 6 new answers a minute');
select is(public.tts_begin('00000000-0000-0000-0000-0000000000a1', '00000000-0000-4000-8000-0000000000b1') ->> 'saved',
  '00000000-0000-0000-0000-0000000000a1/b1.mp3', '... while replays still play');
reset role;
update public.app_config set value = '"testers"' where key = 'tts.access';

-- The sweep: a stuck job fails and refunds; part files go to the trash; old audio is deleted ----------------
update public.tts_audio set updated_at = now() - interval '5 minutes'
where id = ((select v ->> 'job' from r where k = 'm1'))::uuid;
select ops.tts_sweep();
select is((select status from public.tts_audio where id = ((select v ->> 'job' from r where k = 'm1'))::uuid), 'failed',
  'a job with no progress for 3 minutes is failed');
select is((select ledger_id from public.tts_audio where id = ((select v ->> 'job' from r where k = 'm1'))::uuid), null,
  '... and its characters given back');

update public.tts_audio set updated_at = now() - interval '11 minutes'
where id = ((select v ->> 'job' from r where k = 't1'))::uuid;
select ops.tts_sweep();
select is((select count(*)::int from ops.tts_storage_trash
           where path like '00000000-0000-0000-0000-0000000000a1/parts/' || (select v ->> 'job' from r where k = 't1') || '/%'), 2,
  'both part files of a finished job go to the trash after 10 minutes');
select ok((select parts_cleaned from public.tts_audio where id = ((select v ->> 'job' from r where k = 't1'))::uuid), '... once');

update public.tts_audio set created_at = now() - interval '91 days'
where id = ((select v ->> 'job' from r where k = 't1'))::uuid;
select ops.tts_sweep();
select ok(not exists (select 1 from public.tts_audio where id = ((select v ->> 'job' from r where k = 't1'))::uuid), 'audio older than 90 days is deleted');
select ok(exists (select 1 from ops.tts_storage_trash where path = '00000000-0000-0000-0000-0000000000a1/b1.mp3'), '... and its file queued for removal');

-- Deleting the conversation deletes the audio and queues its files -------------------------------------------
delete from public.conversations where id = '00000000-0000-4000-8000-0000000000c2';
select ok(not exists (select 1 from public.tts_audio where user_id = '00000000-0000-0000-0000-0000000000a2'), 'a deleted conversation takes its audio rows along');

-- Cleanup bookkeeping -------------------------------------------------------------------------------------------
set local role service_role;
select public.tts_history_failed('abc123XYZ');
insert into r values ('take', public.tts_cleanup_take(500));
select ok((select v -> 'history' from r where k = 'take') ? 'abc123XYZ', 'a history id that failed to delete is retried by the cleanup');
select public.tts_cleanup_done(array(select jsonb_array_elements_text(v -> 'paths') from r where k = 'take'), array['abc123XYZ']);
reset role;
select is((select count(*)::int from ops.tts_storage_trash), 0, 'removed files leave the trash');
select throws_ok($$ select public.tts_history_failed('not an id; drop') $$, '23514', null, 'only id-shaped history ids are kept');

-- Users cannot touch any of it ------------------------------------------------------------------------------------
set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select throws_ok($$ select * from public.tts_audio $$, '42501', null, 'users cannot read the audio table');
select throws_ok($$ select public.tts_begin('00000000-0000-0000-0000-0000000000a1', '00000000-0000-4000-8000-0000000000b1') $$, '42501', null,
  'users cannot call tts_begin');
reset role;
select is((select public from storage.buckets where id = 'tts-audio'), false, 'the tts-audio bucket is private');
select ok(not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects'
                      and coalesce(qual, '') || coalesce(with_check, '') like '%tts-audio%'),
  '... with no policies for users at all');

select * from finish();
rollback;
