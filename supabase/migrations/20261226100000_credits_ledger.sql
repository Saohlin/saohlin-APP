-- AI credits, part 1: the ledger (Claudia and Asma, 24 Dec 2026).
--
-- CLAUDIA AI is paid with credits instead of being part of the membership. This
-- file adds the balance, the history and the holds, and nothing uses them yet:
-- credits.access is 'off', and chat, voice and dictation are connected in later
-- migrations.
--
--   credit_accounts  one row per user: the balance and the credits on hold
--   credit_ledger    every movement, never edited; a mistake is corrected by a new row
--   credit_holds     credits set aside while a reply, voice or transcription is made
--
-- Rules the functions below keep:
--   * available = balance - held.
--   * Every movement has a unique key ('reply:<message id>', 'welcome:<user id>'),
--     so a retry can never add or charge twice.
--   * hold before the AI call, then settle in the transaction that stores the
--     result, or release when it failed. No transaction stays open during the call.
--   * The account row is locked first inside these functions, and callers lock it
--     last (after message, usage_state or tts_audio rows), so they cannot deadlock.
--   * balance may be negative: a purchase refunded after its credits were spent,
--     or a late settle. held never is.
--   * No message text, ever.

-- 1. Settings ---------------------------------------------------------------------------

insert into public.app_config (key, value, description, public) values
  ('credits.access',             '"off"', 'Who pays for CLAUDIA AI with credits: off, testers or all',            false),
  ('credits.welcome',            '100',   'Credits given once to a new member',                                   true),
  ('credits.reply',              '10',    'Credits for one text reply',                                           true),
  ('credits.voice',              '10',    'Credits per started block of characters read aloud',                   true),
  ('credits.voice_block_chars',  '300',   'Characters in one block of a voice reply',                             true),
  ('credits.stt',                '10',    'Credits per started block of dictation after the free part',           true),
  ('credits.stt_block_seconds',  '300',   'Seconds in one block of dictation',                                    true),
  ('credits.stt_free_seconds',   '120',   'Free seconds at the start of every dictation',                         true),
  ('credits.hold_minutes',       '10',    'A hold older than this is given back (longer than any function runs)', false)
on conflict (key) do nothing;

-- 2. Tables -----------------------------------------------------------------------------

create table public.credit_accounts (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  balance    int not null default 0,
  held       int not null default 0 check (held >= 0),
  updated_at timestamptz not null default now()
);

create table public.credit_ledger (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references auth.users (id) on delete cascade,
  kind       text not null check (kind in ('welcome', 'purchase', 'refund_reversed', 'charge', 'refund', 'correction')),
  feature    text check (feature in ('reply', 'voice', 'dictation')),
  amount     int not null check (amount <> 0),
  key        text not null unique check (char_length(key) between 3 and 200),
  -- Why a correction was made. Never shown to the user, never message text.
  note       text check (char_length(note) <= 300),
  created_at timestamptz not null default now(),
  constraint credit_ledger_sign check (case kind
    when 'charge' then amount < 0
    when 'refund' then amount < 0
    when 'correction' then true
    else amount > 0 end),
  constraint credit_ledger_feature check ((kind = 'charge') = (feature is not null)),
  constraint credit_ledger_note check (kind <> 'correction' or char_length(btrim(coalesce(note, ''))) > 0)
);
create index credit_ledger_user_idx on public.credit_ledger (user_id, id desc);

create table public.credit_holds (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  feature    text not null check (feature in ('reply', 'voice', 'dictation')),
  key        text not null check (char_length(key) between 3 and 200),
  amount     int not null check (amount > 0),
  status     text not null default 'held' check (status in ('held', 'settled', 'released')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  closed_at  timestamptz,
  constraint credit_holds_closed check ((status = 'held') = (closed_at is null))
);
-- One open hold per piece of work; a retry after a release may open a new one.
create unique index credit_holds_open_idx on public.credit_holds (key) where status = 'held';
create index credit_holds_user_idx on public.credit_holds (user_id, created_at desc);
create index credit_holds_expiry_idx on public.credit_holds (expires_at) where status = 'held';

-- Read only through my_credits / my_credit_history, written only by the functions
-- below. Not even the service role writes here directly.
alter table public.credit_accounts enable row level security;
alter table public.credit_ledger   enable row level security;
alter table public.credit_holds    enable row level security;
revoke all on public.credit_accounts, public.credit_ledger, public.credit_holds
  from public, anon, authenticated, service_role;

-- 3. The ledger is never edited ---------------------------------------------------------
-- Rows go only together with the account they belong to (delete_my_account).

create or replace function private.credit_ledger_locked()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' and not exists (select 1 from auth.users u where u.id = old.user_id) then
    return old;
  end if;
  raise exception 'CREDIT_LEDGER_LOCKED' using errcode = '55000',
    hint = 'Add a correction row instead.';
end $$;
revoke all on function private.credit_ledger_locked() from public, anon, authenticated;

create trigger credit_ledger_locked before update or delete on public.credit_ledger
  for each row execute function private.credit_ledger_locked();
create trigger credit_ledger_no_truncate before truncate on public.credit_ledger
  for each statement execute function private.credit_ledger_locked();

-- 4. Functions for the server -----------------------------------------------------------

-- Is this user on credits?
create or replace function private.credits_on(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case coalesce((select value #>> '{}' from public.app_config where key = 'credits.access'), 'off')
           when 'all' then true
           when 'testers' then private.is_tester(p_user)
           else false end
$$;
revoke all on function private.credits_on(uuid) from public, anon, authenticated;

-- The account row, created when missing, locked until the transaction ends.
create or replace function private.credit_account(p_user uuid)
returns public.credit_accounts
language plpgsql
security definer
set search_path = ''
as $$
declare
  a public.credit_accounts;
begin
  if p_user is null then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  insert into public.credit_accounts (user_id) values (p_user) on conflict (user_id) do nothing;
  select * into a from public.credit_accounts where user_id = p_user for update;
  return a;
end $$;
revoke all on function private.credit_account(uuid) from public, anon, authenticated;

-- Every movement except a charge: welcome, purchase, refund, refund_reversed, correction.
-- True when it was added, false when this key was already in the ledger.
create or replace function private.credit_add(
  p_user uuid, p_kind text, p_amount int, p_key text, p_note text default null)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_kind = 'charge' then
    raise exception 'INVALID_INPUT' using errcode = '22023', hint = 'Charges go through credit_hold and credit_settle.';
  end if;
  perform private.credit_account(p_user);
  insert into public.credit_ledger (user_id, kind, amount, key, note)
  values (p_user, p_kind, p_amount, p_key, p_note)
  on conflict (key) do nothing;
  if not found then
    return false;
  end if;
  update public.credit_accounts set balance = balance + p_amount, updated_at = now() where user_id = p_user;
  return true;
end $$;
revoke all on function private.credit_add(uuid, text, int, text, text) from public, anon, authenticated;

-- Set credits aside before the AI call. Returns
--   {"ok": true,  "paid": false, "available": n}               held (or already held under this key)
--   {"ok": true,  "paid": true,  "available": n}               already charged once: free now
--   {"ok": false, "code": "NO_CREDITS", "available", "needed"}
create or replace function private.credit_hold(p_user uuid, p_feature text, p_key text, p_amount int)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a    public.credit_accounts;
  free int;
begin
  if p_amount is null or p_amount <= 0 or p_key is null then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  a := private.credit_account(p_user);
  free := a.balance - a.held;

  if exists (select 1 from public.credit_ledger l where l.key = p_key and l.user_id = p_user and l.kind = 'charge') then
    return jsonb_build_object('ok', true, 'paid', true, 'available', free);
  end if;
  if exists (select 1 from public.credit_holds h where h.key = p_key and h.user_id = p_user and h.status = 'held') then
    return jsonb_build_object('ok', true, 'paid', false, 'available', free);
  end if;
  if free < p_amount then
    return jsonb_build_object('ok', false, 'code', 'NO_CREDITS', 'available', free, 'needed', p_amount);
  end if;

  insert into public.credit_holds (user_id, feature, key, amount, expires_at)
  values (p_user, p_feature, p_key, p_amount,
          now() + make_interval(mins => private.config_int('credits.hold_minutes', 10)));
  update public.credit_accounts set held = held + p_amount, updated_at = now() where user_id = p_user;
  return jsonb_build_object('ok', true, 'paid', false, 'available', free - p_amount);
end $$;
revoke all on function private.credit_hold(uuid, text, text, int) from public, anon, authenticated;

-- Charge the work held under this key, in the transaction that stores its result.
-- Charges once, whatever is retried. When the hold was already given back (the
-- cleanup was faster than a slow reply, or a parallel attempt failed), the result
-- still reached the user, so it is still charged. Returns the credits charged now.
create or replace function private.credit_settle(p_user uuid, p_key text)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  h       public.credit_holds;
  charged int := 0;
begin
  perform private.credit_account(p_user);
  select * into h from public.credit_holds
  where user_id = p_user and key = p_key
  order by (status = 'held') desc, created_at desc limit 1;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;

  insert into public.credit_ledger (user_id, kind, feature, amount, key)
  values (p_user, 'charge', h.feature, -h.amount, p_key)
  on conflict (key) do nothing;
  if found then
    charged := h.amount;
  end if;

  if h.status = 'held' then
    update public.credit_holds set status = 'settled', closed_at = now() where id = h.id;
  end if;
  update public.credit_accounts
  set balance = balance - charged,
      held = held - case when h.status = 'held' then h.amount else 0 end,
      updated_at = now()
  where user_id = p_user;
  return charged;
end $$;
revoke all on function private.credit_settle(uuid, text) from public, anon, authenticated;

-- Give the hold back: the work failed, or it is free (crisis help). True when there was one.
create or replace function private.credit_release(p_user uuid, p_key text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  n int;
begin
  perform private.credit_account(p_user);
  update public.credit_holds set status = 'released', closed_at = now()
  where user_id = p_user and key = p_key and status = 'held'
  returning amount into n;
  if n is null then
    return false;
  end if;
  update public.credit_accounts set held = held - n, updated_at = now() where user_id = p_user;
  return true;
end $$;
revoke all on function private.credit_release(uuid, text) from public, anon, authenticated;

-- 5. For the app ------------------------------------------------------------------------

create or replace function public.my_credits()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'on',        private.credits_on(u.uid),
    'balance',   coalesce(a.balance, 0),
    'held',      coalesce(a.held, 0),
    'available', coalesce(a.balance - a.held, 0))
  from (select private.require_uid() as uid) u
  left join public.credit_accounts a on a.user_id = u.uid
$$;
revoke all on function public.my_credits() from public, anon;
grant execute on function public.my_credits() to authenticated;

-- Newest first; p_before is the last id already shown. The key and the note stay on the server.
create or replace function public.my_credit_history(p_before bigint default null, p_limit int default 30)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', x.id, 'kind', x.kind, 'feature', x.feature, 'amount', x.amount, 'createdAt', x.created_at)
         order by x.id desc), '[]'::jsonb)
  from (
    select l.* from public.credit_ledger l
    where l.user_id = (select private.require_uid())
      and (p_before is null or l.id < p_before)
    order by l.id desc
    limit least(greatest(coalesce(p_limit, 30), 1), 100)
  ) x
$$;
revoke all on function public.my_credit_history(bigint, int) from public, anon;
grant execute on function public.my_credit_history(bigint, int) to authenticated;

-- 6. Cleanup and the nightly check ------------------------------------------------------

-- Holds left behind by a function that died. Returns how many were given back.
create or replace function ops.credit_sweep()
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  h record;
  n int;
  done int := 0;
begin
  for h in select id, user_id from public.credit_holds
           where status = 'held' and expires_at < now() order by user_id, id loop
    perform private.credit_account(h.user_id);
    -- By id, and only if still open: it may have been settled while this waited.
    update public.credit_holds set status = 'released', closed_at = now()
    where id = h.id and status = 'held'
    returning amount into n;
    if found then
      update public.credit_accounts set held = held - n, updated_at = now() where user_id = h.user_id;
      done := done + 1;
    end if;
  end loop;
  return done;
end $$;
revoke all on function ops.credit_sweep() from public, anon, authenticated;

-- Accounts whose balance or held credits do not match the rows behind them. Empty = all correct.
create or replace function ops.credit_mismatches()
returns table (user_id uuid, balance int, ledger_sum bigint, held int, holds_sum bigint)
language sql
stable
security definer
set search_path = ''
as $$
  with l as (select x.user_id, sum(x.amount) as s from public.credit_ledger x group by 1),
       h as (select x.user_id, sum(x.amount) as s from public.credit_holds x where x.status = 'held' group by 1),
       u as (select a.user_id from public.credit_accounts a union select l.user_id from l union select h.user_id from h)
  select u.user_id, coalesce(a.balance, 0), coalesce(l.s, 0), coalesce(a.held, 0), coalesce(h.s, 0)
  from u
  left join public.credit_accounts a on a.user_id = u.user_id
  left join l on l.user_id = u.user_id
  left join h on h.user_id = u.user_id
  where coalesce(a.balance, 0) <> coalesce(l.s, 0) or coalesce(a.held, 0) <> coalesce(h.s, 0)
$$;
revoke all on function ops.credit_mismatches() from public, anon, authenticated;

create table ops.credit_checks (
  id       bigint generated always as identity primary key,
  ran_at   timestamptz not null default now(),
  accounts int not null,
  problems int not null
);
alter table ops.credit_checks enable row level security;
revoke all on ops.credit_checks from public, anon, authenticated;

-- One row per night, for the admin page. Returns the number of problems.
create or replace function ops.credit_check()
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  bad int;
begin
  select count(*) into bad from ops.credit_mismatches();
  insert into ops.credit_checks (accounts, problems)
  values ((select count(*) from public.credit_accounts), bad);
  if bad > 0 then
    raise warning 'credit_check: % account(s) do not match the ledger', bad;
  end if;
  return bad;
end $$;
revoke all on function ops.credit_check() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron')
     and exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname in ('saohlin-credit-sweep', 'saohlin-credit-check');
    perform cron.schedule('saohlin-credit-sweep', '*/5 * * * *', 'select ops.credit_sweep()');
    perform cron.schedule('saohlin-credit-check', '20 3 * * *', 'select ops.credit_check()');
  else
    raise notice 'pg_cron not available: the credit sweep and check are not scheduled here';
  end if;
end $$;
