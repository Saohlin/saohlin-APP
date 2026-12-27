-- AI credits, part 4: dictation (needs 20261227100000_credits_chat).
--
-- Only for users on credits; everybody else keeps the daily limit.
--   price    the first credits.stt_free_seconds are free, then credits.stt per started
--            credits.stt_block_seconds. Once the free seconds of a day are used up, the
--            whole recording is charged. Nobody is blocked by the day.
--   free     a failure, silence, and the same recording sent again (known by its content)
--   seconds  measured in the file by the stt function, not taken from the phone
--
-- Without credits a few minutes a day still work: somebody in distress may be dictating,
-- and only the chat can see that. Costs at most about €0.02 a day per person.
--
-- DRAFT until Claudia confirms: the free seconds per day and what comes after them.

insert into public.app_config (key, value, description, public) values
  ('credits.stt_free_daily_seconds',    '3600', 'Free dictation seconds per person per day (Prague); after that every recording is charged from its first second', true),
  ('credits.stt_without_credits',       '300',  'Dictation seconds a day for somebody without enough credits for a reply (0 = none)',                            true)
on conflict (key) do nothing;

create or replace function private.prague_day_start()
returns timestamptz
language sql
stable
set search_path = ''
as $$ select (now() at time zone 'Europe/Prague')::date::timestamp at time zone 'Europe/Prague' $$;
revoke all on function private.prague_day_start() from public, anon, authenticated;

-- Free seconds this person has left today.
create or replace function private.stt_free_left(p_user uuid)
returns int
language sql
stable
security definer
set search_path = ''
as $$
  select greatest(0, private.config_int('credits.stt_free_daily_seconds', 3600)
    - coalesce((select sum(least(l.quantity, private.config_int('credits.stt_free_seconds', 120)))
                from public.usage_ledger l
                where l.user_id = p_user and l.kind = 'stt' and l.created_at >= private.prague_day_start()), 0))::int
$$;
revoke all on function private.stt_free_left(uuid) from public, anon, authenticated;

create or replace function private.stt_price(p_user uuid, p_seconds int)
returns int
language sql
stable
security definer
set search_path = ''
as $$
  with s as (
    select greatest(coalesce(p_seconds, 0), 0) as total,
           private.config_int('credits.stt_free_seconds', 120) as free
  ),
  c as (
    -- The free part counts only when all of it still fits into today's.
    select total - case when least(total, free) <= private.stt_free_left(p_user) then least(total, free) else 0 end as charged
    from s
  )
  select private.config_int('credits.stt', 10)
         * ceil(charged::numeric / greatest(private.config_int('credits.stt_block_seconds', 300), 1))::int
  from c
$$;
revoke all on function private.stt_price(uuid, int) from public, anon, authenticated;

-- stt_begin: as in 20261120100000_voice_input, plus credits. p_key names the recording by
-- its content. The deployed function that does not send it yet keeps working while credits are off.
drop function public.stt_begin(uuid, int);
create function public.stt_begin(p_user uuid, p_seconds int, p_key text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  max_s   int := private.config_int('limits.stt_max_seconds', 600);
  daily   int := private.config_int('limits.stt_daily_seconds', 3600);
  permin  int := private.config_int('limits.stt_per_minute', 4);
  reply   int := private.config_int('credits.reply', 10);
  used    int;
  recent  int;
  free    int;
  price   int;
  ledger  text := 'dictation:' || p_user || ':' || p_key;
  hold    jsonb;
begin
  if p_user is null or p_seconds is null or p_seconds < 0 or p_key !~ '^[0-9a-f]{32,64}$' then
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
  select coalesce(sum(quantity), 0) into used from public.usage_ledger
  where user_id = p_user and kind = 'stt' and created_at >= private.prague_day_start();

  if private.credits_on(p_user) then
    if p_key is null then
      raise exception 'INVALID_INPUT' using errcode = '22023';
    end if;
    -- The same recording again, already charged (its text never reached the phone): free.
    if not exists (select 1 from public.credit_ledger l where l.key = ledger and l.user_id = p_user) then
      price := private.stt_price(p_user, p_seconds);
      free := coalesce((select a.balance - a.held from public.credit_accounts a where a.user_id = p_user), 0);
      if free < reply and (price > 0 or used + p_seconds > private.config_int('credits.stt_without_credits', 300)) then
        return jsonb_build_object('ok', false, 'code', 'NO_CREDITS', 'available', free, 'needed', greatest(price, reply));
      end if;
      if price > 0 then
        hold := private.credit_hold(p_user, 'dictation', ledger, price);
        if not (hold ->> 'ok')::boolean then
          return hold;
        end if;
      end if;
    end if;
  elsif not private.is_unlimited(p_user) then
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
revoke all on function public.stt_begin(uuid, int, text) from public, anon, authenticated;
grant execute on function public.stt_begin(uuid, int, text) to service_role;

-- After a transcription: the seconds, never the audio or the text; and the charge, when
-- there is a text to charge for (p_key). Both in one transaction.
drop function public.stt_log(uuid, int);
create function public.stt_log(p_user uuid, p_seconds int, p_key text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  ledger text := 'dictation:' || p_user || ':' || p_key;
begin
  insert into public.usage_ledger (user_id, kind, quantity) values (p_user, 'stt', greatest(coalesce(p_seconds, 0), 1));
  if p_key is not null and exists (select 1 from public.credit_holds h where h.user_id = p_user and h.key = ledger) then
    perform private.credit_settle(p_user, ledger);
  end if;
end $$;
revoke all on function public.stt_log(uuid, int, text) from public, anon, authenticated;
grant execute on function public.stt_log(uuid, int, text) to service_role;

-- It failed, or there was nothing to hear.
create or replace function public.stt_release(p_user uuid, p_key text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  ledger text := 'dictation:' || p_user || ':' || p_key;
begin
  if exists (select 1 from public.credit_holds h where h.user_id = p_user and h.key = ledger and h.status = 'held') then
    perform private.credit_release(p_user, ledger);
  end if;
end $$;
revoke all on function public.stt_release(uuid, text) from public, anon, authenticated;
grant execute on function public.stt_release(uuid, text) to service_role;

-- For the app: the numbers to show the price while recording. {"on": false} without credits.
create or replace function public.dictation_rules()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select case when not private.credits_on(u.uid) then jsonb_build_object('on', false)
    else jsonb_build_object(
      'on', true,
      'credits', private.config_int('credits.stt', 10),
      'blockSeconds', private.config_int('credits.stt_block_seconds', 300),
      'freeSeconds', private.config_int('credits.stt_free_seconds', 120),
      'freeSecondsLeftToday', private.stt_free_left(u.uid),
      'maxSeconds', private.config_int('limits.stt_max_seconds', 600)) end
  from (select private.require_uid() as uid) u
$$;
revoke all on function public.dictation_rules() from public, anon;
grant execute on function public.dictation_rules() to authenticated;
