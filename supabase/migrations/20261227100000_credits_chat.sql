-- AI credits, part 2: the chat (needs 20261226100000_credits_ledger).
--
-- Only for users on credits (private.credits_on); everybody else keeps the trial,
-- the membership and the two caps exactly as before.
--
--   start_turn   holds the price of a reply, for a retry too
--   finish_turn  charges it together with storing the reply; crisis help and a
--                reply that broke off halfway are free
--   fail_turn    gives the hold back
--   no credits   start_turn says so and stores the message; the chat function runs
--                the crisis check, then answers free or calls await_credits
--
-- There is no daily or monthly cap with credits. The limit per minute stays.
-- Lock order: message, usage_state, credit account.

-- begin_turn: as in 20261011100000_test_access, plus the credits branch. An account
-- with test access pays with credits too, so testers can run out of them.
create or replace function public.begin_turn(p_user uuid, p_message_ref uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  s        public.usage_state%rowtype;
  trial    int := private.config_int('trial.total_replies', 5);
  daycap   int := private.config_int('limits.daily_soft_cap', 30);
  monthcap int := private.config_int('limits.monthly_allowance', 400);
  permin   int := private.config_int('limits.rate_per_minute', 6);
  today    date := (now() at time zone 'Europe/Prague')::date;
  paid     boolean := private.is_paid(p_user);
  nocap    boolean := private.is_unlimited(p_user);
  degraded boolean := false;
  credits  boolean := private.credits_on(p_user);
  hold     jsonb;
begin
  insert into public.usage_state (user_id) values (p_user) on conflict do nothing;
  select * into s from public.usage_state where user_id = p_user for update;

  if s.day <> today then s.day := today; s.day_count := 0; end if;
  if s.month <> date_trunc('month', today)::date then
    s.month := date_trunc('month', today)::date; s.month_count := 0;
  end if;
  if now() - s.minute_window >= interval '1 minute' then
    s.minute_window := now(); s.minute_count := 0;
  end if;

  if s.minute_count >= permin then
    return jsonb_build_object('decision', 'rate_limited',
      'retryAfterSeconds', greatest(1, ceil(extract(epoch from (s.minute_window + interval '1 minute' - now())))::int));
  end if;

  if credits then
    -- One hold per message. Asked for again by every attempt: it joins an open
    -- hold and opens a new one after a failure. The attempt counts towards the
    -- minute limit even without credits, because the crisis check costs a call.
    hold := private.credit_hold(p_user, 'reply', 'reply:' || p_message_ref, private.config_int('credits.reply', 10));
    if (hold ->> 'ok')::boolean and not exists (
         select 1 from public.usage_ledger l where l.message_id = p_message_ref and l.kind = 'reply') then
      insert into public.usage_ledger (user_id, kind, message_id) values (p_user, 'reply', p_message_ref);
    end if;
    update public.usage_state set
      day = s.day, day_count = s.day_count + 1, month = s.month, month_count = s.month_count + 1,
      minute_window = s.minute_window, minute_count = s.minute_count + 1
    where user_id = p_user;
    return jsonb_build_object(
      'decision', case when (hold ->> 'ok')::boolean then 'allow' else 'no_credits' end,
      'paid', paid, 'trialRemaining', null,
      'available', hold -> 'available', 'needed', hold -> 'needed');
  end if;

  if not paid then
    if s.trial_used >= trial then
      return jsonb_build_object('decision', 'paywall', 'paid', false, 'trialRemaining', 0);
    end if;
    s.trial_used := s.trial_used + 1;
    insert into public.usage_ledger (user_id, kind, message_id) values (p_user, 'trial_reply', p_message_ref);
  else
    if s.day_count >= daycap and not nocap then
      return jsonb_build_object('decision', 'daily_cap', 'paid', true);
    end if;
    degraded := s.month_count >= monthcap and not nocap;
    insert into public.usage_ledger (user_id, kind, message_id)
    values (p_user, case when degraded then 'reply_degraded' else 'reply' end::public.usage_kind, p_message_ref);
  end if;

  update public.usage_state set
    trial_used = s.trial_used, day = s.day, day_count = s.day_count + 1,
    month = s.month, month_count = s.month_count + 1,
    minute_window = s.minute_window, minute_count = s.minute_count + 1
  where user_id = p_user;

  return jsonb_build_object(
    'decision', case when degraded then 'allow_degraded' else 'allow' end,
    'paid', paid,
    'trialRemaining', case when paid then null else trial - s.trial_used end);
end $$;

-- start_turn: as in 20261120100000_voice_input, plus credits. The message is now
-- deleted at a limit only when this very call created it.
create or replace function public.start_turn(
  p_user              uuid,
  p_client_msg_id     uuid,
  p_text              text,
  p_conversation_id   uuid default null,
  p_input_method      public.input_method default 'text',
  p_resume_message_id uuid default null,
  p_origin            public.conversation_origin default 'chat'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  dek        text;
  msg        public.messages%rowtype;
  reply      public.messages%rowtype;
  conv_id    uuid;
  gate       jsonb;
  decision   text;
  counted    boolean := false;
  is_new     boolean := false;
  credits    boolean := private.credits_on(p_user);
  -- Dictated messages may be longer (10 minutes of speech is about 9,000 characters).
  max_chars  int := case when p_input_method = 'voice'
                         then private.config_int('limits.voice_message_max_chars', 10000)
                         else private.config_int('limits.message_max_chars', 4000) end;
begin
  if p_user is null or p_client_msg_id is null then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;

  if not private.ai_allowed(p_user) then
    return jsonb_build_object('kind', 'limit', 'code', 'AI_PAUSED');
  end if;

  dek := private.user_dek(p_user);

  -- 1. Find the message this request is about: a held one to resume, one sent
  --    before with the same client id, or a new one.
  if p_resume_message_id is not null then
    select * into msg from public.messages
    where id = p_resume_message_id and user_id = p_user and role = 'user' for update;
    if not found then
      raise exception 'NOT_FOUND' using errcode = 'P0002';
    end if;
  else
    select * into msg from public.messages
    where user_id = p_user and client_msg_id = p_client_msg_id for update;
  end if;

  if msg.id is null then
    if p_text is null or char_length(btrim(p_text)) = 0 or char_length(p_text) > max_chars then
      raise exception 'INVALID_INPUT' using errcode = '22023';
    end if;

    if p_conversation_id is null then
      insert into public.conversations (user_id, origin) values (p_user, p_origin) returning id into conv_id;
    else
      select id into conv_id from public.conversations
      where id = p_conversation_id and user_id = p_user and cleared_at is null for update;
      if conv_id is null then
        raise exception 'NOT_FOUND' using errcode = 'P0002';
      end if;
    end if;

    insert into public.messages (conversation_id, user_id, role, content_enc, status, client_msg_id, input_method)
    values (conv_id, p_user, 'user', private.encrypt_with(dek, p_text), 'pending', p_client_msg_id,
            coalesce(p_input_method, 'text'))
    on conflict (user_id, client_msg_id) do nothing
    returning * into msg;

    if msg.id is null then
      -- A parallel request with the same client id won the insert. Treat this
      -- one as a retry of it.
      select * into msg from public.messages
      where user_id = p_user and client_msg_id = p_client_msg_id for update;
    else
      gate := public.begin_turn(p_user, msg.id);
      decision := gate ->> 'decision';
      counted := true;
      is_new := true;
    end if;
  end if;

  -- 2. Already answered: replay it.
  select * into reply from public.messages where reply_to = msg.id and role = 'assistant';
  if reply.id is not null then
    return jsonb_build_object(
      'kind', 'replay',
      'conversationId', msg.conversation_id,
      'userMessageId', msg.id,
      'assistantMessageId', reply.id,
      'mode', reply.mode,
      'reply', private.decrypt_with(dek, reply.content_enc),
      'trialRemaining', case when credits or private.is_paid(p_user) then null else private.trial_remaining(p_user) end);
  end if;

  -- 3. A held message (paywall earlier) goes through the gate again. With credits
  --    so does every retry: a failed attempt gave its hold back.
  if not counted and (credits or msg.status = 'awaiting_entitlement') then
    gate := public.begin_turn(p_user, msg.id);
    decision := gate ->> 'decision';
    counted := true;
  end if;

  if counted and decision in ('rate_limited', 'daily_cap') then
    if is_new then
      -- Not stored: the app keeps the text and can send it again later.
      delete from public.messages where id = msg.id;
      delete from public.conversations c
      where c.id = msg.conversation_id and c.exchange_count = 0
        and not exists (select 1 from public.messages m where m.conversation_id = c.id);
    end if;
    return jsonb_build_object('kind', 'limit',
      'code', case decision when 'rate_limited' then 'RATE_LIMITED' else 'DAILY_CAP' end,
      'retryAfterSeconds', gate -> 'retryAfterSeconds');
  end if;

  if counted and decision = 'paywall' then
    update public.messages set status = 'awaiting_entitlement' where id = msg.id;
    return jsonb_build_object('kind', 'limit', 'code', 'PAYWALL',
      'conversationId', msg.conversation_id, 'userMessageId', msg.id, 'trialRemaining', 0);
  end if;

  -- 4. Generate. A retry of our own failure is not counted again.
  --    noCredits: nothing is held. The chat function checks the message for a
  --    crisis first, then answers it free or calls await_credits.
  update public.messages set status = 'pending' where id = msg.id and status <> 'pending';
  update public.conversations set last_message_at = now() where id = msg.conversation_id;

  return jsonb_build_object(
    'kind', 'turn',
    'retry', not is_new,
    'noCredits', coalesce(decision = 'no_credits', false),
    'available', gate -> 'available',
    'needed', gate -> 'needed',
    'conversationId', msg.conversation_id,
    'userMessageId', msg.id,
    'degraded', coalesce(decision = 'allow_degraded', false)
                or (not counted and not credits and exists (select 1 from public.usage_ledger l
                                            where l.message_id = msg.id and l.kind = 'reply_degraded')),
    'paid', private.is_paid(p_user),
    'trialRemaining', case when credits or private.is_paid(p_user) then null else private.trial_remaining(p_user) end,
    'context', private.turn_context(p_user, dek, msg.conversation_id, msg.id));
end $$;

-- finish_turn: as in 20260929100200_chat_rpc, plus the charge.
create or replace function public.finish_turn(
  p_user            uuid,
  p_user_message_id uuid,
  p_reply           text,
  p_mode            public.response_mode,
  p_meta            jsonb default '{}',
  p_retrievals      jsonb default '[]',
  p_crisis_card     boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  dek      text;
  umsg     public.messages%rowtype;
  reply_id uuid;
  exchanges int;
  every    int := private.config_int('memory.summary_every', 10);
  charged  int := 0;
begin
  if p_reply is null or char_length(btrim(p_reply)) = 0 or char_length(p_reply) > 8000 then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;

  select * into umsg from public.messages
  where id = p_user_message_id and user_id = p_user and role = 'user' for update;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;

  dek := private.user_dek(p_user);

  insert into public.messages (conversation_id, user_id, role, content_enc, status, mode, reply_to)
  values (umsg.conversation_id, p_user, 'assistant', private.encrypt_with(dek, p_reply), 'complete', p_mode, umsg.id)
  on conflict (reply_to) where role = 'assistant' do nothing
  returning id into reply_id;

  if reply_id is null then
    -- Already stored by an earlier attempt.
    select id into reply_id from public.messages where reply_to = umsg.id and role = 'assistant';
    return jsonb_build_object('assistantMessageId', reply_id, 'duplicate', true);
  end if;

  update public.messages set status = 'complete' where id = umsg.id;

  insert into public.message_meta (
    message_id, user_id, model, mode, planner_how, understanding, tokens_in, tokens_cached, tokens_out,
    cost_eur, timings, hard_failures, retried, degraded, crisis_flag)
  values (
    reply_id, p_user, coalesce(p_meta ->> 'model', 'unknown'), p_mode, p_meta ->> 'plannerHow',
    coalesce(p_meta -> 'understanding', '{}'),
    (p_meta ->> 'tokensIn')::int, (p_meta ->> 'tokensCached')::int, (p_meta ->> 'tokensOut')::int,
    (p_meta ->> 'costEur')::numeric, coalesce(p_meta -> 'timings', '{}'),
    coalesce((select array_agg(x) from jsonb_array_elements_text(p_meta -> 'hardFailures') x), '{}'),
    coalesce((p_meta ->> 'retried')::boolean, false),
    coalesce((p_meta ->> 'degraded')::boolean, false),
    coalesce((p_meta ->> 'crisisFlag')::boolean, false));

  insert into public.message_retrievals (message_id, user_id, collection, item_id, score, slot)
  select reply_id, p_user, r ->> 'collection', r ->> 'itemId', (r ->> 'score')::real, (r ->> 'slot')::smallint
  from jsonb_array_elements(coalesce(p_retrievals, '[]')) r
  on conflict do nothing;

  if p_crisis_card then
    insert into public.messages (conversation_id, user_id, role, status, event_kind)
    values (umsg.conversation_id, p_user, 'event', 'complete', 'crisis_resources');
  end if;

  update public.conversations
  set exchange_count = exchange_count + 1, last_message_at = now()
  where id = umsg.conversation_id
  returning exchange_count into exchanges;

  if exchanges = 2 then
    insert into ops.jobs_queue (kind, user_id, payload)
    values ('title', p_user, jsonb_build_object('conversation_id', umsg.conversation_id))
    on conflict do nothing;
  end if;
  if exchanges % every = 0 then
    insert into ops.jobs_queue (kind, user_id, payload)
    values ('summary', p_user, jsonb_build_object('conversation_id', umsg.conversation_id, 'through_message_id', reply_id)),
           ('notes',   p_user, jsonb_build_object('conversation_id', umsg.conversation_id, 'through_message_id', reply_id))
    on conflict do nothing;
  end if;

  -- The charge belongs to this transaction: no reply without it, none without a
  -- reply. By the hold, not the switch, so a change of credits.access in between is
  -- safe. Crisis help and a reply that broke off halfway are free. Last, because
  -- the credit account is always the last row locked.
  if exists (select 1 from public.credit_holds h where h.user_id = p_user and h.key = 'reply:' || umsg.id) then
    if coalesce((p_meta ->> 'crisisFlag')::boolean, false) or coalesce((p_meta ->> 'interrupted')::boolean, false) then
      perform private.credit_release(p_user, 'reply:' || umsg.id);
    else
      charged := private.credit_settle(p_user, 'reply:' || umsg.id);
    end if;
  end if;

  return jsonb_build_object('assistantMessageId', reply_id, 'exchangeCount', exchanges, 'charged', charged,
    'available', (select a.balance - a.held from public.credit_accounts a where a.user_id = p_user));
end $$;

-- fail_turn: our side failed. The message stays, marked failed, and its credits
-- are given back; retrying with the same client id holds them again.
create or replace function public.fail_turn(p_user uuid, p_user_message_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.messages set status = 'failed'
  where id = p_user_message_id and user_id = p_user and role = 'user' and status = 'pending';
  if exists (select 1 from public.credit_holds h
             where h.user_id = p_user and h.key = 'reply:' || p_user_message_id and h.status = 'held') then
    perform private.credit_release(p_user, 'reply:' || p_user_message_id);
  end if;
end $$;

-- No credits and no crisis: the message waits, like one held at the paywall, and is
-- answered after a purchase (resumeMessageId).
create or replace function public.await_credits(p_user uuid, p_user_message_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.messages set status = 'awaiting_entitlement'
  where id = p_user_message_id and user_id = p_user and role = 'user' and status in ('pending', 'failed')
$$;
revoke all on function public.await_credits(uuid, uuid) from public, anon, authenticated;
grant execute on function public.await_credits(uuid, uuid) to service_role;

-- A card reading and a shared journal entry are answered by an ordinary chat turn.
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
  -- With credits the conversation opens and its first message meets the gate, after the crisis check.
  if not private.credits_on(uid) and not private.is_paid(uid) and private.trial_remaining(uid) <= 0 then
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

create or replace function public.journal_share(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid      uuid := private.require_uid();
  dek      text;
  e        public.journal_entries%rowtype;
  conv_id  uuid;
  wait     int;
  midnight timestamptz := private.prague_today()::timestamp at time zone 'Europe/Prague';
begin
  wait := private.journal_rate(uid, 'write');
  if wait > 0 then
    return private.journal_limit('RATE_LIMITED', wait);
  end if;

  select * into e from public.journal_entries
  where id = p_id and user_id = uid and deleted_at is null for update;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;

  -- Consent first, then the right to a reply: sharing is AI use, so it is
  -- not available past the paywall.
  if not private.ai_allowed(uid) then
    return private.journal_limit('AI_PAUSED');
  end if;
  -- With credits the conversation opens and its first message meets the gate, after the crisis check.
  if not private.credits_on(uid) and not private.is_paid(uid) and private.trial_remaining(uid) <= 0 then
    return private.journal_limit('PAYWALL');
  end if;
  dek := private.user_dek(uid);

  -- Already shared and its conversation still carries the entry: go back to it.
  if e.shared_with_ai then
    select c.id into conv_id from public.conversations c
    where c.journal_entry_id = e.id and c.user_id = uid and c.cleared_at is null
      and c.origin = 'journal_share'
      and c.exchange_count < private.config_int('journal.share_inject_exchanges', 10)
    order by c.started_at desc limit 1;
    if conv_id is not null then
      return jsonb_build_object('kind', 'ok', 'entry', private.journal_full(dek, e), 'conversationId', conv_id);
    end if;
  end if;

  if (select count(*) from public.conversations c
      where c.user_id = uid and c.origin = 'journal_share' and c.started_at >= midnight)
     >= private.config_int('journal.shares_per_day', 20) then
    return private.journal_limit('RATE_LIMITED',
      greatest(1, ceil(extract(epoch from (midnight + interval '1 day' - now())))::int));
  end if;

  if not e.shared_with_ai then
    -- clock_timestamp(), like updated_at: the sweep compares it with job times.
    update public.journal_entries set shared_with_ai = true, shared_at = clock_timestamp()
    where id = e.id returning * into e;
  end if;

  insert into public.conversations (user_id, origin, journal_entry_id)
  values (uid, 'journal_share', e.id) returning id into conv_id;
  insert into public.messages (conversation_id, user_id, role, status, event_kind, event_ref)
  values (conv_id, uid, 'event', 'complete', 'journal_shared', e.id);

  return jsonb_build_object('kind', 'ok', 'entry', private.journal_full(dek, e), 'conversationId', conv_id);
end $$;

-- Her words when the credits run out. DRAFT until Claudia approves.
update public.app_config
set value = value || jsonb_build_object('NO_CREDITS',
      'Na další odpověď už nemáš dost kreditů. Tvoje zpráva tu na mě počká. Až si kredity dobiješ, odpovím ti.'),
    updated_at = now()
where key = 'chat.limit_messages' and not value ? 'NO_CREDITS';

-- Version D for everyone (Claudia, 22 Dec 2026). A user's own entry still wins.
update public.app_config
set value = coalesce(value, '{}'::jsonb) || '{"default": "D"}'::jsonb,
    description = 'CLAUDIA AI version: {"default": "D", "<user uuid>": "A"|"B"|"C"|"D"}. No default and not listed = A.',
    updated_at = now()
where key = 'chat.variants' and not coalesce(value, '{}'::jsonb) ? 'default';
