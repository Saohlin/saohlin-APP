-- Admin panel: numbers for the Overview screen about the knowledge base and
-- the cards. Counts only: no message text, no user ids, nothing per person.
--
-- kb:
--   live / waiting / disabled documents, live passages and words, per
--   collection and in total; how often the chat drew on the knowledge base in
--   the last 30 days; the five most used documents; how many live documents
--   were not used at all in 30 days; the five latest documents added in the panel.
-- cards:
--   published / drafts / total; draws and readings ("Chci svůj výklad") in the
--   last 30 days; the five most drawn cards in 30 days.
--
-- One call, service role only, admin flag checked, nothing written to
-- ops.admin_log (it only reads counts and runs on every Overview visit).

create or replace function public.admin_dashboard(p_admin uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  since timestamptz := now() - interval '30 days';
  kb jsonb;
  cards jsonb;
begin
  perform private.require_admin(p_admin);

  with uses as (
    select c.document_id, count(*)::int as n
    from public.message_retrievals r
    join kb.chunks c on c.id = r.item_id and c.collection = r.collection
    where r.created_at > since and private.kb_managed(r.collection)
    group by c.document_id
  ),
  docs as (
    select d.*, coalesce(u.n, 0) as uses,
           (select count(*) from kb.chunks c where c.document_id = d.id and not c.excluded)::int as passages,
           (select coalesce(sum(c.word_count), 0) from kb.chunks c where c.document_id = d.id and not c.excluded)::int as words
    from kb.documents d
    left join uses u on u.document_id = d.id
    where private.kb_managed(d.collection) and not d.personal_reading
  )
  select jsonb_build_object(
    'live',      (select count(*) from docs where status = 'approved'),
    'waiting',   (select count(*) from docs where status = 'pending_approval'),
    'disabled',  (select count(*) from docs where status = 'archived'),
    'passages',  (select coalesce(sum(passages), 0) from docs where status = 'approved'),
    'words',     (select coalesce(sum(words), 0) from docs where status = 'approved'),
    'uses30d',   (select coalesce(sum(uses), 0) from docs),
    'unused30d', (select count(*) from docs where status = 'approved' and uses = 0),
    'byCollection', coalesce((
      select jsonb_object_agg(collection, jsonb_build_object(
        'live', live, 'waiting', waiting, 'disabled', disabled, 'passages', passages, 'uses30d', uses))
      from (select collection,
                   count(*) filter (where status = 'approved') as live,
                   count(*) filter (where status = 'pending_approval') as waiting,
                   count(*) filter (where status = 'archived') as disabled,
                   coalesce(sum(passages) filter (where status = 'approved'), 0) as passages,
                   coalesce(sum(uses), 0) as uses
            from docs group by collection) g), '{}'::jsonb),
    'topUsed', coalesce((
      select jsonb_agg(jsonb_build_object('id', id, 'title', title, 'collection', collection, 'uses30d', uses)
                       order by uses desc, title)
      from (select * from docs where uses > 0 order by uses desc, title limit 5) t), '[]'::jsonb),
    'recent', coalesce((
      select jsonb_agg(jsonb_build_object('id', id, 'title', title, 'collection', collection,
                                          'status', status, 'createdAt', created_at) order by created_at desc)
      from (select * from docs where added_by_admin order by created_at desc limit 5) t), '[]'::jsonb)
  ) into kb;

  select jsonb_build_object(
    'total',      (select count(*) from public.cards),
    'published',  (select count(*) from public.cards where status = 'published'),
    'drafts',     (select count(*) from public.cards where status = 'draft'),
    'draws30d',   (select count(*) from public.card_draws where drawn_at > since),
    'readings30d', (select count(*) from public.card_draws where drawn_at > since and conversation_id is not null),
    'topDrawn', coalesce((
      select jsonb_agg(jsonb_build_object('cardId', card_id, 'name', name, 'draws', n) order by n desc, name)
      from (select d.card_id, coalesce(k.name, max(d.card_name)) as name, count(*)::int as n
            from public.card_draws d left join public.cards k on k.id = d.card_id
            where d.drawn_at > since
            group by d.card_id, k.name
            order by n desc, name
            limit 5) t), '[]'::jsonb)
  ) into cards;

  return jsonb_build_object('kb', kb, 'cards', cards);
end $$;

revoke all on function public.admin_dashboard(uuid) from public, anon, authenticated;
grant execute on function public.admin_dashboard(uuid) to service_role;
