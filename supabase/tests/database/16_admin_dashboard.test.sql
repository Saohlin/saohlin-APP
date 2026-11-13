begin;
select plan(14);

insert into auth.users (id, email, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000ad', 'admin@test.local', '{"saohlin_admin": true}'),
  ('00000000-0000-0000-0000-0000000000c2', 'real@test.local', '{}'),
  ('00000000-0000-0000-0000-0000000000c3', 'real2@test.local', '{}');

insert into kb.documents (id, collection, source_file, title, status) values
  ('00000000-0000-0000-0000-00000000d001', 'knowledge', 'a.docx', 'Samota', 'approved'),
  ('00000000-0000-0000-0000-00000000d002', 'video', 'v1', 'Přepis', 'approved'),
  ('00000000-0000-0000-0000-00000000d003', 'knowledge', 'b.docx', 'Vypnuto', 'archived'),
  ('00000000-0000-0000-0000-00000000d004', 'style_source', 'id.docx', 'Identita', 'approved');
insert into kb.documents (id, collection, source_file, title, status, added_by_admin) values
  ('00000000-0000-0000-0000-00000000d005', 'knowledge', 'admin/x', 'Nové', 'pending_approval', true);
insert into kb.chunks (id, document_id, collection, text, word_count, excluded) values
  ('k1', '00000000-0000-0000-0000-00000000d001', 'knowledge', 'a', 100, false),
  ('k2', '00000000-0000-0000-0000-00000000d001', 'knowledge', 'b', 50, true),
  ('v1', '00000000-0000-0000-0000-00000000d002', 'video', 'c', 200, false),
  ('x1', '00000000-0000-0000-0000-00000000d005', 'knowledge', 'd', 10, false);

-- Three uses of Samota and one of an old one, all in the last 30 days; one older use.
insert into public.conversations (id, user_id, origin) values ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-0000000000c2', 'chat');
insert into public.messages (id, conversation_id, user_id, role, status)
select ('00000000-0000-0000-0000-0000000001' || lpad(g::text, 2, '0'))::uuid, '00000000-0000-0000-0000-0000000000f1',
       '00000000-0000-0000-0000-0000000000c2', 'assistant', 'complete'
from generate_series(1, 5) g;
insert into public.message_retrievals (message_id, user_id, collection, item_id, slot, created_at) values
  ('00000000-0000-0000-0000-000000000101', '00000000-0000-0000-0000-0000000000c2', 'knowledge', 'k1', 0, now()),
  ('00000000-0000-0000-0000-000000000102', '00000000-0000-0000-0000-0000000000c2', 'knowledge', 'k1', 0, now()),
  ('00000000-0000-0000-0000-000000000103', '00000000-0000-0000-0000-0000000000c2', 'knowledge', 'k1', 0, now()),
  ('00000000-0000-0000-0000-000000000104', '00000000-0000-0000-0000-0000000000c2', 'knowledge', 'k1', 0, now() - interval '40 days'),
  ('00000000-0000-0000-0000-000000000105', '00000000-0000-0000-0000-0000000000c2', 'exemplar', 'k1', 1, now());

insert into public.cards (id, position, name, status, art_path) values
  ('00000000-0000-0000-0000-0000000000a1', 1, 'Důvěra', 'published', '00000000-0000-0000-0000-0000000000a1/00000000-0000-0000-0000-0000000000b1.webp'),
  ('00000000-0000-0000-0000-0000000000a2', 2, 'Orel', 'draft', null);
insert into public.card_draws (user_id, card_id, card_name, draw_day, drawn_at, conversation_id) values
  ('00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-0000000000a1', 'Důvěra', current_date, now(), '00000000-0000-0000-0000-0000000000f1'),
  ('00000000-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-0000000000a1', 'Důvěra', current_date, now(), null),
  ('00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-0000000000a2', 'Orel', current_date - 50, now() - interval '50 days', null);

select ok(not has_function_privilege('authenticated', 'public.admin_dashboard(uuid)', 'execute')
          and has_function_privilege('service_role', 'public.admin_dashboard(uuid)', 'execute'),
  'service role only');

set local role service_role;
select throws_ok($$ select public.admin_dashboard('00000000-0000-0000-0000-0000000000c2') $$, '42501', 'FORBIDDEN', 'a non-admin is refused');

create temp table t on commit drop as select public.admin_dashboard('00000000-0000-0000-0000-0000000000ad') as v;

select is((select v #>> '{kb,live}' from t), '2', 'live documents (identity rules not counted)');
select is((select v #>> '{kb,waiting}' from t), '1', 'waiting for approval');
select is((select v #>> '{kb,disabled}' from t), '1', 'disabled');
select is((select v #>> '{kb,passages}' from t), '2', 'live passages, hidden ones left out');
select is((select v #>> '{kb,words}' from t), '300', 'live words');
select is((select v #>> '{kb,uses30d}' from t), '3', 'uses in 30 days: older uses and exemplars left out');
select is((select v #>> '{kb,topUsed,0,title}' from t), 'Samota', 'most used document first');
select is((select v #>> '{kb,unused30d}' from t), '1', 'one live document unused in 30 days');
select is((select v #>> '{kb,recent,0,title}' from t), 'Nové', 'latest added in the panel');
select is((select (v -> 'cards') - 'topDrawn' from t),
  '{"total": 2, "published": 1, "drafts": 1, "draws30d": 2, "readings30d": 1}'::jsonb, 'card counts');
select is((select v #> '{cards,topDrawn}' from t),
  '[{"cardId": "00000000-0000-0000-0000-0000000000a1", "name": "Důvěra", "draws": 2}]'::jsonb, 'most drawn card in 30 days');
select ok((select v::text from t) !~ 'real@test.local|0000000000c2', 'no person in the result');

select * from finish();
rollback;
