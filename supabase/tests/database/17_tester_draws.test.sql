begin;
select plan(11);

-- t1 is a tester, u1 an ordinary user. Three published cards.
insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000ad', 'admin@test.local', '{}', '{"saohlin_admin": true}'),
  ('00000000-0000-0000-0000-0000000000e1', 'tester@test.local',
   '{"profile":{"displayName":"Eva","vocative":"Evo","dateOfBirth":"1992-03-03","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000e2', 'user@test.local', '{}', '{}');
select ops.set_tester('tester@test.local', true);
select ops.grant_test_access('tester@test.local');
-- Members: new entries and draws need the membership (20261228100000_credits_app).
insert into public.entitlements (user_id, active, plan) values
  ('00000000-0000-0000-0000-0000000000e2', true, 'founding');

create temp table t (k text primary key, v jsonb) on commit drop;
grant all on t to authenticated, service_role;
create function pg_temp.id(p_k text) returns uuid language sql as $$ select (v ->> 'id')::uuid from t where k = p_k $$;
grant execute on function pg_temp.id(text) to authenticated, service_role;
create function pg_temp.v(p_k text) returns jsonb language sql as $$ select v from t where k = p_k $$;
grant execute on function pg_temp.v(text) to authenticated, service_role;
create function pg_temp.as_user(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub":"%s","role":"authenticated"}', p_user), true);
$$;
grant execute on function pg_temp.as_user(text) to authenticated;

set local role service_role;
insert into t values ('c1', public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', null, '{"name":"Důvěra"}'));
insert into t values ('c2', public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', null, '{"name":"Orel"}'));
insert into t values ('c3', public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', null, '{"name":"Lev"}'));
select public.admin_cards_set_art('00000000-0000-0000-0000-0000000000ad', pg_temp.id(k),
         pg_temp.id(k)::text || '/' || gen_random_uuid()::text || '.webp'),
       public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', pg_temp.id(k),
         jsonb_build_object('name', pg_temp.v(k) ->> 'name', 'status', 'published'))
from unnest(array['c1','c2','c3']) k;
reset role;

set local role authenticated;

-- Ordinary user: still one card a day.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e2');
insert into t values ('u1', public.draw_card(pg_temp.id('c1')));
insert into t values ('u2', public.draw_card(pg_temp.id('c2')));
select is(pg_temp.v('u2') ->> 'id', pg_temp.v('u1') ->> 'id', 'an ordinary user still gets the first card back');
select is(pg_temp.v('u2') ->> 'isNew', 'false', '... marked not new');
select is(public.card_today() ->> 'cardName', 'Důvěra', '... and today is still the first card');

-- Tester: every draw is a new one, and today is the newest.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
insert into t values ('t1', public.draw_card(pg_temp.id('c1')));
insert into t values ('t2', public.draw_card(pg_temp.id('c2')));
insert into t values ('t3', public.draw_card(pg_temp.id('c3')));
select is(pg_temp.v('t1') ->> 'isNew', 'true', 'a tester''s first draw is new');
select isnt(pg_temp.v('t2') ->> 'id', pg_temp.v('t1') ->> 'id', 'a tester''s second draw is a new draw');
select is(pg_temp.v('t3') ->> 'cardName', 'Lev', '... for the card asked for');
select is(public.card_today() ->> 'id', pg_temp.v('t3') ->> 'id', 'today is the tester''s newest draw');
select is(public.card_reading(pg_temp.id('t2')) ->> 'kind', 'ok', 'an earlier draw of the day can still be read');
reset role;

select is((select count(*)::int from public.card_draws where user_id = '00000000-0000-0000-0000-0000000000e1'), 3,
  'the tester has three draws today');
select is((select count(*)::int from public.card_draws where user_id = '00000000-0000-0000-0000-0000000000e1' and not extra), 1,
  '... one ordinary, two extra');

-- Tester switched off: back to one a day.
select ops.set_tester('tester@test.local', false);
set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
select is(public.draw_card(pg_temp.id('c1')) ->> 'id', pg_temp.v('t3') ->> 'id',
  'once not a tester, the newest draw of the day comes back');
reset role;

select * from finish();
rollback;
