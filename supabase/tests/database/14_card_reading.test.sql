begin;
-- The trial counter is off at launch (20261129100000_subscriptions) but kept; r2 uses it here.
update public.app_config set value = '5' where key = 'trial.total_replies';
select plan(22);

-- r1 is a member and draws; r2 is on the trial; the admin publishes one card.
insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000ad', 'admin@test.local', null, '{"saohlin_admin": true}'),
  ('00000000-0000-0000-0000-0000000000e1', 'r1@test.local',
   '{"profile":{"displayName":"Eva","vocative":"Evo","dateOfBirth":"1992-03-03","gender":"female"},"consent":{"accepted":true}}', '{}'),
  ('00000000-0000-0000-0000-0000000000e2', 'r2@test.local',
   '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1985-01-01"},"consent":{"accepted":true}}', '{}');
insert into public.entitlements (user_id, active, plan) values ('00000000-0000-0000-0000-0000000000e1', true, 'founding');
update public.app_config set value = '100000' where key = 'limits.rate_per_minute';

create temp table t (k text primary key, v jsonb) on commit drop;
grant all on t to authenticated, service_role;
create function pg_temp.v(p_k text) returns jsonb language sql as $$ select v from t where k = p_k $$;
grant execute on function pg_temp.v(text) to authenticated, service_role;
create function pg_temp.id(p_k text) returns uuid language sql as $$ select (v ->> 'id')::uuid from t where k = p_k $$;
grant execute on function pg_temp.id(text) to authenticated, service_role;
create function pg_temp.as_user(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub":"%s","role":"authenticated"}', p_user), true);
$$;
grant execute on function pg_temp.as_user(text) to authenticated;

-- One published card with a meaning.
set local role service_role;
insert into t values ('c1', public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', null,
  '{"name":"Důvěra","keywords":["Odevzdání","Jistota","Neznámo"],"quote":"Mám jistotu.","message":"Vzkaz.",
    "step":"Krok.","mantra":"Důvěřuji.","meaning":"VYZNAMDUVERA Detailní význam karty pro CLAUDIA AI."}'));
select public.admin_cards_set_art('00000000-0000-0000-0000-0000000000ad', pg_temp.id('c1'),
  pg_temp.id('c1')::text || '/11111111-1111-1111-1111-111111111111.webp');
select public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', pg_temp.id('c1'),
  '{"name":"Důvěra","keywords":["Odevzdání","Jistota","Neznámo"],"quote":"Mám jistotu.","message":"Vzkaz.",
    "step":"Krok.","mantra":"Důvěřuji.","meaning":"VYZNAMDUVERA Detailní význam karty pro CLAUDIA AI.","status":"published"}');
reset role;

-- Access ---------------------------------------------------------------------------

select ok(
  has_function_privilege('authenticated', 'public.card_reading(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.card_reading(uuid)', 'execute'),
  'only a signed-in user can ask for a reading');
select ok(
  exists (select 1 from pg_constraint where conname = 'conversations_guide_draw_fkey'
          and confrelid = 'public.card_draws'::regclass and confdeltype = 'n'),
  'a conversation points at its draw, and losing the draw does not lose the conversation');

set local role authenticated;
select throws_ok($$ select public.card_reading(gen_random_uuid()) $$, '42501', 'NOT_AUTHENTICATED',
  'a reading needs a signed-in user');

-- Asking for a reading ------------------------------------------------------------------

select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
insert into t values ('d1', public.draw_card(pg_temp.id('c1')));
insert into t values ('r1', public.card_reading(pg_temp.id('d1')));
select is(pg_temp.v('r1') ->> 'kind', 'ok', 'the reading opens');
select ok(pg_temp.v('r1') ->> 'conversationId' is not null
  and pg_temp.v('r1') -> 'draw' ->> 'id' = pg_temp.v('d1') ->> 'id', 'it returns the conversation and the draw');

select is(public.get_conversation((pg_temp.v('r1') ->> 'conversationId')::uuid) -> 'conversation' ->> 'origin', 'guide_draw',
  'the conversation is a card reading');
select ok(exists (select 1 from jsonb_array_elements(
    public.get_conversation((pg_temp.v('r1') ->> 'conversationId')::uuid) -> 'messages') m
  where m ->> 'eventKind' = 'guide_drawn' and m ->> 'eventRef' = pg_temp.v('d1') ->> 'id'),
  'the drawn card is the first thing in the conversation');
select is((select conversation_id::text from public.card_draws where id = pg_temp.id('d1')),
  pg_temp.v('r1') ->> 'conversationId', 'the draw remembers its reading');

insert into t values ('r1b', public.card_reading(pg_temp.id('d1')));
select is(pg_temp.v('r1b') ->> 'conversationId', pg_temp.v('r1') ->> 'conversationId',
  'asking again goes back to the same conversation');
reset role;
select is((select count(*)::int from public.conversations where user_id = '00000000-0000-0000-0000-0000000000e1'),
  1, 'and opens no second one');

-- The chat turn ----------------------------------------------------------------------------

set local role service_role;
insert into t values ('t1', public.start_turn('00000000-0000-0000-0000-0000000000e1',
  '71000000-0000-0000-0000-000000000001', 'Chci svůj výklad karty Důvěra.',
  (pg_temp.v('r1') ->> 'conversationId')::uuid));
select is(pg_temp.v('t1') ->> 'kind', 'turn', 'the user''s first line starts an ordinary turn');
select ok(pg_temp.v('t1') -> 'context' -> 'card' ->> 'name' = 'Důvěra'
  and pg_temp.v('t1') -> 'context' -> 'card' -> 'keywords' = '["Odevzdání", "Jistota", "Neznámo"]'::jsonb
  and pg_temp.v('t1') -> 'context' -> 'card' ->> 'message' = 'Vzkaz.'
  and pg_temp.v('t1') -> 'context' -> 'card' ->> 'drawId' = pg_temp.v('d1') ->> 'id',
  'the turn carries the drawn card, read by the server');
select ok(pg_temp.v('t1') -> 'context' -> 'card' ->> 'meaning' like 'VYZNAMDUVERA%',
  'and its detailed meaning, which the app never reads');

insert into t values ('t2', public.start_turn('00000000-0000-0000-0000-0000000000e1',
  '71000000-0000-0000-0000-000000000002', 'Ahoj, jak se máš?'));
select is(jsonb_typeof(pg_temp.v('t2') -> 'context' -> 'card'), 'null', 'an ordinary conversation never carries a card');
reset role;

-- A card edited in the admin later reads as edited; a deleted card keeps its name ---------

update public.cards set message = 'Nový vzkaz.' where id = pg_temp.id('c1');
set local role service_role;
insert into t values ('t3', public.start_turn('00000000-0000-0000-0000-0000000000e1',
  '71000000-0000-0000-0000-000000000003', 'A co dál?', (pg_temp.v('r1') ->> 'conversationId')::uuid));
select is(pg_temp.v('t3') -> 'context' -> 'card' ->> 'message', 'Nový vzkaz.', 'the reading uses the card as it reads now');
select public.admin_cards_delete('00000000-0000-0000-0000-0000000000ad', pg_temp.id('c1'));
insert into t values ('t4', public.start_turn('00000000-0000-0000-0000-0000000000e1',
  '71000000-0000-0000-0000-000000000004', 'Ještě jedna věc.', (pg_temp.v('r1') ->> 'conversationId')::uuid));
select ok(pg_temp.v('t4') -> 'context' -> 'card' ->> 'name' = 'Důvěra'
  and jsonb_typeof(pg_temp.v('t4') -> 'context' -> 'card' -> 'meaning') = 'null',
  'a deleted card keeps its name in the conversation, without texts');
reset role;

-- The stranger and the gates ------------------------------------------------------------------

set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e2');
select throws_ok(format('select public.card_reading(%L)', pg_temp.v('d1') ->> 'id'), 'P0002', 'NOT_FOUND',
  'another user cannot open someone else''s reading');
reset role;

-- r2 draws (a new card, since the first was deleted), then hits the paywall and the consent gate.
set local role service_role;
insert into t values ('c2', public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', null, '{"name":"Orel"}'));
select public.admin_cards_set_art('00000000-0000-0000-0000-0000000000ad', pg_temp.id('c2'),
  pg_temp.id('c2')::text || '/22222222-2222-2222-2222-222222222222.webp');
select public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', pg_temp.id('c2'), '{"name":"Orel","status":"published"}');
reset role;
set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e2');
insert into t values ('d2', public.draw_card(pg_temp.id('c2')));
reset role;
update public.usage_state set trial_used = 5 where user_id = '00000000-0000-0000-0000-0000000000e2';
insert into public.usage_state (user_id, trial_used) values ('00000000-0000-0000-0000-0000000000e2', 5)
  on conflict (user_id) do update set trial_used = 5;
set local role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e2');
insert into t values ('g1', public.card_reading(pg_temp.id('d2')));
select ok(pg_temp.v('g1') ->> 'kind' = 'limit' and pg_temp.v('g1') ->> 'code' = 'PAYWALL',
  'past the free replies and without a membership, the reading is behind the paywall');
select public.withdraw_consent(array['ai_processing']::public.consent_kind[]);
insert into t values ('g2', public.card_reading(pg_temp.id('d2')));
select is(pg_temp.v('g2') ->> 'code', 'AI_PAUSED', 'without AI consent the reading is paused (checked before the paywall)');
reset role;
select is((select count(*)::int from public.conversations where user_id = '00000000-0000-0000-0000-0000000000e2'),
  0, 'a refused reading opens no conversation');
select is((select conversation_id from public.card_draws where id = pg_temp.id('d2')), null,
  'and leaves the draw as it was');

-- Deleting the account takes the reading with it -------------------------------------------------

delete from auth.users where id = '00000000-0000-0000-0000-0000000000e1';
select is((select count(*)::int from public.card_draws where user_id = '00000000-0000-0000-0000-0000000000e1'), 0,
  'deleting the account deletes its draws and readings');

select * from finish();
rollback;
