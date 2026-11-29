begin;
select plan(34);

-- Card meanings as knowledge base passages (collection 'card'): kept in step
-- with public.cards, found by name and by sense, embedded by the admin function.

insert into auth.users (id, email, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000ad', 'admin@test.local', '{"saohlin_admin": true}'),
  ('00000000-0000-0000-0000-0000000000c2', 'real@test.local', '{}');

create temp table t (k text primary key, v jsonb) on commit drop;
grant all on t to authenticated, service_role;
create function pg_temp.v(p_k text) returns jsonb language sql as $$ select v from t where k = p_k $$;
grant execute on function pg_temp.v(text) to authenticated, service_role;
create function pg_temp.id(p_k text) returns uuid language sql as $$ select (v ->> 'id')::uuid from t where k = p_k $$;
grant execute on function pg_temp.id(text) to authenticated, service_role;
-- A unit vector along one axis, as numbers (for set_embeddings) and as a vector (for search).
create function pg_temp.emb(i int) returns jsonb language sql as $$
  select jsonb_agg(case when g = i then 1.0 else 0 end order by g) from generate_series(1, 1024) g $$;
create function pg_temp.axis(i int) returns extensions.vector language sql as $$
  select array_agg(case when g = i then 1.0 else 0 end order by g)::extensions.vector(1024) from generate_series(1, 1024) g $$;
grant execute on function pg_temp.emb(int), pg_temp.axis(int) to service_role;
-- The names retrieve_all returns under "card" for what the person wrote.
create function pg_temp.cards(p_said text, p_axis int default null, p_limit int default 0) returns text[] language sql as $$
  select coalesce(array_agg(e ->> 'guideName' order by o), '{}')
  from jsonb_array_elements(public.retrieve_all('00000000-0000-0000-0000-0000000000c2',
         case when p_axis is null then null else pg_temp.axis(p_axis) end, coalesce(p_said, ''),
         jsonb_build_object('card', p_limit), null, '{}', 0, p_said) -> 'card') with ordinality as x(e, o) $$;
grant execute on function pg_temp.cards(text, int, int) to service_role;

select ok(
  not has_function_privilege('authenticated', 'public.retrieve_all(uuid, extensions.vector, text, jsonb, text, text[], int, text)', 'execute')
  and not has_function_privilege('authenticated', 'public.admin_cards_embed_queue(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.admin_cards_set_embeddings(uuid, jsonb)', 'execute')
  and has_function_privilege('service_role', 'public.admin_cards_embed_queue(uuid)', 'execute')
  and has_function_privilege('service_role', 'public.admin_cards_set_embeddings(uuid, jsonb)', 'execute'),
  'only the service role can search and embed card meanings');

set local role service_role;

-- Card -> passage -------------------------------------------------------------------------

insert into t values ('a', public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', null,
  '{"name":"Důvěra","keywords":["Odevzdání"],"message":"Vzkaz","meaning":"  Absolutní důvěra znamená věřit ve vedení.  "}'));
insert into t values ('b', public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', null,
  '{"name":"Odpuštění","meaning":"Odpuštění tě osvobozuje."}'));
insert into t values ('c', public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', null, '{"name":"Lev"}'));
insert into t values ('d', public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', null,
  '{"name":"100 %","meaning":"Dej do toho všechno."}'));

select is((select count(*)::int from kb.chunks where collection = 'card'), 3, 'each card with a meaning has one passage');
select is(
  (select row(c.id, c.topic, c.guide_name, c.text, c.word_count, c.status, c.needs_embedding, c.embedding is null, d.title, d.status)::text
   from kb.chunks c join kb.documents d on d.id = c.document_id where c.id = 'card:' || pg_temp.id('a')),
  row('card:' || pg_temp.id('a'), 'Důvěra', 'Důvěra', 'Absolutní důvěra znamená věřit ve vedení.', 6,
      'archived'::public.kb_status, true, true, 'Důvěra', 'archived'::public.kb_status)::text,
  'the passage carries the card''s name and trimmed meaning; a draft card''s passage is not live');
select ok(not exists (select 1 from kb.chunks where id = 'card:' || pg_temp.id('c')), 'a card without a meaning has no passage');
select is(pg_temp.cards('Co znamená karta Důvěra?'), '{}', 'a draft card is not found');

-- Publish (needs artwork).
select public.admin_cards_set_art('00000000-0000-0000-0000-0000000000ad', pg_temp.id(k), pg_temp.id(k)::text || '/11111111-1111-1111-1111-111111111111.png')
from t where k in ('a', 'b', 'd');
select public.admin_cards_set_status('00000000-0000-0000-0000-0000000000ad',
  array[pg_temp.id('a'), pg_temp.id('b'), pg_temp.id('d')], 'published');
select is((select array_agg(status::text order by id) from kb.chunks where collection = 'card'),
  array['approved', 'approved', 'approved'], 'publishing the cards makes their passages live');

-- Found by name, with no vector yet -----------------------------------------------------------

select is(pg_temp.cards('Co znamená karta Důvěra?'), array['Důvěra'], 'a card is found by its name before it has a vector');
select is(pg_temp.cards('vytáhla jsem si DŮVĚRU a nevím proč'), array['Důvěra'], 'case and a Czech ending are ignored');
select is(pg_temp.cards('co s odpustenim, kdyz to nejde'), array['Odpuštění'], 'diacritics are ignored');
select is(pg_temp.cards('karta 100 % mi nedává smysl'), array['100 %'], 'a name with a sign in it is matched literally');
select is(pg_temp.cards('mám kartu 100 a kartu 1000 %'), '{}', 'only the whole name counts');
select is(pg_temp.cards('jsem nedůvěřivá'), '{}', 'a name inside another word is not a match');
select is(pg_temp.cards('Důvěra a Odpuštění, co mají společného?'), array['Důvěra', 'Odpuštění']::text[], 'several named cards all come back')
  from (select 1) x where (select pg_temp.id('a')::text < pg_temp.id('b')::text)
union all
select is(pg_temp.cards('Důvěra a Odpuštění, co mají společného?'), array['Odpuštění', 'Důvěra']::text[], 'several named cards all come back')
  from (select 1) x where (select pg_temp.id('a')::text > pg_temp.id('b')::text);
select is(pg_temp.cards(null), '{}', 'nothing said, nothing named');

-- "Lev" is inside "Next Level": naming the longer card does not name the shorter one.
select public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', pg_temp.id('c'), '{"name":"Lev","meaning":"Odvaha lva."}');
insert into t values ('n', public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', null, '{"name":"Next Level","meaning":"Další úroveň."}'));
select public.admin_cards_set_art('00000000-0000-0000-0000-0000000000ad', pg_temp.id(k), pg_temp.id(k)::text || '/11111111-1111-1111-1111-111111111111.png')
from t where k in ('c', 'n');
select public.admin_cards_set_status('00000000-0000-0000-0000-0000000000ad', array[pg_temp.id('c'), pg_temp.id('n')], 'published');
select is(pg_temp.cards('vyšla mi karta Next Level'), array['Next Level'], 'a name inside a longer named name does not count');
select is(pg_temp.cards('vyšla mi karta Lev'), array['Lev'], 'the shorter card is still found on its own');
select public.admin_cards_delete('00000000-0000-0000-0000-0000000000ad', pg_temp.id(k)) from t where k in ('c', 'n');
select is(
  public.retrieve_all('00000000-0000-0000-0000-0000000000c2', null, '', '{}', null, '{}', 0) -> 'cardNames',
  '["Důvěra", "Odpuštění", "100 %"]'::jsonb, 'the deck''s published names come back in deck order');

-- Vectors ---------------------------------------------------------------------------------------

select throws_ok($$ select public.admin_cards_embed_queue('00000000-0000-0000-0000-0000000000c2') $$,
  '42501', 'FORBIDDEN', 'a non-admin cannot read the queue');
select throws_ok($$ select public.admin_cards_set_embeddings('00000000-0000-0000-0000-0000000000c2', '[]') $$,
  '42501', 'FORBIDDEN', 'a non-admin cannot write vectors');
insert into t values ('q', public.admin_cards_embed_queue('00000000-0000-0000-0000-0000000000ad'));
select is(jsonb_array_length(pg_temp.v('q')), 3, 'every card passage waits for its vector');
select is(
  (select e ->> 'input' from jsonb_array_elements(pg_temp.v('q')) e where e ->> 'id' = 'card:' || pg_temp.id('a')),
  E'Důvěra\n\nAbsolutní důvěra znamená věřit ve vedení.', 'a passage is embedded as the card''s name and its meaning');

-- Důvěra on axis 1, Odpuštění on axis 2, 100 % on axis 3.
insert into t values ('w', public.admin_cards_set_embeddings('00000000-0000-0000-0000-0000000000ad', (
  select jsonb_agg(jsonb_build_object('id', e ->> 'id', 'hash', e ->> 'hash',
    'embedding', pg_temp.emb(case e ->> 'id' when 'card:' || pg_temp.id('a') then 1 when 'card:' || pg_temp.id('b') then 2 else 3 end)))
  from jsonb_array_elements(pg_temp.v('q')) e)));
select is(pg_temp.v('w'), '{"updated": 3, "waiting": 0}'::jsonb, 'vectors are written and nothing waits');
select is(public.admin_cards_embed_queue('00000000-0000-0000-0000-0000000000ad'), '[]'::jsonb, 'the queue is empty afterwards');

select is(pg_temp.cards('jak se mám naučit pustit kontrolu', 2, 1), array['Odpuštění'], 'the nearest card is found by sense');
select is(pg_temp.cards('karta Důvěra', 2, 1), array['Důvěra', 'Odpuštění'], 'a named card comes before the nearest one');
select is(pg_temp.cards('karta Odpuštění', 2, 1), array['Odpuštění'], 'a card both named and nearest comes back once');
select is(pg_temp.cards('jak se mám naučit pustit kontrolu', 2, 0), '{}', 'no budget for cards, none by sense');

-- Editing ---------------------------------------------------------------------------------------

select public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', pg_temp.id('a'),
  '{"name":"Důvěra","keywords":["Jistota"],"message":"Jiný vzkaz","meaning":"Absolutní důvěra znamená věřit ve vedení."}');
select ok((select not needs_embedding from kb.chunks where id = 'card:' || pg_temp.id('a')),
  'a save that leaves the name and the meaning alone keeps the vector');

select public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', pg_temp.id('a'),
  '{"name":"Důvěra","meaning":"Nový význam karty."}');
select ok(
  (select text = 'Nový význam karty.' and needs_embedding and embedding is not null and status = 'approved'
   from kb.chunks where id = 'card:' || pg_temp.id('a')),
  'an edited meaning replaces the passage, waits for a new vector and stays findable with the old one');

-- A vector computed for the old text is not written.
select is(
  public.admin_cards_set_embeddings('00000000-0000-0000-0000-0000000000ad', jsonb_build_array(jsonb_build_object(
    'id', 'card:' || pg_temp.id('a'), 'hash', md5(E'Důvěra\n\nAbsolutní důvěra znamená věřit ve vedení.'), 'embedding', pg_temp.emb(5)))),
  '{"updated": 0, "waiting": 1}'::jsonb, 'a vector for text edited in the meantime is refused');

select public.admin_cards_set_status('00000000-0000-0000-0000-0000000000ad', array[pg_temp.id('b')], 'draft');
select is(pg_temp.cards('karta Odpuštění', 1, 1), array['Důvěra'], 'an unpublished card is no longer found, by name or by sense');

select public.admin_cards_save('00000000-0000-0000-0000-0000000000ad', pg_temp.id('d'), '{"name":"100 %"}');
select ok(not exists (select 1 from kb.documents where source_file = 'card/' || pg_temp.id('d')),
  'clearing a meaning removes the passage');

select public.admin_cards_delete('00000000-0000-0000-0000-0000000000ad', pg_temp.id('a'));
select ok(not exists (select 1 from kb.documents where source_file = 'card/' || pg_temp.id('a'))
          and not exists (select 1 from kb.chunks where id = 'card:' || pg_temp.id('a')),
  'deleting a card removes its passage');

-- Kept out of the Knowledge screens: edited only through the card.
select is(
  (public.admin_kb_list('00000000-0000-0000-0000-0000000000ad') ->> 'total')::int, 0,
  'card passages are not listed in the knowledge base admin');

select * from finish();
rollback;
