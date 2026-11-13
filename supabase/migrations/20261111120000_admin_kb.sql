-- Admin panel: the knowledge base, managed from the admin web (screens 50–52).
--
-- What Claudia can do (Final Proposal §3–4, email of 17 Aug):
--   browse and search every document CLAUDIA AI draws on, with its passages;
--   add new material (pasted text or an extracted document), split into
--     passages by the admin Edge Function, waiting for her approval;
--   read and edit any passage, hide one passage, approve, disable or enable a
--     whole document; delete what was added from the panel;
--   type a test message and see exactly which passages the chat would retrieve.
--
-- Status of a document, mirrored on its passages (search reads the passage):
--   pending_approval  added in the panel, not used until approved
--   approved          live
--   archived          disabled: kept, never retrieved, can be enabled again
-- A hidden passage (kb.chunks.excluded) is never retrieved, whatever the status.
-- Material loaded by load_kb.py can be disabled but not deleted here, so
-- nothing of hers is lost by a mis-click (her WhatsApp of 22 Oct: "please don't
-- delete anything").
--
-- Embeddings: the admin Edge Function embeds new and edited passages with the
-- locked model (text-embedding-3-large, 1,024 dimensions) right after saving.
-- `needs_embedding` marks passages whose vector is missing or out of date; a
-- document can only be approved once every visible passage has a current one.
--
-- Only the four searched collections are managed here. Identity and safety
-- rules, guide principles, the card framework and the guide map stay out
-- (not in scope: editing the persona from the panel). Card meanings live in
-- public.cards and are edited in the Cards screen.
--
-- Also fixes one gap: pinned passages (PROTOKOL.pdf in PAUZA) were used
-- without checking their status, so a disabled protocol would still be sent.
--
-- Every change writes one row to ops.admin_log (ids and counts, never text).

-- Columns -------------------------------------------------------------------------

alter table kb.documents
  add column added_by_admin boolean not null default false,
  add column added_by       uuid references auth.users (id) on delete set null,
  add column updated_at     timestamptz,
  add column updated_by     uuid references auth.users (id) on delete set null;

alter table kb.chunks
  add column needs_embedding boolean not null default false,
  add column updated_at      timestamptz;

create index chunks_document_idx on kb.chunks (document_id, chunk_index);
create index message_retrievals_item_idx on public.message_retrievals (item_id, created_at);

-- Helpers -------------------------------------------------------------------------

create or replace function private.kb_managed(p_collection text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_collection in ('knowledge', 'video', 'guide', 'realclient')
$$;

-- Words as the Python pipeline counts them (str.split()).
create or replace function private.kb_words(p_text text)
returns int
language sql
immutable
set search_path = ''
as $$
  select case when btrim(coalesce(p_text, '')) = '' then 0
              else array_length(regexp_split_to_array(btrim(p_text), '\s+'), 1) end
$$;

-- What a passage is embedded as, the same way the pipeline embedded it
-- (stage7_embed.py): knowledge passages carry their topic and sections, the
-- other collections their topic.
create or replace function private.kb_embed_input(c kb.chunks)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when c.collection = 'knowledge' then
      concat_ws(' ', nullif(c.topic, ''),
                case when jsonb_typeof(c.meta -> 'sections') = 'array' and jsonb_array_length(c.meta -> 'sections') > 0
                     then (select string_agg(s, ' ' order by o) from jsonb_array_elements_text(c.meta -> 'sections') with ordinality as x(s, o))
                     else nullif(c.meta ->> 'section', '') end)
    else coalesce(c.topic, '') end
    || E'\n\n' || c.text
$$;

-- How often the chat used a document's passages in the last 30 days.
create or replace function private.kb_uses(p_document uuid)
returns int
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::int
  from public.message_retrievals r
  join kb.chunks c on c.id = r.item_id and c.collection = r.collection
  where c.document_id = p_document and r.created_at > now() - interval '30 days'
$$;

-- With p_full, one page of passages (p_limit from p_offset, in order): a long
-- transcript can have hundreds, so they are never all sent at once.
create or replace function private.kb_doc_json(d kb.documents, p_full boolean, p_limit int default 25, p_offset int default 0)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id',           d.id,
    'collection',   d.collection,
    'title',        d.title,
    'sourceFile',   d.source_file,
    'status',       d.status,
    'addedInPanel', d.added_by_admin,
    'personal',     d.personal_reading,
    'pinned',       d.collection = 'knowledge' and strpos(d.source_file, 'PROTOKOL.pdf') > 0,
    'passages',     (select count(*) from kb.chunks c where c.document_id = d.id),
    'hidden',       (select count(*) from kb.chunks c where c.document_id = d.id and c.excluded),
    'waiting',      (select count(*) from kb.chunks c where c.document_id = d.id and not c.excluded
                       and (c.needs_embedding or c.embedding is null)),
    'words',        (select coalesce(sum(c.word_count), 0) from kb.chunks c where c.document_id = d.id),
    'uses30d',      private.kb_uses(d.id),
    'createdAt',    d.created_at,
    'approvedAt',   d.approved_at,
    'updatedAt',    d.updated_at,
    'addedBy',      (select u.email from auth.users u where u.id = d.added_by),
    'updatedBy',    (select u.email from auth.users u where u.id = d.updated_by))
  || case when not p_full then '{}'::jsonb else jsonb_build_object(
    'itemsLimit', p_limit,
    'itemsOffset', p_offset,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id',       c.id,
        'index',    c.chunk_index,
        'topic',    c.topic,
        'text',     c.text,
        'words',    c.word_count,
        'hidden',   c.excluded,
        'embedded', c.embedding is not null and not c.needs_embedding,
        'uses30d',  (select count(*) from public.message_retrievals r
                     where r.item_id = c.id and r.collection = c.collection
                       and r.created_at > now() - interval '30 days'),
        'updatedAt', c.updated_at) order by c.chunk_index, c.id)
      from (select * from kb.chunks x where x.document_id = d.id
            order by x.chunk_index, x.id limit p_limit offset p_offset) c), '[]'::jsonb)) end
$$;

-- A managed document, locked for change. NOT_FOUND for anything else.
create or replace function private.kb_doc_for_update(p_id uuid)
returns kb.documents
language plpgsql
security definer
set search_path = ''
as $$
declare
  d kb.documents;
begin
  select * into d from kb.documents where id = p_id for update;
  if not found or not private.kb_managed(d.collection) then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  return d;
end $$;

create or replace function private.kb_touch(p_doc uuid, p_admin uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update kb.documents set updated_at = now(), updated_by = p_admin where id = p_doc
$$;

revoke all on function private.kb_managed(text) from public, anon, authenticated;
revoke all on function private.kb_words(text) from public, anon, authenticated;
revoke all on function private.kb_embed_input(kb.chunks) from public, anon, authenticated;
revoke all on function private.kb_uses(uuid) from public, anon, authenticated;
revoke all on function private.kb_doc_json(kb.documents, boolean, int, int) from public, anon, authenticated;
revoke all on function private.kb_doc_for_update(uuid) from public, anon, authenticated;
revoke all on function private.kb_touch(uuid, uuid) from public, anon, authenticated;

-- Admin functions (service role only) ---------------------------------------------

-- One page of documents, waiting ones first. p_query matches the title or any
-- passage, ignoring case and diacritics. Counts are for the whole collection.
create or replace function public.admin_kb_list(
  p_admin      uuid,
  p_collection text default null,
  p_status     public.kb_status default null,
  p_query      text default null,
  p_limit      int default 25,
  p_offset     int default 0)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  q text := nullif(public.f_unaccent(lower(btrim(coalesce(p_query, '')))), '');
  items jsonb;
  total int;
begin
  perform private.require_admin(p_admin);
  if (p_collection is not null and not private.kb_managed(p_collection))
     or p_limit not between 1 and 100 or p_offset < 0 or char_length(coalesce(p_query, '')) > 200 then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;

  with hits as (
    select d.id, row_number() over (order by (d.status = 'pending_approval') desc,
                                             coalesce(d.updated_at, d.created_at) desc, d.title, d.id) as rank
    from kb.documents d
    where private.kb_managed(d.collection)
      and (p_collection is null or d.collection = p_collection)
      and (p_status is null or d.status = p_status)
      and (q is null
           or strpos(public.f_unaccent(lower(d.title)), q) > 0
           or exists (select 1 from kb.chunks c where c.document_id = d.id
                      and strpos(public.f_unaccent(lower(c.text)), q) > 0))
  )
  select count(*)::int,
         coalesce(jsonb_agg(private.kb_doc_json(d, false) order by h.rank)
                    filter (where h.rank > p_offset and h.rank <= p_offset + p_limit), '[]'::jsonb)
    into total, items
  from hits h join kb.documents d on d.id = h.id;

  return jsonb_build_object(
    'items', items, 'total', total, 'limit', p_limit, 'offset', p_offset,
    'counts', coalesce((
      select jsonb_object_agg(k.collection, k.by_status)
      from (select s.collection, jsonb_object_agg(s.status, s.n) as by_status
            from (select d.collection, d.status::text as status, count(*) as n
                  from kb.documents d where private.kb_managed(d.collection)
                  group by 1, 2) s
            group by s.collection) k), '{}'::jsonb));
end $$;

-- One document with one page of its passages.
create or replace function public.admin_kb_get(p_admin uuid, p_id uuid, p_limit int default 25, p_offset int default 0)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  d kb.documents;
begin
  perform private.require_admin(p_admin);
  if p_limit not between 1 and 100 or p_offset < 0 then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  select * into d from kb.documents where id = p_id;
  if not found or not private.kb_managed(d.collection) then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  return private.kb_doc_json(d, true, p_limit, p_offset);
end $$;

-- New material from the panel: a title and its passages, already split by the
-- admin Edge Function. Waits for approval; the function embeds it right after.
create or replace function public.admin_kb_create(p_admin uuid, p_collection text, p_title text, p_passages jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_title text := btrim(coalesce(p_title, ''));
  d kb.documents;
begin
  perform private.require_admin(p_admin);
  if p_collection not in ('knowledge', 'video')
     or char_length(v_title) not between 1 and 200
     or jsonb_typeof(p_passages) <> 'array'
     or jsonb_array_length(p_passages) not between 1 and 500
     or exists (select 1 from jsonb_array_elements(p_passages) e
                where jsonb_typeof(e) <> 'string' or btrim(e #>> '{}') = '' or char_length(e #>> '{}') > 20000) then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;

  d.id := gen_random_uuid();
  insert into kb.documents (id, collection, source_file, title, status, added_by_admin, added_by, updated_at, updated_by)
  values (d.id, p_collection, 'admin/' || d.id, v_title, 'pending_approval', true, p_admin, now(), p_admin)
  returning * into d;

  insert into kb.chunks (id, document_id, collection, chunk_index, topic, text, word_count, meta,
                         status, needs_embedding, updated_at)
  select 'admin:' || d.id || '#k' || (o - 1), d.id, p_collection, (o - 1)::int, v_title,
         btrim(e #>> '{}'), private.kb_words(e #>> '{}'),
         jsonb_build_object('source_file', d.source_file, 'order', lpad((o - 1)::text, 5, '0'), 'origin', 'admin'),
         'pending_approval', true, now()
  from jsonb_array_elements(p_passages) with ordinality as x(e, o);

  perform private.admin_log(p_admin, 'kb.create', d.id::text,
    jsonb_build_object('collection', p_collection, 'passages', jsonb_array_length(p_passages)));
  return private.kb_doc_json(d, false);
end $$;

-- Renames a document. Panel documents carry the title as their topic, so their
-- passages are embedded again.
create or replace function public.admin_kb_rename(p_admin uuid, p_id uuid, p_title text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_title text := btrim(coalesce(p_title, ''));
  d kb.documents;
begin
  perform private.require_admin(p_admin);
  if char_length(v_title) not between 1 and 200 then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  d := private.kb_doc_for_update(p_id);
  if v_title is distinct from d.title then
    update kb.documents set title = v_title, updated_at = now(), updated_by = p_admin where id = d.id returning * into d;
    if d.added_by_admin then
      update kb.chunks set topic = v_title, needs_embedding = true, updated_at = now() where document_id = d.id;
    end if;
    perform private.admin_log(p_admin, 'kb.rename', d.id::text, '{}'::jsonb);
  end if;
  return private.kb_doc_json(d, false);
end $$;

-- Edits one passage. A live passage keeps its old vector until the new one is
-- written (seconds later), so it never drops out of search in between.
create or replace function public.admin_kb_save_passage(p_admin uuid, p_chunk text, p_text text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_text text := btrim(coalesce(p_text, ''));
  c kb.chunks;
  d kb.documents;
begin
  perform private.require_admin(p_admin);
  if v_text = '' or char_length(v_text) > 20000 then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  select * into c from kb.chunks where id = p_chunk;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  d := private.kb_doc_for_update(c.document_id);
  if v_text is distinct from c.text then
    update kb.chunks set text = v_text, word_count = private.kb_words(v_text), needs_embedding = true, updated_at = now()
    where id = c.id;
    perform private.kb_touch(d.id, p_admin);
    perform private.admin_log(p_admin, 'kb.passage.save', c.id, jsonb_build_object('document', d.id));
  end if;
  select * into d from kb.documents where id = d.id;
  return private.kb_doc_json(d, false);
end $$;

-- Hides one passage from search, or shows it again.
create or replace function public.admin_kb_hide_passage(p_admin uuid, p_chunk text, p_hidden boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c kb.chunks;
  d kb.documents;
begin
  perform private.require_admin(p_admin);
  if p_hidden is null then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  select * into c from kb.chunks where id = p_chunk;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  d := private.kb_doc_for_update(c.document_id);
  if c.excluded is distinct from p_hidden then
    update kb.chunks set excluded = p_hidden, updated_at = now() where id = c.id;
    perform private.kb_touch(d.id, p_admin);
    perform private.admin_log(p_admin, case when p_hidden then 'kb.passage.hide' else 'kb.passage.show' end,
                              c.id, jsonb_build_object('document', d.id));
  end if;
  select * into d from kb.documents where id = d.id;
  return private.kb_doc_json(d, false);
end $$;

-- Removes one passage of a document added in the panel (never the last one).
create or replace function public.admin_kb_delete_passage(p_admin uuid, p_chunk text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c kb.chunks;
  d kb.documents;
begin
  perform private.require_admin(p_admin);
  select * into c from kb.chunks where id = p_chunk;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  d := private.kb_doc_for_update(c.document_id);
  if not d.added_by_admin then
    raise exception 'PROTECTED' using errcode = 'P0001';
  end if;
  if (select count(*) from kb.chunks x where x.document_id = d.id) <= 1 then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  delete from kb.chunks where id = c.id;
  perform private.kb_touch(d.id, p_admin);
  perform private.admin_log(p_admin, 'kb.passage.delete', c.id, jsonb_build_object('document', d.id));
  select * into d from kb.documents where id = d.id;
  return private.kb_doc_json(d, false);
end $$;

-- Approves or enables (approved) and disables (archived) documents. A document
-- with a visible passage still waiting for its vector is not approved; it comes
-- back in notReady. Everything else changes in one go.
create or replace function public.admin_kb_set_status(p_admin uuid, p_ids uuid[], p_status public.kb_status)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  changed  int := 0;
  not_ready uuid[] := '{}';
  d kb.documents;
begin
  perform private.require_admin(p_admin);
  if p_status not in ('approved', 'archived') or p_ids is null
     or cardinality(p_ids) not between 1 and 500 then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;

  for d in select * from kb.documents
           where id = any(p_ids) and private.kb_managed(collection)
           order by id for update loop
    if d.status = p_status then
      continue;
    end if;
    if p_status = 'approved' and exists (
         select 1 from kb.chunks c where c.document_id = d.id and not c.excluded
           and (c.needs_embedding or c.embedding is null)) then
      not_ready := not_ready || d.id;
      continue;
    end if;
    update kb.documents set status = p_status, updated_at = now(), updated_by = p_admin,
                            approved_at = case when p_status = 'approved' then coalesce(approved_at, now()) else approved_at end
    where id = d.id;
    update kb.chunks set status = p_status, updated_at = now() where document_id = d.id;
    changed := changed + 1;
    perform private.admin_log(p_admin,
      case when p_status = 'archived' then 'kb.disable'
           when d.status = 'pending_approval' then 'kb.approve' else 'kb.enable' end,
      d.id::text, '{}'::jsonb);
  end loop;

  return jsonb_build_object('changed', changed, 'notReady', to_jsonb(not_ready));
end $$;

-- Deletes a document added in the panel, with its passages. Material loaded
-- from her original files can only be disabled (PROTECTED).
create or replace function public.admin_kb_delete(p_admin uuid, p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  d kb.documents;
  n int;
begin
  perform private.require_admin(p_admin);
  d := private.kb_doc_for_update(p_id);
  if not d.added_by_admin then
    raise exception 'PROTECTED' using errcode = 'P0001';
  end if;
  select count(*) into n from kb.chunks where document_id = d.id;
  delete from kb.documents where id = d.id;
  perform private.admin_log(p_admin, 'kb.delete', d.id::text, jsonb_build_object('passages', n));
  return jsonb_build_object('deleted', true);
end $$;

-- Passages of one document whose vector is missing or out of date, with the
-- exact text to embed and a hash of the passage, so a vector computed for text
-- edited in the meantime is never written.
create or replace function public.admin_kb_embed_queue(p_admin uuid, p_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_admin(p_admin);
  if not exists (select 1 from kb.documents d where d.id = p_id and private.kb_managed(d.collection)) then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', c.id, 'hash', md5(c.text), 'input', private.kb_embed_input(c))
                     order by c.chunk_index, c.id)
    from (select * from kb.chunks where document_id = p_id and (needs_embedding or embedding is null)
          order by chunk_index, id limit 200) c), '[]'::jsonb);
end $$;

-- Writes vectors: [{id, hash, embedding: [1,024 numbers]}]. Skips any passage
-- whose text changed since the queue was read.
create or replace function public.admin_kb_set_embeddings(p_admin uuid, p_items jsonb)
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
    where c.id = v.id and md5(c.text) = v.hash and private.kb_managed(c.collection)
    returning c.id, c.document_id
  )
  select count(*) into n from u;

  return jsonb_build_object('updated', n);
end $$;

-- What the chat would retrieve for one message, and the nearest passages that
-- are not live (waiting, disabled or hidden), so she can see whether new
-- material would be found before she approves it. Same search and limits as the
-- chat (p_limits from the function: the largest of any mode).
create or replace function public.admin_kb_test(
  p_admin     uuid,
  q_embedding extensions.vector,
  q_text      text,
  p_limits    jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  lexw real := coalesce((select (value #>> '{}')::real from public.app_config where key = 'retrieval.lexical_weight'), 0);
  live jsonb := '{}';
  coll text;
begin
  perform private.require_admin(p_admin);
  if q_embedding is null or extensions.vector_dims(q_embedding) <> 1024 or jsonb_typeof(p_limits) <> 'object' then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;

  foreach coll in array array['knowledge', 'video', 'guide', 'realclient'] loop
    live := live || jsonb_build_object(coll, coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', c.id, 'documentId', d.id, 'title', d.title, 'collection', c.collection,
        'score', s.score, 'excerpt', left(c.text, 600), 'words', c.word_count,
        'addedInPanel', d.added_by_admin) order by s.score desc, c.id)
      from kb.search_chunks(q_embedding, q_text, coll, least(coalesce((p_limits ->> coll)::int, 0), 10),
                            case when coll = 'knowledge' then lexw else 0 end, null) s
      join kb.chunks c on c.id = s.id
      join kb.documents d on d.id = c.document_id), '[]'));
  end loop;

  perform private.admin_log(p_admin, 'kb.test', null, '{}'::jsonb);

  return jsonb_build_object(
    'live', live,
    'notLive', coalesce((
      select jsonb_agg(x.j order by x.score desc, x.id) from (
        select c.id, (1 - (c.embedding operator(extensions.<=>) q_embedding))::real as score,
               jsonb_build_object(
                 'id', c.id, 'documentId', d.id, 'title', d.title, 'collection', c.collection,
                 'score', (1 - (c.embedding operator(extensions.<=>) q_embedding))::real,
                 'excerpt', left(c.text, 600), 'words', c.word_count,
                 'status', d.status, 'hidden', c.excluded, 'addedInPanel', d.added_by_admin) as j
        from kb.chunks c join kb.documents d on d.id = c.document_id
        where private.kb_managed(c.collection) and c.embedding is not null and not c.personal_reading
          and (c.status <> 'approved' or c.excluded)
        order by c.embedding operator(extensions.<=>) q_embedding, c.id
        limit 8) x), '[]'::jsonb));
end $$;

revoke all on function public.admin_kb_list(uuid, text, public.kb_status, text, int, int) from public, anon, authenticated;
revoke all on function public.admin_kb_get(uuid, uuid, int, int) from public, anon, authenticated;
revoke all on function public.admin_kb_create(uuid, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.admin_kb_rename(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.admin_kb_save_passage(uuid, text, text) from public, anon, authenticated;
revoke all on function public.admin_kb_hide_passage(uuid, text, boolean) from public, anon, authenticated;
revoke all on function public.admin_kb_delete_passage(uuid, text) from public, anon, authenticated;
revoke all on function public.admin_kb_set_status(uuid, uuid[], public.kb_status) from public, anon, authenticated;
revoke all on function public.admin_kb_delete(uuid, uuid) from public, anon, authenticated;
revoke all on function public.admin_kb_embed_queue(uuid, uuid) from public, anon, authenticated;
revoke all on function public.admin_kb_set_embeddings(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.admin_kb_test(uuid, extensions.vector, text, jsonb) from public, anon, authenticated;
grant execute on function public.admin_kb_list(uuid, text, public.kb_status, text, int, int) to service_role;
grant execute on function public.admin_kb_get(uuid, uuid, int, int) to service_role;
grant execute on function public.admin_kb_create(uuid, text, text, jsonb) to service_role;
grant execute on function public.admin_kb_rename(uuid, uuid, text) to service_role;
grant execute on function public.admin_kb_save_passage(uuid, text, text) to service_role;
grant execute on function public.admin_kb_hide_passage(uuid, text, boolean) to service_role;
grant execute on function public.admin_kb_delete_passage(uuid, text) to service_role;
grant execute on function public.admin_kb_set_status(uuid, uuid[], public.kb_status) to service_role;
grant execute on function public.admin_kb_delete(uuid, uuid) to service_role;
grant execute on function public.admin_kb_embed_queue(uuid, uuid) to service_role;
grant execute on function public.admin_kb_set_embeddings(uuid, jsonb) to service_role;
grant execute on function public.admin_kb_test(uuid, extensions.vector, text, jsonb) to service_role;

-- Pinned passages: approved and visible only ------------------------------------
-- retrieve_all as in 20260929100400_retrieval_order.sql; the only change is the
-- status check on the pinned branch.

create or replace function public.retrieve_all(
  p_user        uuid,
  q_embedding   extensions.vector,
  q_text        text,
  p_limits      jsonb default '{"knowledge": 6, "video": 2, "guide": 3, "realclient": 1}',
  p_guide       text default null,
  p_pinned      text[] default '{}',
  p_memory      int default 0)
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
