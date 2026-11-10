-- Card readings: "Chci svůj výklad od CLAUDIA AI" on a drawn card.
--
-- App (authenticated): card_reading(draw) opens (or reopens) a conversation
--   about that draw, with a guide_drawn event at the top. The reading itself
--   is an ordinary chat turn: the app sends the user's first line and the
--   chat function answers it, counted like any other reply.
-- conversations.guide_draw_id, reserved since the chat schema, now points at
--   public.card_draws; card_draws.conversation_id points back.
-- private.turn_context gains `card`: the card's texts and its detailed meaning,
--   read by the server for CLAUDIA AI. Nothing else in it changes.

alter table public.conversations
  add constraint conversations_guide_draw_fkey
  foreign key (guide_draw_id) references public.card_draws (id) on delete set null;
create index conversations_guide_draw_idx on public.conversations (guide_draw_id)
  where guide_draw_id is not null;

-- Returns
--   { kind: 'ok', conversationId, draw }
--   { kind: 'limit', code: AI_PAUSED | PAYWALL }
-- NOT_FOUND (P0002) when the draw is not the user's. A refused reading
-- changes nothing.
create or replace function public.card_reading(p_draw_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid     uuid := private.require_uid();
  d       public.card_draws;
  conv_id uuid;
begin
  select * into d from public.card_draws where id = p_draw_id and user_id = uid for update;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;

  -- Consent first, then the right to a reply: a reading is AI use.
  if not private.ai_allowed(uid) then
    return private.journal_limit('AI_PAUSED');
  end if;
  if not private.is_paid(uid) and private.trial_remaining(uid) <= 0 then
    return private.journal_limit('PAYWALL');
  end if;

  -- Asked before and that conversation is still there: go back to it.
  if d.conversation_id is not null then
    select c.id into conv_id from public.conversations c
    where c.id = d.conversation_id and c.user_id = uid and c.cleared_at is null;
    if conv_id is not null then
      return jsonb_build_object('kind', 'ok', 'conversationId', conv_id, 'draw', private.card_draw_json(d, false));
    end if;
  end if;

  insert into public.conversations (user_id, origin, guide_draw_id)
  values (uid, 'guide_draw', d.id) returning id into conv_id;
  insert into public.messages (conversation_id, user_id, role, status, event_kind, event_ref)
  values (conv_id, uid, 'event', 'complete', 'guide_drawn', d.id);
  update public.card_draws set conversation_id = conv_id where id = d.id returning * into d;

  return jsonb_build_object('kind', 'ok', 'conversationId', conv_id, 'draw', private.card_draw_json(d, false));
end $$;

revoke all on function public.card_reading(uuid) from public, anon;
grant execute on function public.card_reading(uuid) to authenticated;

-- turn_context, unchanged except for the added card.
create or replace function private.turn_context(p_user uuid, p_dek text, p_conversation uuid, p_message uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with cur as (
    select m.id, m.created_at, private.decrypt_with(p_dek, m.content_enc) as text, m.input_method
    from public.messages m where m.id = p_message and m.user_id = p_user
  ),
  conv as (
    select c.* from public.conversations c where c.id = p_conversation and c.user_id = p_user
  ),
  hist as (
    select m.role, m.mode, m.created_at, private.decrypt_with(p_dek, m.content_enc) as text
    from public.messages m, cur
    where m.conversation_id = p_conversation and m.user_id = p_user
      and m.role in ('user', 'assistant') and m.created_at < cur.created_at and m.id <> cur.id
      and m.status in ('complete', 'pending', 'failed')
    order by m.created_at desc
    limit private.config_int('memory.raw_window', 8)
  ),
  prev_user as (
    select private.decrypt_with(p_dek, m.content_enc) as text
    from public.messages m, cur
    where m.conversation_id = p_conversation and m.user_id = p_user and m.role = 'user'
      and m.created_at < cur.created_at and m.id <> cur.id
    order by m.created_at desc limit 1
  ),
  notes as (
    select n.category, n.key, private.decrypt_with(p_dek, n.content_enc) as content
    from public.memory_notes n where n.user_id = p_user
    order by n.updated_at desc
    limit private.config_int('memory.notes_max', 40)
  ),
  recent as (
    select c.id, c.last_message_at, private.decrypt_with(p_dek, c.title_enc) as title,
           private.decrypt_with(p_dek, s.summary_enc) as summary
    from public.conversations c
    join public.conversation_summaries s on s.conversation_id = c.id
    where c.user_id = p_user and c.cleared_at is null and c.id <> p_conversation
    order by c.last_message_at desc
    limit private.config_int('memory.recent_conversations', 3)
  )
  select jsonb_build_object(
    'message', (select text from cur),
    'inputMethod', (select input_method from cur),
    'previousUserText', (select text from prev_user),
    'conversation', (select jsonb_build_object(
        'id', conv.id, 'origin', conv.origin, 'exchangeCount', conv.exchange_count,
        'guideDrawId', conv.guide_draw_id, 'journalEntryId', conv.journal_entry_id) from conv),
    'priorModes', coalesce((
        select jsonb_agg(m.mode order by m.created_at)
        from public.messages m, cur
        where m.conversation_id = p_conversation and m.role = 'assistant' and m.created_at < cur.created_at), '[]'),
    'profile', (select jsonb_build_object(
        'displayName', p.display_name, 'vocative', p.vocative, 'gender', p.gender, 'zodiac', p.zodiac)
        from public.profiles p where p.user_id = p_user),
    'context', coalesce((select jsonb_strip_nulls(jsonb_build_object(
        'work',      private.decrypt_with(p_dek, x.work_enc),
        'situation', private.decrypt_with(p_dek, x.situation_enc),
        'blocking',  private.decrypt_with(p_dek, x.blocking_enc),
        'visions',   private.decrypt_with(p_dek, x.visions_enc)))
        from public.user_context x where x.user_id = p_user), '{}'),
    'notes', coalesce((select jsonb_agg(jsonb_build_object('category', category, 'key', key, 'content', content)
                                        order by category, key) from notes), '[]'),
    'summary', (select private.decrypt_with(p_dek, s.summary_enc)
                from public.conversation_summaries s where s.conversation_id = p_conversation and s.user_id = p_user),
    'recentConversations', coalesce((select jsonb_agg(jsonb_build_object(
        'title', title, 'summary', summary, 'lastMessageAt', last_message_at) order by last_message_at desc)
        from recent), '[]'),
    -- Layer 1 goes stale: true when the four answers were last confirmed (or
    -- last asked about) longer ago than memory.profile_stale_days.
    'profileStale', coalesce((
        select private.config_int('memory.profile_stale_days', 90) > 0
           and coalesce(x.work_enc, x.situation_enc, x.blocking_enc, x.visions_enc) is not null
           and greatest(x.last_confirmed_at, x.recheck_asked_at)
               < now() - make_interval(days => private.config_int('memory.profile_stale_days', 90))
        from public.user_context x where x.user_id = p_user), false),
    -- The entry this conversation was opened on, while it is still shared and
    -- the conversation is young. Read here, from the database: the app never
    -- sends entry text to the chat function. Null in every other conversation.
    'journalEntry', (
        select jsonb_build_object(
          'id', j.id,
          'date', j.entry_date,
          'title', private.decrypt_with(p_dek, j.title_enc),
          'text', left(private.decrypt_with(p_dek, j.body_enc), private.config_int('journal.share_max_chars', 4000)),
          'truncated', j.body_chars > private.config_int('journal.share_max_chars', 4000))
        from conv
        join public.journal_entries j on j.id = conv.journal_entry_id
        where conv.origin = 'journal_share'
          and conv.exchange_count < private.config_int('journal.share_inject_exchanges', 10)
          and j.user_id = p_user and j.shared_with_ai and j.deleted_at is null),
    -- The card this conversation was opened on (card_reading). Read here, with
    -- its detailed meaning for CLAUDIA AI: the app never sees the meaning and
    -- never sends card text to the chat function. Kept for the whole
    -- conversation, which is about that card. Null in every other conversation.
    'card', (
        select jsonb_build_object(
          'drawId', d.id,
          'drawDay', d.draw_day,
          'name', coalesce(k.name, d.card_name),
          'keywords', to_jsonb(coalesce(k.keywords, '{}')),
          'quote', k.quote,
          'message', k.message,
          'step', k.step,
          'mantra', k.mantra,
          'meaning', left(k.meaning, private.config_int('card.meaning_max_chars', 8000)))
        from conv
        join public.card_draws d on d.id = conv.guide_draw_id
        left join public.cards k on k.id = d.card_id
        where conv.origin = 'guide_draw' and d.user_id = p_user),
    'history', coalesce((select jsonb_agg(jsonb_build_object('role', role, 'mode', mode, 'text', text)
                                          order by created_at) from hist), '[]')
  )
$$;

revoke all on function private.turn_context(uuid, text, uuid, uuid) from public, anon, authenticated;
