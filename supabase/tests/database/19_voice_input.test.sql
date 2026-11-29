begin;
select plan(18);

-- t1 tester (unlimited test access), u1 ordinary user. Both with AI consent via sign-up metadata.
insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000e1', 'tester@test.local',
   '{"profile":{"displayName":"Eva","vocative":"Evo","dateOfBirth":"1992-03-03","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000e2', 'user@test.local',
   '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1990-01-01","gender":"female"},"consent":{"accepted":true}}', '{}');
select ops.set_tester('tester@test.local', true);

create function pg_temp.as_user(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub":"%s","role":"authenticated"}', p_user), true);
$$;
grant execute on function pg_temp.as_user(text) to authenticated;

-- Settings exist with the planned defaults.
select is((select value #>> '{}' from public.app_config where key = 'stt.access'), 'testers', 'dictation starts for testers only');
select is(private.config_int('limits.stt_max_seconds', 0), 600, 'a voice message can be 10 minutes');

-- stt_available, as the app sees it.
set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
select ok(public.stt_available(), 'a tester can dictate');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e2');
select ok(not public.stt_available(), 'an ordinary user cannot (yet)');
reset role;

update public.app_config set value = '"all"' where key = 'stt.access';
set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e2');
select ok(public.stt_available(), 'access "all": everyone can dictate');
reset role;
update public.app_config set value = '"off"' where key = 'stt.access';
set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
select ok(not public.stt_available(), 'access "off": nobody, testers included');
reset role;
update public.app_config set value = '"testers"' where key = 'stt.access';

-- stt_begin, for the function.
set local role service_role;
select is(public.stt_begin('00000000-0000-0000-0000-0000000000e1', 30) ->> 'ok', 'true', 'a tester may transcribe 30 s');
select is(public.stt_begin('00000000-0000-0000-0000-0000000000e1', 30) -> 'languages', '["cs"]'::jsonb, '... in Czech');
select is(public.stt_begin('00000000-0000-0000-0000-0000000000e2', 30) ->> 'code', 'NOT_AVAILABLE', 'an ordinary user is refused');
select is(public.stt_begin('00000000-0000-0000-0000-0000000000e1', 700) ->> 'code', 'TOO_LONG', 'more than 10 minutes is refused');
select throws_ok($$ select public.stt_begin('00000000-0000-0000-0000-0000000000e1', -1) $$, '22023', null, 'negative seconds are invalid');

-- Daily allowance: an ordinary user with access "all", 3,600 s a day.
reset role;
update public.app_config set value = '"all"' where key = 'stt.access';
insert into public.usage_ledger (user_id, kind, quantity, created_at)
values ('00000000-0000-0000-0000-0000000000e2', 'stt', 3590, now() - interval '5 minutes');
set local role service_role;
select is(public.stt_begin('00000000-0000-0000-0000-0000000000e2', 30) ->> 'code', 'DAILY_LIMIT', 'past the daily seconds');
select is(public.stt_begin('00000000-0000-0000-0000-0000000000e2', 10) ->> 'ok', 'true', '... but what is left can still be used');
select public.stt_log('00000000-0000-0000-0000-0000000000e1', 42);
reset role;
select is((select quantity from public.usage_ledger where user_id = '00000000-0000-0000-0000-0000000000e1' and kind = 'stt'), 42,
  'stt_log keeps the seconds');

-- The bucket: private; users may only upload into their own folder.
select is((select public from storage.buckets where id = 'stt-temp'), false, 'stt-temp is private');
select ok(exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects'
                  and policyname = 'stt_upload_own_folder' and cmd = 'INSERT'),
  'only an insert policy exists for users');

set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
select lives_ok($$ insert into storage.objects (bucket_id, name) values
  ('stt-temp', '00000000-0000-0000-0000-0000000000e1/' || gen_random_uuid()::text || '.m4a') $$,
  'a user can upload into their own folder');
select throws_ok($$ insert into storage.objects (bucket_id, name) values
  ('stt-temp', '00000000-0000-0000-0000-0000000000e2/' || gen_random_uuid()::text || '.m4a') $$,
  '42501', null, '... and not into anyone else''s');
reset role;

select * from finish();
rollback;
