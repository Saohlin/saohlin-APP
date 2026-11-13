begin;
select plan(55);

insert into auth.users (id, email, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000ad', 'admin@test.local', '{"saohlin_admin": true}'),
  ('00000000-0000-0000-0000-0000000000c2', 'real@test.local', '{}');

create temp table t (k text primary key, v jsonb) on commit drop;
grant all on t to service_role;
create function pg_temp.v(p_k text) returns jsonb language sql as $$ select v from t where k = p_k $$;
grant execute on function pg_temp.v(text) to service_role;
create function pg_temp.id(p_k text) returns uuid language sql as $$ select (v ->> 'id')::uuid from t where k = p_k $$;
grant execute on function pg_temp.id(text) to service_role;
-- A unit vector along one axis, and a query close to it.
create function pg_temp.axis(i int, w real default 1.0) returns extensions.vector language sql as $$
  select array_agg(case when g = i then w else 0 end)::extensions.vector(1024) from generate_series(1, 1024) g $$;
grant execute on function pg_temp.axis(int, real) to service_role;
create function pg_temp.emb(i int) returns jsonb language sql as $$
  select to_jsonb(array_agg(case when g = i then 1.0 else 0 end)) from generate_series(1, 1024) g $$;
grant execute on function pg_temp.emb(int) to service_role;
create function pg_temp.vectors(p_doc uuid, p_axis int) returns jsonb language sql as $$
  select jsonb_agg(jsonb_build_object('id', q ->> 'id', 'hash', q ->> 'hash', 'embedding', pg_temp.emb(p_axis)))
  from jsonb_array_elements(public.admin_kb_embed_queue('00000000-0000-0000-0000-0000000000ad', p_doc)) q $$;
grant execute on function pg_temp.vectors(uuid, int) to service_role;
create function pg_temp.live(p_q extensions.vector, p_coll text) returns text[] language sql as $$
  select array_agg(id order by score desc) from kb.search_chunks(p_q, '', p_coll, 10) $$;
grant execute on function pg_temp.live(extensions.vector, text) to service_role;

-- Original material, as load_kb.py leaves it: approved, embedded.
insert into kb.documents (id, collection, source_file, title) values
  ('00000000-0000-0000-0000-00000000d001', 'knowledge', '3. Claudia AI/Samota.docx', 'Samota'),
  ('00000000-0000-0000-0000-00000000d002', 'knowledge', '3. Claudia AI/1. Core Philosophy /PROTOKOL.pdf', 'Protokol'),
  ('00000000-0000-0000-0000-00000000d003', 'style_source', 'identity.docx', 'Identita');
insert into kb.chunks (id, document_id, collection, chunk_index, topic, text, embedding, word_count, meta) values
  ('k1', '00000000-0000-0000-0000-00000000d001', 'knowledge', 0, 'Claudia AI — Samota', 'Samota a osamělost jsou dvě různé věci.',
   pg_temp.axis(1), 7, '{"source_file": "3. Claudia AI/Samota.docx", "sections": ["SAMOTA"], "order": "00001"}'),
  ('k2', '00000000-0000-0000-0000-00000000d001', 'knowledge', 1, 'Claudia AI — Samota', 'Druhá pasáž o samotě.',
   pg_temp.axis(1, 0.5), 4, '{"source_file": "3. Claudia AI/Samota.docx", "order": "00002"}'),
  ('p1', '00000000-0000-0000-0000-00000000d002', 'knowledge', 0, 'Protokol', 'Posvátná pauza: krok za krokem.',
   pg_temp.axis(3), 5, '{"source_file": "3. Claudia AI/1. Core Philosophy /PROTOKOL.pdf", "order": "00003"}'),
  ('s1', '00000000-0000-0000-0000-00000000d003', 'style_source', 0, 'Identita', 'Jsi CLAUDIA AI.',
   null, 3, '{"always": true}');

-- Access --------------------------------------------------------------------------

select ok(
  (select bool_and(not has_function_privilege('authenticated', p.oid, 'execute')
                   and not has_function_privilege('anon', p.oid, 'execute')
                   and has_function_privilege('service_role', p.oid, 'execute'))
   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname like 'admin\_kb\_%'),
  'knowledge base admin functions are executable by the service role only');

select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname like 'admin\_kb\_%'),
  12, 'twelve knowledge base admin functions exist');

set local role service_role;

select throws_ok($$ select public.admin_kb_list('00000000-0000-0000-0000-0000000000c2') $$,
  '42501', 'FORBIDDEN', 'a non-admin is refused');
select throws_ok($$ select public.admin_kb_get('00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-00000000d001') $$,
  '42501', 'FORBIDDEN', 'a non-admin cannot read a document');

-- List ------------------------------------------------------------------------------

insert into t values ('list', public.admin_kb_list('00000000-0000-0000-0000-0000000000ad'));
select is((pg_temp.v('list') ->> 'total')::int, 2, 'the list holds the searched collections only, not the identity rules');
select is(pg_temp.v('list') #>> '{counts,knowledge,approved}', '2', 'counts by collection and status');
select ok(
  (select bool_and((e ->> 'pinned')::boolean = (e ->> 'title' = 'Protokol'))
   from jsonb_array_elements(pg_temp.v('list') -> 'items') e),
  'the protocol is marked as pinned');
select is(
  (select (public.admin_kb_list('00000000-0000-0000-0000-0000000000ad', null, null, 'OSAMELOST') ->> 'total')::int),
  1, 'search finds passage text, ignoring case and diacritics');
select throws_ok($$ select public.admin_kb_list('00000000-0000-0000-0000-0000000000ad', 'style_source') $$,
  '22023', 'INVALID_INPUT', 'identity rules cannot be listed here');
select throws_ok($$ select public.admin_kb_get('00000000-0000-0000-0000-0000000000ad', '00000000-0000-0000-0000-00000000d003') $$,
  'P0002', 'NOT_FOUND', 'or opened');

-- Get -------------------------------------------------------------------------------

insert into t values ('orig', public.admin_kb_get('00000000-0000-0000-0000-0000000000ad', '00000000-0000-0000-0000-00000000d001'));
select is(jsonb_array_length(pg_temp.v('orig') -> 'items'), 2, 'a document comes with its passages');
select is(pg_temp.v('orig') #>> '{items,0,embedded}', 'true', 'original passages count as embedded');
select is(pg_temp.v('orig') ->> 'addedInPanel', 'false', 'and as not added in the panel');

-- Create ----------------------------------------------------------------------------

insert into t values ('new', public.admin_kb_create('00000000-0000-0000-0000-0000000000ad', 'knowledge',
  '  Nová meditace o hojnosti ', '["První pasáž o hojnosti a penězích.", "  Druhá pasáž.  "]'));
insert into t values ('newp', public.admin_kb_get('00000000-0000-0000-0000-0000000000ad', pg_temp.id('new')));
select is(pg_temp.v('new') ->> 'title', 'Nová meditace o hojnosti', 'the title is trimmed');
select ok(not (pg_temp.v('new') ? 'items'), 'a change answers with the summary; passages are read a page at a time');
select is(pg_temp.v('new') ->> 'status', 'pending_approval', 'new material waits for approval');
select is(pg_temp.v('newp') #>> '{items,1,text}', 'Druhá pasáž.', 'passages are trimmed');
select is((pg_temp.v('newp') #>> '{items,0,words}')::int, 6, 'words are counted');
select is(pg_temp.v('new') ->> 'waiting', '2', 'both passages wait for their vectors');
select is(
  (select array_agg(status::text order by chunk_index) from kb.chunks where document_id = pg_temp.id('new')),
  array['pending_approval', 'pending_approval'], 'and its passages are not live');

select throws_ok($$ select public.admin_kb_create('00000000-0000-0000-0000-0000000000ad', 'style_source', 'X', '["a"]') $$,
  '22023', 'INVALID_INPUT', 'identity rules cannot be added');
select throws_ok($$ select public.admin_kb_create('00000000-0000-0000-0000-0000000000ad', 'knowledge', 'X', '["a", " "]') $$,
  '22023', 'INVALID_INPUT', 'an empty passage is refused');
select throws_ok($$ select public.admin_kb_create('00000000-0000-0000-0000-0000000000ad', 'knowledge', ' ', '["a"]') $$,
  '22023', 'INVALID_INPUT', 'a title is required');

-- Approve needs vectors -------------------------------------------------------------

select is(
  public.admin_kb_set_status('00000000-0000-0000-0000-0000000000ad', array[pg_temp.id('new')], 'approved') -> 'notReady',
  jsonb_build_array(pg_temp.id('new')), 'without vectors a document is not approved');

select is(
  (select q ->> 'input' from jsonb_array_elements(public.admin_kb_embed_queue('00000000-0000-0000-0000-0000000000ad', pg_temp.id('new'))) q limit 1),
  E'Nová meditace o hojnosti\n\nPrvní pasáž o hojnosti a penězích.',
  'a passage is embedded with its topic in front, as the pipeline did');

select is((public.admin_kb_set_embeddings('00000000-0000-0000-0000-0000000000ad', pg_temp.vectors(pg_temp.id('new'), 2)) ->> 'updated')::int,
  2, 'vectors are written');
select is(jsonb_array_length(public.admin_kb_embed_queue('00000000-0000-0000-0000-0000000000ad', pg_temp.id('new'))),
  0, 'and nothing is left to embed');

select is(pg_temp.live(pg_temp.axis(2), 'knowledge'), array['k1', 'k2', 'p1'],
  'before approval the new passages are not found');

select is(
  (public.admin_kb_set_status('00000000-0000-0000-0000-0000000000ad', array[pg_temp.id('new')], 'approved') ->> 'changed')::int,
  1, 'with vectors it is approved');
select is((pg_temp.live(pg_temp.axis(2), 'knowledge'))[1:2],
  array['admin:' || pg_temp.id('new') || '#k0', 'admin:' || pg_temp.id('new') || '#k1'],
  'and found straight away');
select ok((select approved_at is not null from kb.documents where id = pg_temp.id('new')), 'approval time is kept');

-- A stale vector never overwrites an edit --------------------------------------------

create temp table q on commit drop as
  select public.admin_kb_embed_queue('00000000-0000-0000-0000-0000000000ad', '00000000-0000-0000-0000-00000000d001') as v;
select is(jsonb_array_length((select v from q)), 0, 'original passages need no embedding');

select lives_ok($$ select public.admin_kb_save_passage('00000000-0000-0000-0000-0000000000ad', 'k1', 'Samota není osamělost.') $$,
  'a live passage can be edited');
select is(
  (select q ->> 'input' from jsonb_array_elements(public.admin_kb_embed_queue('00000000-0000-0000-0000-0000000000ad', '00000000-0000-0000-0000-00000000d001')) q),
  E'Claudia AI — Samota SAMOTA\n\nSamota není osamělost.',
  'an edited knowledge passage is embedded with its topic and section');
select ok('k1' = any(pg_temp.live(pg_temp.axis(1), 'knowledge')), 'and keeps its old vector in search until the new one is written');

insert into t values ('stale', pg_temp.vectors('00000000-0000-0000-0000-00000000d001', 5));
select public.admin_kb_save_passage('00000000-0000-0000-0000-0000000000ad', 'k1', 'Samota není osamělost, je to volba.');
select is((public.admin_kb_set_embeddings('00000000-0000-0000-0000-0000000000ad', pg_temp.v('stale')) ->> 'updated')::int,
  0, 'a vector made for text edited since is not written');

-- Hide, disable, enable ---------------------------------------------------------------

select public.admin_kb_hide_passage('00000000-0000-0000-0000-0000000000ad', 'k2', true);
select ok(not ('k2' = any(pg_temp.live(pg_temp.axis(1), 'knowledge'))), 'a hidden passage is not found');

select is(
  (public.admin_kb_set_status('00000000-0000-0000-0000-0000000000ad', array['00000000-0000-0000-0000-00000000d002'::uuid], 'archived') ->> 'changed')::int,
  1, 'a document can be disabled');
select is(pg_temp.live(pg_temp.axis(3), 'knowledge') @> array['p1'], false, 'a disabled document is not found');
select is(
  public.retrieve_all('00000000-0000-0000-0000-0000000000c2', pg_temp.axis(3), '', '{"knowledge": 3}', null, array['PROTOKOL.pdf'], 0) -> 'pinned',
  '[]'::jsonb, 'and a disabled protocol is no longer pinned into PAUZA');

insert into t values ('test', public.admin_kb_test('00000000-0000-0000-0000-0000000000ad', pg_temp.axis(3), 'pauza',
  '{"knowledge": 3, "video": 2, "guide": 3, "realclient": 1}'));
select ok(
  (select bool_or(e ->> 'id' = 'p1' and e ->> 'status' = 'archived') from jsonb_array_elements(pg_temp.v('test') -> 'notLive') e),
  'the test shows a disabled passage that would have matched');
select ok(
  not exists (select 1 from jsonb_array_elements(pg_temp.v('test') #> '{live,knowledge}') e where e ->> 'id' = 'p1'),
  'and keeps it out of what the chat would use');

select public.admin_kb_set_status('00000000-0000-0000-0000-0000000000ad', array['00000000-0000-0000-0000-00000000d002'::uuid], 'approved');
select is(
  jsonb_array_length(public.retrieve_all('00000000-0000-0000-0000-0000000000c2', pg_temp.axis(3), '', '{"knowledge": 3}', null, array['PROTOKOL.pdf'], 0) -> 'pinned'),
  1, 'enabled again, the protocol is pinned again');

-- Paging ------------------------------------------------------------------------------

insert into t values ('long', public.admin_kb_create('00000000-0000-0000-0000-0000000000ad', 'video', 'Dlouhý přepis',
  (select jsonb_agg('Pasáž číslo ' || g || '.') from generate_series(1, 60) g)));
select is((pg_temp.v('long') ->> 'passages')::int, 60, 'a long transcript keeps all its passages');
select is(jsonb_array_length(public.admin_kb_get('00000000-0000-0000-0000-0000000000ad', pg_temp.id('long')) -> 'items'),
  25, 'but they are read 25 at a time by default');
select is(
  (select array_agg(e ->> 'text') from jsonb_array_elements(
     public.admin_kb_get('00000000-0000-0000-0000-0000000000ad', pg_temp.id('long'), 10, 50) -> 'items') e),
  array['Pasáž číslo 51.', 'Pasáž číslo 52.', 'Pasáž číslo 53.', 'Pasáž číslo 54.', 'Pasáž číslo 55.',
        'Pasáž číslo 56.', 'Pasáž číslo 57.', 'Pasáž číslo 58.', 'Pasáž číslo 59.', 'Pasáž číslo 60.'],
  'any page can be asked for, in order');
select is(jsonb_array_length(public.admin_kb_get('00000000-0000-0000-0000-0000000000ad', pg_temp.id('long'), 25, 75) -> 'items'),
  0, 'past the end is an empty page');
select throws_ok(format($$ select public.admin_kb_get('00000000-0000-0000-0000-0000000000ad', %L, 101, 0) $$, pg_temp.id('long')),
  '22023', 'INVALID_INPUT', 'never more than 100 at once');

-- Delete ------------------------------------------------------------------------------

select throws_ok($$ select public.admin_kb_delete('00000000-0000-0000-0000-0000000000ad', '00000000-0000-0000-0000-00000000d001') $$,
  'P0001', 'PROTECTED', 'original material cannot be deleted, only disabled');
select throws_ok($$ select public.admin_kb_delete_passage('00000000-0000-0000-0000-0000000000ad', 'k1') $$,
  'P0001', 'PROTECTED', 'nor can its passages');

select is(
  (public.admin_kb_delete_passage('00000000-0000-0000-0000-0000000000ad', 'admin:' || pg_temp.id('new') || '#k1') ->> 'passages')::int,
  1, 'a passage of panel material can be deleted');
select throws_ok(format($$ select public.admin_kb_delete_passage('00000000-0000-0000-0000-0000000000ad', %L) $$,
                        'admin:' || pg_temp.id('new') || '#k0'),
  '22023', 'INVALID_INPUT', 'but never the last one');

select is(public.admin_kb_delete('00000000-0000-0000-0000-0000000000ad', pg_temp.id('new')) ->> 'deleted', 'true',
  'panel material can be deleted');
select is((select count(*)::int from kb.chunks where document_id = pg_temp.id('new')), 0, 'with its passages');

reset role;
select is(
  (select array_agg(action order by created_at, action) filter (where action like 'kb.%')
   from ops.admin_log where admin_id = '00000000-0000-0000-0000-0000000000ad'),
  array['kb.approve', 'kb.create', 'kb.create', 'kb.delete', 'kb.disable', 'kb.enable', 'kb.passage.delete',
        'kb.passage.hide', 'kb.passage.save', 'kb.passage.save', 'kb.test'],
  'every change is in the admin log');

select * from finish();
rollback;
