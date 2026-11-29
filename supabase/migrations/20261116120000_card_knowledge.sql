-- Card meanings in the knowledge base (Claudia's email of 1 Nov 2026, point 3:
-- "Detailed Card Meanings for the Knowledge Base").
--
-- Until now CLAUDIA AI saw a card's detailed meaning only in the reading
-- opened from that card (card_reading -> turn_context.card). In any other
-- conversation it knew nothing about the 49 cards. Now every card's meaning is
-- also one passage in kb.chunks, collection 'card', so the chat can use it
-- whenever someone talks about a card.
--
-- public.cards stays the only place a meaning is edited (the Cards screen in
-- the admin). A trigger keeps the passage in step with the card:
--   published card with a meaning   -> passage 'approved' (used)
--   draft card                      -> passage 'archived' (kept, never used)
--   no meaning, or the card deleted -> no passage
-- The passage is not managed in the Knowledge screens (private.kb_managed is
-- unchanged), so it can only be changed by editing the card.
--
-- How the chat finds a card (retrieve_all, key "card"):
--   by name   every live card whose name appears in what the person wrote
--             (case, diacritics and Czech endings ignored); needs no vector
--   by sense  the nearest cards to the message, once the vector is there
-- The chat function decides whether to use them (only when the person is
-- talking about cards). "cardNames" is the deck in order, so CLAUDIA AI never
-- invents a card that does not exist.
--
-- Vectors: the admin Edge Function embeds a card's passage right after the
-- card is saved (admin_cards_embed_queue / admin_cards_set_embeddings), with
-- the locked model. Until then the card is still found by name.

-- Collections -----------------------------------------------------------------------

alter table kb.chunks drop constraint chunks_collection_check;
alter table kb.chunks add constraint chunks_collection_check
  check (collection in ('knowledge', 'video', 'guide', 'realclient',
                        'guide_principle', 'framework', 'style_source', 'guide_map', 'card'));

alter table public.message_retrievals drop constraint message_retrievals_collection_check;
alter table public.message_retrievals add constraint message_retrievals_collection_check
  check (collection in ('knowledge', 'video', 'guide', 'guide_map', 'principle',
                        'realclient', 'framework', 'exemplar', 'memory', 'card'));

-- Card -> passage ---------------------------------------------------------------------

create or replace function private.card_kb_sync()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_text   text;
  v_status public.kb_status;
  v_doc    uuid;
begin
  if tg_op = 'DELETE' then
    delete from kb.documents where collection = 'card' and source_file = 'card/' || old.id;
    return old;
  end if;

  v_text := nullif(btrim(coalesce(new.meaning, '')), '');
  if v_text is null then
    delete from kb.documents where collection = 'card' and source_file = 'card/' || new.id;
    return new;
  end if;
  v_status := case when new.status = 'published' then 'approved' else 'archived' end;

  insert into kb.documents (collection, source_file, title, status, approved_at, updated_at, updated_by)
  values ('card', 'card/' || new.id, new.name, v_status,
          case when v_status = 'approved' then now() end, now(), new.updated_by)
  on conflict (collection, source_file) do update
    set title = excluded.title, status = excluded.status,
        approved_at = coalesce(kb.documents.approved_at, excluded.approved_at),
        updated_at = now(), updated_by = excluded.updated_by
  returning id into v_doc;

  -- A live passage keeps its old vector until the new one is written, so the
  -- card never drops out of search in between.
  insert into kb.chunks (id, document_id, collection, chunk_index, guide_name, topic, text, word_count,
                         meta, status, needs_embedding, updated_at)
  values ('card:' || new.id, v_doc, 'card', 0, new.name, new.name, v_text, private.kb_words(v_text),
          jsonb_build_object('source_file', 'card/' || new.id, 'card_id', new.id, 'origin', 'card'),
          v_status, true, now())
  on conflict (id) do update
    set guide_name = excluded.guide_name, topic = excluded.topic, text = excluded.text,
        word_count = excluded.word_count, status = excluded.status,
        needs_embedding = kb.chunks.needs_embedding or kb.chunks.embedding is null
                          or kb.chunks.text is distinct from excluded.text
                          or kb.chunks.topic is distinct from excluded.topic,
        updated_at = now();
  return new;
end $$;
revoke all on function private.card_kb_sync() from public, anon, authenticated;

create trigger cards_kb_sync
  after insert or update of name, meaning, status or delete on public.cards
  for each row execute function private.card_kb_sync();

-- The cards that are already there.
update public.cards set meaning = meaning;

-- Is this card named in what the person wrote? Case and diacritics are
-- ignored, and so is a Czech ending: a final vowel of the name is dropped and
-- up to three letters may follow ("Důvěra" matches "důvěru", "Odpuštění"
-- matches "odpuštěním"). Whole words only.
create or replace function private.card_named(p_name text, p_said text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(btrim(p_said), '') <> '' and s.stem <> ''
     and public.f_unaccent(lower(p_said))
         ~ ('(^|[^a-z0-9])' || regexp_replace(s.stem, '([^a-z0-9 ])', '\\\1', 'g') || '[a-z]{0,3}($|[^a-z0-9])')
  from (select case when n.v ~ '[aeiouy]$' and char_length(n.v) > 3 then left(n.v, -1) else n.v end as stem
        from (select public.f_unaccent(lower(btrim(coalesce(p_name, '')))) as v) n) s
$$;
revoke all on function private.card_named(text, text) from public, anon, authenticated;

-- Vectors for card passages (admin Edge Function, service role only) ---------------

-- Card passages whose vector is missing or out of date, with the exact text to
-- embed and its hash, so a vector for text edited in the meantime is never written.
create or replace function public.admin_cards_embed_queue(p_admin uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_admin(p_admin);
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', c.id, 'hash', md5(private.kb_embed_input(c)),
                                        'input', private.kb_embed_input(c)) order by c.id)
    from (select * from kb.chunks where collection = 'card' and (needs_embedding or embedding is null)
          order by id limit 200) c), '[]'::jsonb);
end $$;

-- Writes vectors: [{id, hash, embedding: [1,024 numbers]}]. Answers with how
-- many were written and how many card passages still wait.
create or replace function public.admin_cards_set_embeddings(p_admin uuid, p_items jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  n int;
begin
  perform private.require_admin(p_admin);
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) not between 1 and 200 then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_items) e
             where jsonb_typeof(e -> 'embedding') <> 'array' or jsonb_array_length(e -> 'embedding') <> 1024
               or jsonb_typeof(e -> 'id') <> 'string' or jsonb_typeof(e -> 'hash') <> 'string') then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;

  with v as (
    select e ->> 'id' as id, e ->> 'hash' as hash, (e ->> 'embedding')::extensions.vector(1024) as vec
    from jsonb_array_elements(p_items) e
  ), u as (
    update kb.chunks c set embedding = v.vec, needs_embedding = false
    from v
    where c.id = v.id and c.collection = 'card' and md5(private.kb_embed_input(c)) = v.hash
    returning c.id
  )
  select count(*) into n from u;

  return jsonb_build_object(
    'updated', n,
    'waiting', (select count(*) from kb.chunks where collection = 'card' and (needs_embedding or embedding is null)));
end $$;

revoke all on function public.admin_cards_embed_queue(uuid) from public, anon, authenticated;
revoke all on function public.admin_cards_set_embeddings(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.admin_cards_embed_queue(uuid) to service_role;
grant execute on function public.admin_cards_set_embeddings(uuid, jsonb) to service_role;

-- Retrieval ---------------------------------------------------------------------------
-- retrieve_all as in 20261111120000_admin_kb.sql, plus "card" and "cardNames".
-- p_said is the person's own words (this message and the one before), which is
-- what a card name is looked for in: on the opening turn of a reading the
-- search text also holds the drawn card's keywords, and those are often the
-- names of other cards.

drop function public.retrieve_all(uuid, extensions.vector, text, jsonb, text, text[], int);

create or replace function public.retrieve_all(
  p_user        uuid,
  q_embedding   extensions.vector,
  q_text        text,
  p_limits      jsonb default '{"knowledge": 6, "video": 2, "guide": 3, "realclient": 1}',
  p_guide       text default null,
  p_pinned      text[] default '{}',
  p_memory      int default 0,
  p_said        text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  lexw real := coalesce((select (value #>> '{}')::real from public.app_config where key = 'retrieval.lexical_weight'), 0);
  unapproved boolean := coalesce((select (value #>> '{}')::boolean from public.app_config
                                  where key = 'retrieval.include_unapproved_exemplars'), false);
  result jsonb := '{}';
  coll text;
begin
  foreach coll in array array['knowledge', 'video', 'guide', 'realclient'] loop
    result := result || jsonb_build_object(coll, coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', c.id, 'score', s.score, 'topic', c.topic, 'guideName', c.guide_name,
        'text', c.text, 'wordCount', c.word_count, 'meta', c.meta) order by s.score desc, c.id)
      from kb.search_chunks(q_embedding, q_text, coll, coalesce((p_limits ->> coll)::int, 0),
                            case when coll = 'knowledge' then lexw else 0 end,
                            case when coll = 'guide' then p_guide end) s
      join kb.chunks c on c.id = s.id), '[]'));
  end loop;

  result := result || jsonb_build_object('card', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', c.id, 'score', x.score, 'named', x.named, 'topic', c.topic, 'guideName', c.guide_name,
      'text', c.text, 'wordCount', c.word_count, 'meta', c.meta)
      order by x.named desc, x.score desc nulls last, c.id)
    from (
      select coalesce(n.id, s.id) as id, s.score, n.id is not null as named
      from (select k.id from kb.chunks k
            where k.collection = 'card' and not k.excluded and k.status = 'approved'
              and private.card_named(k.topic, p_said)
              -- "Next Level" is not also the card "Lev": a name inside a longer named name does not count.
              and not exists (
                select 1 from kb.chunks o
                where o.collection = 'card' and not o.excluded and o.status = 'approved' and o.id <> k.id
                  and char_length(o.topic) > char_length(k.topic)
                  and strpos(public.f_unaccent(lower(o.topic)), public.f_unaccent(lower(k.topic))) > 0
                  and private.card_named(o.topic, p_said))
            order by k.id limit 5) n
      full join kb.search_chunks(q_embedding, q_text, 'card', coalesce((p_limits ->> 'card')::int, 0), 0, null) s
        on s.id = n.id
    ) x
    join kb.chunks c on c.id = x.id), '[]'));

  result := result || jsonb_build_object('cardNames', coalesce((
    select jsonb_agg(k.name order by k.position) from public.cards k where k.status = 'published'), '[]'));

  result := result || jsonb_build_object('pinned', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', c.id, 'topic', c.topic, 'text', c.text, 'wordCount', c.word_count, 'meta', c.meta)
      order by c.meta ->> 'order')
    from kb.chunks c
    where c.collection = 'knowledge' and not c.excluded and c.status = 'approved'
      and exists (select 1 from unnest(p_pinned) p where strpos(c.meta ->> 'source_file', p) > 0)), '[]'));

  result := result || jsonb_build_object('exemplars', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', e.id, 'bank', e.bank, 'situation', e.situation, 'claudiaResponse', e.claudia_response,
      'mode', e.mode, 'subtype', e.subtype, 'wordCount', e.word_count,
      'opensWithGreeting', e.opens_with_greeting,
      'score', case when q_embedding is null or e.embedding is null then null
                    else (1 - (e.embedding operator(extensions.<=>) q_embedding))::real end)
      order by case e.bank when 'phase01' then 0 when 'feedback_r1' then 1 else 2 end, e.meta ->> 'order', e.id)
    from kb.exemplars e
    where e.pair_type = 'turn_pair' and e.excluded_reason is null
      and (e.approved_by_claudia or unapproved)), '[]'));

  if p_memory > 0 and q_embedding is not null then
    result := result || jsonb_build_object('memory', coalesce((
      select jsonb_agg(jsonb_build_object('id', m.id, 'source', m.source, 'content', m.content,
                                          'occurredAt', m.occurred_at, 'score', m.similarity)
                       order by m.similarity desc)
      from public.memory_search(p_user, q_embedding, p_memory) m), '[]'));
  else
    result := result || '{"memory": []}'::jsonb;
  end if;

  return result;
end $$;

revoke all on function public.retrieve_all(uuid, extensions.vector, text, jsonb, text, text[], int, text) from public, anon, authenticated;
grant execute on function public.retrieve_all(uuid, extensions.vector, text, jsonb, text, text[], int, text) to service_role;
