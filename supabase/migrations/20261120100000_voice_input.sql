-- Voice input (dictation) in the CLAUDIA AI chat. Plan: docs/voice/VOICE_INPUT_PLAN.md.
--
-- The app records an m4a, uploads it to the private bucket stt-temp into the
-- user's own folder, and calls the stt Edge Function, which transcribes it,
-- deletes it, and returns the text into the input box. The user checks the text
-- and sends it; dictation never sends on its own. Audio is never kept.
--
-- Here: the bucket and its upload rule, the settings, who may dictate
-- (stt_available, for the app), the checks and the usage row for the function
-- (stt_begin, stt_log), and a longer message limit for dictated messages.

-- Settings ----------------------------------------------------------------------------

insert into public.app_config (key, value, description, public) values
  ('stt.access',                      '"testers"', 'Who can dictate: off, testers or all',                           false),
  ('model.stt',                       '"gpt-transcribe"', 'Speech to text model (OpenAI)',                         false),
  ('stt.languages',                   '["cs"]',    'Languages the speech is expected in (ISO 639-1)',             false),
  ('limits.stt_max_seconds',          '600',       'Longest single voice message, in seconds',                     true),
  ('limits.stt_daily_seconds',        '3600',      'Dictation seconds per user per day (Prague); test accounts are exempt', false),
  ('limits.stt_per_minute',           '4',         'Voice messages per minute per user',                           false),
  ('limits.voice_message_max_chars',  '10000',     'Longest dictated message (typed ones keep limits.message_max_chars)', true)
on conflict (key) do nothing;

-- Bucket: private, upload into your own folder only ---------------------------------
-- No select, update or delete for users: only the stt function (service role)
-- reads and deletes, so nobody can list or replay anyone's audio.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('stt-temp', 'stt-temp', false, 10485760,
        array['audio/m4a', 'audio/x-m4a', 'audio/mp4', 'audio/aac', 'audio/mpeg', 'audio/wav'])
on conflict (id) do nothing;

drop policy if exists stt_upload_own_folder on storage.objects;
create policy stt_upload_own_folder on storage.objects
  for insert to authenticated
  with check (bucket_id = 'stt-temp' and (storage.foldername(name))[1] = auth.uid()::text);

-- Who may dictate -----------------------------------------------------------------------

create or replace function private.stt_allowed(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case coalesce((select value #>> '{}' from public.app_config where key = 'stt.access'), 'off')
           when 'all' then true
           when 'testers' then private.is_tester(p_user)
           else false end
$$;
revoke all on function private.stt_allowed(uuid) from public, anon, authenticated;

-- For the app: does the mic button record, or show "Připravujeme"?
create or replace function public.stt_available()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$ select auth.uid() is not null and private.stt_allowed(auth.uid()) $$;
revoke all on function public.stt_available() from public, anon;
grant execute on function public.stt_available() to authenticated;

-- For the stt function, before it calls the provider ------------------------------------
-- Returns {"ok": true, ...settings} or {"ok": false, "code": ...}.

create or replace function public.stt_begin(p_user uuid, p_seconds int)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  max_s   int := private.config_int('limits.stt_max_seconds', 600);
  daily   int := private.config_int('limits.stt_daily_seconds', 3600);
  permin  int := private.config_int('limits.stt_per_minute', 4);
  today   date := (now() at time zone 'Europe/Prague')::date;
  used    int;
  recent  int;
begin
  if p_user is null or p_seconds is null or p_seconds < 0 then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  if not private.stt_allowed(p_user) then
    return jsonb_build_object('ok', false, 'code', 'NOT_AVAILABLE');
  end if;
  if not private.ai_allowed(p_user) then
    return jsonb_build_object('ok', false, 'code', 'AI_PAUSED');
  end if;
  if p_seconds > max_s + 5 then   -- a few seconds of slack for the phone's own timer
    return jsonb_build_object('ok', false, 'code', 'TOO_LONG', 'maxSeconds', max_s);
  end if;
  select count(*) into recent from public.usage_ledger
  where user_id = p_user and kind = 'stt' and created_at > now() - interval '1 minute';
  if recent >= permin then
    return jsonb_build_object('ok', false, 'code', 'RATE_LIMITED', 'retryAfterSeconds', 60);
  end if;
  if not private.is_unlimited(p_user) then
    select coalesce(sum(quantity), 0) into used from public.usage_ledger
    where user_id = p_user and kind = 'stt'
      and created_at >= (today::timestamp at time zone 'Europe/Prague');
    if used + p_seconds > daily then
      return jsonb_build_object('ok', false, 'code', 'DAILY_LIMIT');
    end if;
  end if;
  return jsonb_build_object(
    'ok', true,
    'model', coalesce((select value #>> '{}' from public.app_config where key = 'model.stt'), 'gpt-transcribe'),
    'languages', coalesce((select value from public.app_config where key = 'stt.languages'), '["cs"]'::jsonb),
    'keywords', coalesce((select jsonb_agg(c.name order by c.position) from public.cards c where c.status = 'published'), '[]'::jsonb),
    -- model.prices {"<model>": {"perMinute": <EUR>}}; null until the price is entered.
    'perMinuteEur', (select (value -> (select value #>> '{}' from public.app_config where key = 'model.stt') ->> 'perMinute')::numeric
                     from public.app_config where key = 'model.prices')
  );
end $$;
revoke all on function public.stt_begin(uuid, int) from public, anon, authenticated;
grant execute on function public.stt_begin(uuid, int) to service_role;

-- After a successful transcription: the seconds, never the audio or the text.
create or replace function public.stt_log(p_user uuid, p_seconds int)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.usage_ledger (user_id, kind, quantity) values (p_user, 'stt', greatest(coalesce(p_seconds, 0), 1))
$$;
revoke all on function public.stt_log(uuid, int) from public, anon, authenticated;
grant execute on function public.stt_log(uuid, int) to service_role;

-- start_turn: a longer limit for dictated messages --------------------------------------
-- Unchanged from 20260929100200_chat_rpc.sql except max_chars.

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
      'trialRemaining', case when private.is_paid(p_user) then null else private.trial_remaining(p_user) end);
  end if;

  -- 3. A held message (paywall earlier) goes through the gate again.
  if not counted and msg.status = 'awaiting_entitlement' then
    gate := public.begin_turn(p_user, msg.id);
    decision := gate ->> 'decision';
    counted := true;
  end if;

  if counted and decision in ('rate_limited', 'daily_cap') then
    if msg.status = 'pending' then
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
  update public.messages set status = 'pending' where id = msg.id and status <> 'pending';
  update public.conversations set last_message_at = now() where id = msg.conversation_id;

  return jsonb_build_object(
    'kind', 'turn',
    'retry', not counted,
    'conversationId', msg.conversation_id,
    'userMessageId', msg.id,
    'degraded', coalesce(decision = 'allow_degraded', false)
                or (not counted and exists (select 1 from public.usage_ledger l
                                            where l.message_id = msg.id and l.kind = 'reply_degraded')),
    'paid', private.is_paid(p_user),
    'trialRemaining', case when private.is_paid(p_user) then null else private.trial_remaining(p_user) end,
    'context', private.turn_context(p_user, dek, msg.conversation_id, msg.id));
end $$;
