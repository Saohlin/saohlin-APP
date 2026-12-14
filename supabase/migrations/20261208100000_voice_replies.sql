-- Voice replies: CLAUDIA AI's answer read aloud in Claudia's cloned voice (ElevenLabs).
-- Plan: docs/voice/VOICE_REPLIES.md (version 3.1).
--
-- The user taps "Poslechnout" under a finished answer. The tts Edge Function checks
-- it here (tts_begin: only the caller's own finished answer, membership, allowance),
-- splits the text into parts and makes them one by one in the background. The phone
-- asks which parts are ready (tts_state), downloads each part (tts-part function) and
-- plays them in order. When all parts are made, the function joins them into one
-- file, saved in the private bucket tts-audio, so a replay costs nothing.
--
-- Nothing here holds the text or the audio: tts_audio has only ids, counts and the
-- storage path; usage_ledger has the number of characters.
--
-- Here: the settings; who may listen (tts_available, for the app); the job table;
-- the bucket; the functions for the tts / tts-part functions; deleting audio files
-- (a trash queue the cleanup empties through the Storage API); ElevenLabs history
-- items that could not be deleted at once; the sweep; log_ai_calls with a provider.

-- Settings ----------------------------------------------------------------------------
-- Voice, model and pronunciations change here without a deploy or an app build.

insert into public.app_config (key, value, description, public) values
  ('tts.access',              '"testers"',                'Who can listen to replies: off, testers or all',                        false),
  ('tts.mode',                '"parts"',                  'parts (first sentences first, fast start) or whole (one file, fallback)', false),
  ('tts.voice_id',            '"0v8zEuojABvcIjPuLSbn"',   'ElevenLabs voice (CLAUDIA AI test = quick clone; swap for the professional clone)', false),
  ('model.tts',               '"eleven_multilingual_v2"', 'ElevenLabs model: eleven_multilingual_v2, eleven_flash_v2_5 or eleven_v4', false),
  ('tts.voice_settings',      'null',                     'Optional ElevenLabs voice_settings object (stability, similarity_boost, ...)', false),
  ('tts.settings_version',    '1',                        'Raise by 1 after changing voice settings or pronunciations, so new audio is made', false),
  ('tts.replacements',        '{}',                       'Words spoken differently from how they are written, e.g. {"CLAUDIA AI": "Klaudia Ej Aj"}', false),
  ('tts.cache_days',          '90',                       'Saved audio older than this many days is deleted',                      false),
  ('limits.tts_max_chars',    '6000',                     'Longest reply that can be read aloud, in characters',                    true),
  ('limits.tts_daily_chars',  '8000',                     'Characters read aloud per user per day (Prague), about 10 minutes; test accounts are exempt', false),
  ('limits.tts_per_minute',   '6',                        'New replies read aloud per minute per user (replays do not count)',     false)
on conflict (key) do nothing;

-- One row per answer per voice: the job while it is made, then the saved file ---------

create table public.tts_audio (
  id               uuid primary key default gen_random_uuid(),   -- the job id the phone uses
  user_id          uuid not null references auth.users (id) on delete cascade,
  message_id       uuid not null references public.messages (id) on delete cascade,
  voice_id         text not null,
  model            text not null,
  settings_version int not null,
  status           text not null default 'generating' check (status in ('generating', 'ready', 'failed')),
  parts_total      int check (parts_total between 1 and 100),
  parts_ready      int not null default 0 check (parts_ready >= 0),
  parts_cleaned    boolean not null default false,               -- part files moved to the trash
  chars            int not null default 0,
  ledger_id        bigint,                                       -- the usage row, removed again on failure
  storage_path     text,                                         -- the joined file, once ready
  bytes            int,
  ai_marked        boolean not null default false,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  ready_at         timestamptz,
  unique (message_id, voice_id, model, settings_version)
);
alter table public.tts_audio enable row level security;   -- no policies: only the functions read it
create index tts_audio_user_idx on public.tts_audio (user_id, created_at desc);
create index tts_audio_sweep_idx on public.tts_audio (status, updated_at);
revoke all on public.tts_audio from anon, authenticated;

-- Bucket: private, no policies at all. Only the functions (service role) read and write.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('tts-audio', 'tts-audio', false, 10485760, array['audio/mpeg'])
on conflict (id) do nothing;

create or replace function private.tts_part_path(p_user uuid, p_job uuid, p_i int)
returns text language sql immutable set search_path = '' as
$$ select p_user::text || '/parts/' || p_job::text || '/' || p_i::text || '.mp3' $$;
revoke all on function private.tts_part_path(uuid, uuid, int) from public, anon, authenticated;

-- Files to delete. Storage files must be removed through the Storage API (deleting
-- rows of storage.objects would leave the file behind), so the database only queues
-- the paths and the cleanup (tts function, cleanup call) removes them.

create table ops.tts_storage_trash (
  path       text primary key,
  created_at timestamptz not null default now(),
  attempts   int not null default 0
);
alter table ops.tts_storage_trash enable row level security;
revoke all on ops.tts_storage_trash from anon, authenticated;

create or replace function private.tts_audio_deleted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.storage_path is not null then
    insert into ops.tts_storage_trash (path) values (old.storage_path) on conflict do nothing;
  end if;
  if not old.parts_cleaned and coalesce(old.parts_total, 0) > 0 then
    insert into ops.tts_storage_trash (path)
    select private.tts_part_path(old.user_id, old.id, i) from generate_series(0, old.parts_total - 1) i
    on conflict do nothing;
  end if;
  return old;
end $$;
revoke all on function private.tts_audio_deleted() from public, anon, authenticated;

create trigger tts_audio_deleted after delete on public.tts_audio
  for each row execute function private.tts_audio_deleted();

-- ElevenLabs history items whose immediate delete failed; retried by the cleanup.
-- Only these ids are ever deleted, never anything else in Claudia's history.

create table ops.tts_history_pending (
  history_item_id text primary key check (history_item_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  created_at      timestamptz not null default now(),
  attempts        int not null default 0
);
alter table ops.tts_history_pending enable row level security;
revoke all on ops.tts_history_pending from anon, authenticated;

-- Who may listen ------------------------------------------------------------------------
-- A paying member (or a test account), and the feature switched on for them.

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
     and (private.is_paid(p_user) or private.is_unlimited(p_user) or private.is_tester(p_user))
$$;
revoke all on function private.tts_allowed(uuid) from public, anon, authenticated;

-- For the app: does the speaker play, or show "Připravujeme"?
create or replace function public.tts_available()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$ select auth.uid() is not null and private.tts_allowed(auth.uid()) $$;
revoke all on function public.tts_available() from public, anon;
grant execute on function public.tts_available() to authenticated;

-- tts_begin: every check, then a saved file, a job already running, or a new job ----------
-- Returns one of
--   {"ok": true, "saved": "<storage path>"}                       replay, nothing counted
--   {"ok": true, "job": id, "parts": n|null, "isNew": false}      someone is making it right now
--   {"ok": true, "job": id, "isNew": true, "text": ..., settings}  make it (characters counted)
--   {"ok": false, "code": ...}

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
  if not private.is_unlimited(p_user) then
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
revoke all on function public.tts_begin(uuid, uuid) from public, anon, authenticated;
grant execute on function public.tts_begin(uuid, uuid) to service_role;

-- Progress of a job, written by the tts function while it makes the parts ---------------

create or replace function public.tts_set_parts(p_job uuid, p_parts int)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.tts_audio set parts_total = p_parts, updated_at = now()
  where id = p_job and status = 'generating'
$$;
revoke all on function public.tts_set_parts(uuid, int) from public, anon, authenticated;
grant execute on function public.tts_set_parts(uuid, int) to service_role;

create or replace function public.tts_part_done(p_job uuid, p_index int)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.tts_audio set parts_ready = greatest(parts_ready, p_index + 1), updated_at = now()
  where id = p_job and status = 'generating' and p_index < coalesce(parts_total, 0)
$$;
revoke all on function public.tts_part_done(uuid, int) from public, anon, authenticated;
grant execute on function public.tts_part_done(uuid, int) to service_role;

-- ok: the joined file is saved. Not ok: failed, and the characters are given back.
create or replace function public.tts_finish(p_job uuid, p_ok boolean, p_path text, p_bytes int, p_ai_marked boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  ledger bigint;
begin
  if p_ok then
    update public.tts_audio
    set status = 'ready', storage_path = p_path, bytes = p_bytes, ai_marked = coalesce(p_ai_marked, false),
        parts_ready = coalesce(parts_total, parts_ready), updated_at = now(), ready_at = now()
    where id = p_job and status = 'generating';
  else
    update public.tts_audio set status = 'failed', updated_at = now()
    where id = p_job and status = 'generating'
    returning ledger_id into ledger;
    if ledger is not null then
      delete from public.usage_ledger where id = ledger;
      update public.tts_audio set ledger_id = null where id = p_job;
    end if;
  end if;
end $$;
revoke all on function public.tts_finish(uuid, boolean, text, int, boolean) from public, anon, authenticated;
grant execute on function public.tts_finish(uuid, boolean, text, int, boolean) to service_role;

-- For tts (status) and tts-part: the caller's own job only. null = not theirs / unknown.
create or replace function public.tts_state(p_user uuid, p_job uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('status', status, 'partsReady', parts_ready, 'partsTotal', parts_total,
                            'saved', case when status = 'ready' then storage_path end)
  from public.tts_audio where id = p_job and user_id = p_user
$$;
revoke all on function public.tts_state(uuid, uuid) from public, anon, authenticated;
grant execute on function public.tts_state(uuid, uuid) to service_role;

-- Cleanup: the trash and the history ids, for the function that talks to the APIs -------

create or replace function public.tts_history_failed(p_history_item_id text)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into ops.tts_history_pending (history_item_id) values (p_history_item_id) on conflict do nothing
$$;
revoke all on function public.tts_history_failed(text) from public, anon, authenticated;
grant execute on function public.tts_history_failed(text) to service_role;

-- Up to p_limit of each; counts an attempt, so a path that keeps failing is visible.
create or replace function public.tts_cleanup_take(p_limit int default 100)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  paths   jsonb;
  history jsonb;
begin
  with t as (
    update ops.tts_storage_trash set attempts = attempts + 1
    where path in (select path from ops.tts_storage_trash where attempts < 20 order by created_at limit p_limit)
    returning path)
  select coalesce(jsonb_agg(path), '[]') into paths from t;
  with h as (
    update ops.tts_history_pending set attempts = attempts + 1
    where history_item_id in (select history_item_id from ops.tts_history_pending where attempts < 20
                              order by created_at limit p_limit)
    returning history_item_id)
  select coalesce(jsonb_agg(history_item_id), '[]') into history from h;
  return jsonb_build_object('paths', paths, 'history', history);
end $$;
revoke all on function public.tts_cleanup_take(int) from public, anon, authenticated;
grant execute on function public.tts_cleanup_take(int) to service_role;

create or replace function public.tts_cleanup_done(p_paths text[], p_history text[])
returns void
language sql
security definer
set search_path = ''
as $$
  delete from ops.tts_storage_trash where path = any (coalesce(p_paths, '{}'));
  delete from ops.tts_history_pending where history_item_id = any (coalesce(p_history, '{}'));
$$;
revoke all on function public.tts_cleanup_done(text[], text[]) from public, anon, authenticated;
grant execute on function public.tts_cleanup_done(text[], text[]) to service_role;

-- The sweep (every 10 minutes) ----------------------------------------------------------
-- 1. A job with no progress for 3 minutes (worker died): failed, characters given back.
-- 2. Part files of finished jobs, 10 minutes on (a second phone may still download): trash.
-- 3. Saved audio older than tts.cache_days: row deleted, the trigger queues the file.
-- Returns how many files wait in the trash and history ids wait for a retry.

create or replace function ops.tts_sweep()
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  j       record;
  waiting int;
begin
  for j in select id from public.tts_audio
           where status = 'generating' and updated_at < now() - interval '3 minutes' loop
    perform public.tts_finish(j.id, false, null, null, false);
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
revoke all on function ops.tts_sweep() from public, anon, authenticated;

-- Every 10 minutes: the sweep, then, if anything waits, wake the jobs function to remove
-- it (the Storage API and ElevenLabs are reached from there). Same Vault secrets as the
-- memory jobs (20261003100100_memory_cron.sql); without them nothing is called.
create or replace function ops.tts_tick()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  url    text;
  secret text;
begin
  if ops.tts_sweep() = 0 or to_regnamespace('net') is null then return; end if;
  select decrypted_secret into url    from vault.decrypted_secrets where name = 'jobs_function_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'jobs_secret';
  if url is null or secret is null then return; end if;
  begin
    execute 'select net.http_post(url := $1, headers := $2, body := $3, timeout_milliseconds := 5000)'
      using url, jsonb_build_object('Content-Type', 'application/json', 'x-jobs-secret', secret),
            '{"task":"tts_cleanup"}'::jsonb;
  exception when others then
    raise warning 'tts_tick: kick failed (%)', sqlstate;
  end;
end $$;
revoke all on function ops.tts_tick() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron')
     and exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'saohlin-tts-tick';
    perform cron.schedule('saohlin-tts-tick', '*/10 * * * *', 'select ops.tts_tick()');
  else
    raise notice 'pg_cron not available: the tts sweep is not scheduled here';
  end if;
end $$;

-- log_ai_calls: an optional provider per call (ElevenLabs for tts). Unchanged otherwise.
create or replace function public.log_ai_calls(p_user uuid, p_message_id uuid, p_calls jsonb)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into ops.ai_calls (user_id, message_id, purpose, provider, model, tokens_in, tokens_cached, tokens_out,
                            cost_eur, duration_ms, ok, error_code)
  select p_user, p_message_id, c ->> 'purpose', coalesce(c ->> 'provider', 'openai'), c ->> 'model',
         (c ->> 'tokensIn')::int, (c ->> 'tokensCached')::int, (c ->> 'tokensOut')::int,
         coalesce((c ->> 'costEur')::numeric, 0), (c ->> 'durationMs')::int,
         coalesce((c ->> 'ok')::boolean, false), c ->> 'errorCode'
  from jsonb_array_elements(coalesce(p_calls, '[]')) c
$$;
revoke all on function public.log_ai_calls(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.log_ai_calls(uuid, uuid, jsonb) to service_role;
