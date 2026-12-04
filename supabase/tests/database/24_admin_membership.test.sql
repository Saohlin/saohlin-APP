begin;
select plan(16);

insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000ad', 'admin@test.local', '{}', '{"saohlin_admin": true}'),
  ('00000000-0000-0000-0000-0000000000b1', 'ios@test.local',
   '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1990-01-01","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000b2', 'android@test.local',
   '{"profile":{"displayName":"Eva","vocative":"Evo","dateOfBirth":"1991-02-02","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000b3', 'cancelled@test.local',
   '{"profile":{"displayName":"Ola","vocative":"Olo","dateOfBirth":"1992-03-03","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000b4', 'tester@test.local',
   '{"profile":{"displayName":"Claudia","vocative":"Claudie","dateOfBirth":"1985-05-05","gender":"female"},"consent":{"accepted":true}}', '{}');
update public.profiles set profile_completed_at = now();
select ops.grant_test_access('tester@test.local');

set local role service_role;
select public.payments_apply('00000000-0000-0000-0000-0000000000b1', true, 'saohlin_monthly_founding', 'app_store', now() + interval '20 days', true, 'e1', 'INITIAL_PURCHASE');
select public.payments_apply('00000000-0000-0000-0000-0000000000b2', true, 'saohlin_monthly_founding', 'play_store', now() + interval '20 days', false, 'e2', 'BILLING_ISSUE', true);
select public.payments_apply('00000000-0000-0000-0000-0000000000b3', true, 'saohlin_monthly_founding', 'app_store', now() + interval '5 days', false, 'e3', 'CANCELLATION');
reset role;

insert into public.usage_ledger (user_id, kind, created_at) values
  ('00000000-0000-0000-0000-0000000000b1', 'reply', now() - interval '1 day'),
  ('00000000-0000-0000-0000-0000000000b1', 'reply', now()),
  ('00000000-0000-0000-0000-0000000000b2', 'reply_degraded', now()),
  ('00000000-0000-0000-0000-0000000000b1', 'reply', now() - interval '60 days');
insert into public.usage_ledger (user_id, kind, quantity) values ('00000000-0000-0000-0000-0000000000b2', 'stt', 90);
insert into ops.ai_calls (user_id, purpose, model, cost_eur, ok) values
  ('00000000-0000-0000-0000-0000000000b1', 'reply', 'gpt-x', 0.03, true),
  ('00000000-0000-0000-0000-0000000000b1', 'reply', 'gpt-x', 0.02, true),
  ('00000000-0000-0000-0000-0000000000b4', 'reply', 'gpt-x', 0.40, true),
  ('00000000-0000-0000-0000-0000000000b2', 'stt', 'gpt-transcribe', 0, true);

create temp table r (v jsonb) on commit drop;
grant all on r to service_role;
set local role service_role;
insert into r select public.admin_membership('00000000-0000-0000-0000-0000000000ad', 30);
select throws_ok($$ select public.admin_membership('00000000-0000-0000-0000-0000000000b1', 30) $$, '42501', null, 'only an admin');
reset role;

select is((select v #>> '{members,paying}' from r), '3', 'three paying members (test access not counted)');
select is((select v #>> '{members,appStore}' from r) || '/' || (select v #>> '{members,playStore}' from r), '2/1', 'by store');
select is((select v #>> '{members,cancelledActive}' from r), '1', 'cancelled but still paid for (a card problem is counted apart)');
select is((select v #>> '{members,billingProblem}' from r), '1', 'payment problems');
select is((select v #>> '{members,testAccess}' from r), '1', 'test accounts separately');
select is((select v #>> '{members,newInPeriod}' from r), '1', 'new members in the period');
select is((select v #>> '{usage,replies}' from r), '3', 'replies in the period (an older one not counted)');
select is((select v #>> '{usage,degraded}' from r), '1', 'replies on the cheaper model');
select is((select v #>> '{usage,voiceMinutes}' from r), '1.5', 'voice minutes');
select is((select jsonb_array_length(v #> '{usage,perDay}') from r), 30, 'one row per day');
select is((select v #>> '{costs,totalEur}' from r), '0.45', 'AI spend in the period');
select is((select v #>> '{costs,unpricedCalls}' from r), '1', 'calls without a price are counted');
select is((select v #>> '{costs,topAccounts,0,kind}' from r), 'test', 'top account by spend: the test account, by kind only');
select ok((select position('@' in v::text) = 0 and position('00000000-0000-0000-0000-0000000000b' in v::text) = 0 from r),
  'no emails and no user ids in the result');
select is((select v #>> '{limits,freeReplies}' from r), '0', 'the free trial setting is shown');

select * from finish();
rollback;
