-- AI credits, part 3: voice replies (needs 20261227100000_credits_chat).
--
-- Only for users on credits; everybody else keeps the membership and the daily limit.
--   price    credits.voice per started credits.voice_block_chars characters of the answer
--   free     a replay, an answer already paid for once, crisis help, a failure
--   charged  when the finished file is stored (tts_finish); a failure gives the hold back
-- There is no daily limit with credits. The limit per minute stays.
-- Lock order: tts_audio, credit account.

-- What reading this answer aloud costs, before any hold: 0 for crisis help. The length
-- is counted here and never by the phone, which counts some characters differently.
create or replace function private.voice_price(p_message_id uuid, p_chars int)
returns int
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when coalesce(p_chars, 0) <= 0 then 0
    when exists (select 1 from public.message_meta m where m.message_id = p_message_id and m.crisis_flag) then 0
    else private.config_int('credits.voice', 10)
         * ceil(p_chars::numeric / greatest(private.config_int('credits.voice_block_chars', 300), 1))::int
  end
$$;
revoke all on function private.voice_price(uuid, int) from public, anon, authenticated;

-- With credits nobody needs a membership to listen: tts_begin asks for the credits, and
-- an answer that is paid for plays even with none left.
create or replace function private.tts_allowed(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case coalesce((select value #>> '{}' from public.app_config where key = 'tts.access'), 'off')
           when 'all' then true
           when 'testers' then private.is_tester(p_user)
           else false end
     and (private.credits_on(p_user) or private.is_paid(p_user) or private.is_unlimited(p_user) or private.is_tester(p_user))
$$;

-- tts_begin: as in 20261208100000_voice_replies, plus credits.
create or replace function public.tts_begin(p_user uuid, p_message_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  max_chars int := private.config_int('limits.tts_max_chars', 6000);
  daily     int := private.config_int('limits.tts_daily_chars', 8000);
  permin    int := private.config_int('limits.tts_per_minute', 6);
  today     date := (now() at time zone 'Europe/Prague')::date;
  v_voice   text := (select value #>> '{}' from public.app_config where key = 'tts.voice_id');
  v_model   text := coalesce((select value #>> '{}' from public.app_config where key = 'model.tts'), 'eleven_multilingual_v2');
  v_version int  := private.config_int('tts.settings_version', 1);
  msg       public.messages%rowtype;
  job       public.tts_audio%rowtype;
  body      text;
  used      int;
  recent    int;
  ledger    bigint;
  credits   boolean := private.credits_on(p_user);
  price     int := 0;
  hold      jsonb;
begin
  if p_user is null or p_message_id is null then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  if not private.tts_allowed(p_user) or v_voice is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_AVAILABLE');
  end if;
  if not private.ai_allowed(p_user) then
    return jsonb_build_object('ok', false, 'code', 'AI_PAUSED');
  end if;

  select m.* into msg from public.messages m
  join public.conversations c on c.id = m.conversation_id
  where m.id = p_message_id and m.user_id = p_user and m.role = 'assistant'
    and m.status = 'complete' and c.cleared_at is null;
  if msg.id is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  end if;

  -- One request at a time per answer: a second tap or phone waits here, then joins.
  perform pg_advisory_xact_lock(hashtextextended('tts:' || p_message_id::text, 0));

  select * into job from public.tts_audio
  where message_id = p_message_id and voice_id = v_voice and model = v_model and settings_version = v_version
  for update;

  if job.status = 'ready' and job.storage_path is not null then
    return jsonb_build_object('ok', true, 'saved', job.storage_path);
  end if;
  if job.status = 'generating' and job.updated_at > now() - interval '3 minutes' then
    return jsonb_build_object('ok', true, 'job', job.id, 'parts', job.parts_total, 'isNew', false);
  end if;

  body := private.decrypt_with(private.user_dek(p_user), msg.content_enc);
  if body is null or char_length(btrim(body)) = 0 then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  end if;
  if char_length(body) > max_chars then
    return jsonb_build_object('ok', false, 'code', 'TOO_LONG', 'maxChars', max_chars);
  end if;

  select count(*) into recent from public.usage_ledger
  where user_id = p_user and kind = 'tts' and created_at > now() - interval '1 minute';
  if recent >= permin then
    return jsonb_build_object('ok', false, 'code', 'RATE_LIMITED', 'retryAfterSeconds', 60);
  end if;
  if credits then
    -- Held for this answer, whatever the voice or the settings: once it has been paid
    -- for, making it again (the saved file is deleted after tts.cache_days) is free.
    price := private.voice_price(p_message_id, char_length(body));
    if price > 0 then
      hold := private.credit_hold(p_user, 'voice', 'voice:' || p_message_id, price);
      if not (hold ->> 'ok')::boolean then
        return hold;   -- {"ok": false, "code": "NO_CREDITS", "available", "needed"}
      end if;
    end if;
  elsif not private.is_unlimited(p_user) then
    select coalesce(sum(quantity), 0) into used from public.usage_ledger
    where user_id = p_user and kind = 'tts'
      and created_at >= (today::timestamp at time zone 'Europe/Prague');
    if used + char_length(body) > daily then
      return jsonb_build_object('ok', false, 'code', 'DAILY_LIMIT');
    end if;
  end if;

  insert into public.usage_ledger (user_id, kind, message_id, quantity)
  values (p_user, 'tts', p_message_id, char_length(body))
  returning id into ledger;

  if job.id is null then
    insert into public.tts_audio (user_id, message_id, voice_id, model, settings_version, chars, ledger_id)
    values (p_user, p_message_id, v_voice, v_model, v_version, char_length(body), ledger)
    returning * into job;
  else
    -- A failed or stuck job: start again. Old part files are overwritten part by part,
    -- and parts_ready = 0 means none of them is served before it is rewritten.
    update public.tts_audio
    set status = 'generating', parts_total = null, parts_ready = 0, chars = char_length(body),
        ledger_id = ledger, storage_path = null, bytes = null, ai_marked = false,
        updated_at = now(), ready_at = null
    where id = job.id
    returning * into job;
  end if;

  return jsonb_build_object(
    'ok', true,
    'job', job.id,
    'isNew', true,
    'text', body,
    'mode', coalesce((select value #>> '{}' from public.app_config where key = 'tts.mode'), 'parts'),
    'voiceId', v_voice,
    'model', v_model,
    'voiceSettings', (select value from public.app_config where key = 'tts.voice_settings'),
    'replacements', coalesce((select value from public.app_config where key = 'tts.replacements'), '{}'::jsonb),
    -- model.prices {"<model>": {"perKChars": <EUR per 1,000 characters>}}; null until entered.
    'perKCharsEur', (select (value -> v_model ->> 'perKChars')::numeric from public.app_config where key = 'model.prices')
  );
end $$;

-- tts_finish: as in 20261208100000_voice_replies, plus the charge.
create or replace function public.tts_finish(p_job uuid, p_ok boolean, p_path text, p_bytes int, p_ai_marked boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  ledger bigint;
  j      public.tts_audio%rowtype;
begin
  if p_ok then
    update public.tts_audio
    set status = 'ready', storage_path = p_path, bytes = p_bytes, ai_marked = coalesce(p_ai_marked, false),
        parts_ready = coalesce(parts_total, parts_ready), updated_at = now(), ready_at = now()
    where id = p_job and status = 'generating'
    returning * into j;
    -- Charged in the transaction that stores the file. By the hold, not the switch.
    if j.id is not null and exists (
         select 1 from public.credit_holds h where h.user_id = j.user_id and h.key = 'voice:' || j.message_id) then
      perform private.credit_settle(j.user_id, 'voice:' || j.message_id);
    end if;
  else
    update public.tts_audio set status = 'failed', updated_at = now()
    where id = p_job and status = 'generating'
    returning * into j;
    ledger := j.ledger_id;
    if ledger is not null then
      delete from public.usage_ledger where id = ledger;
      update public.tts_audio set ledger_id = null where id = p_job;
    end if;
    if exists (select 1 from public.credit_holds h
               where h.user_id = j.user_id and h.key = 'voice:' || j.message_id and h.status = 'held') then
      perform private.credit_release(j.user_id, 'voice:' || j.message_id);
    end if;
  end if;
end $$;

create or replace function ops.tts_sweep()
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  j       uuid;
  stuck   uuid[];
  waiting int;
begin
  -- Every stuck row is locked before the first credit account, and the accounts come in
  -- order, so this cannot deadlock with tts_begin or ops.credit_sweep.
  select array_agg(x.id order by x.user_id, x.id) into stuck
  from (select id, user_id from public.tts_audio
        where status = 'generating' and updated_at < now() - interval '3 minutes'
        for update skip locked) x;
  foreach j in array coalesce(stuck, '{}') loop
    perform public.tts_finish(j, false, null, null, false);
  end loop;

  insert into ops.tts_storage_trash (path)
  select private.tts_part_path(a.user_id, a.id, i)
  from public.tts_audio a, generate_series(0, coalesce(a.parts_total, 0) - 1) i
  where a.status in ('ready', 'failed') and not a.parts_cleaned and a.updated_at < now() - interval '10 minutes'
  on conflict do nothing;
  update public.tts_audio set parts_cleaned = true
  where status in ('ready', 'failed') and not parts_cleaned and updated_at < now() - interval '10 minutes';

  delete from public.tts_audio
  where created_at < now() - make_interval(days => private.config_int('tts.cache_days', 90));

  select (select count(*) from ops.tts_storage_trash where attempts < 20)
       + (select count(*) from ops.tts_history_pending where attempts < 20) into waiting;
  return waiting;
end $$;

-- For the app: what listening costs, shown before the tap. {"<message id>": credits} for
-- the caller's own finished answers, 0 = free. Empty while the caller is not on credits.
create or replace function public.voice_prices(p_message_ids uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  uid uuid := private.require_uid();
  dek text;
begin
  if not private.credits_on(uid) or not private.tts_allowed(uid) then
    return '{}'::jsonb;
  end if;
  if coalesce(cardinality(p_message_ids), 0) > 100 then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  dek := private.user_dek(uid);
  return coalesce((
    select jsonb_object_agg(m.id, case
        when exists (select 1 from public.credit_ledger l where l.user_id = uid and l.key = 'voice:' || m.id)
          or exists (select 1 from public.tts_audio a where a.message_id = m.id and a.status = 'ready'
                       and a.voice_id = (select value #>> '{}' from public.app_config where key = 'tts.voice_id')
                       and a.model = coalesce((select value #>> '{}' from public.app_config where key = 'model.tts'), 'eleven_multilingual_v2')
                       and a.settings_version = private.config_int('tts.settings_version', 1))
        then 0
        else private.voice_price(m.id, char_length(private.decrypt_with(dek, m.content_enc))) end)
    from public.messages m
    join public.conversations c on c.id = m.conversation_id and c.cleared_at is null
    where m.id = any (p_message_ids) and m.user_id = uid and m.role = 'assistant' and m.status = 'complete'), '{}'::jsonb);
end $$;
revoke all on function public.voice_prices(uuid[]) from public, anon;
grant execute on function public.voice_prices(uuid[]) to authenticated;
