-- AI credits, part 5: purchases (needs 20261226100000_credits_ledger).
--
-- The `payments` function is the only caller. RevenueCat's events and, when switched on,
-- the app right after a purchase report the same store transaction; it is credited once.
--
--   purchase         adds the credits of the pack, also without an active membership:
--                    it has been paid for
--   refund           takes them back, below zero if they were spent
--   refund reversed  gives them again (App Store only)
--   any order        a refund that arrives before its purchase leaves nothing to add
--   test purchases   (sandbox) count only for testers and listed accounts, e.g. App Review
--   another account  a purchase belongs to the account that bought it. Restoring it on a
--                    second account, or on a new one after deleting the first, adds nothing.
--
-- What a pack is worth is decided here (credit_products), never by the app.
-- Lock order: credit_purchases, credit account.

insert into public.app_config (key, value, description, public) values
  ('credits.sync_purchases',   'false', 'Credit packs also when the app asks right after buying. Only after a test purchase showed the same transaction id in the webhook and in the API', false),
  ('credits.sandbox_accounts', '[]',    'User ids, besides testers, whose test purchases give credits (App Review)',                                                      false)
on conflict (key) do nothing;

-- 1. Packs ------------------------------------------------------------------------------

create table public.credit_products (
  product_id text primary key check (product_id ~ '^[a-z0-9_.]{3,100}$'),
  credits    int not null check (credits > 0),
  position   int not null,
  -- Off sale; purchases already made still count.
  active     boolean not null default true
);
insert into public.credit_products (product_id, credits, position) values
  ('saohlin_credits_400', 400, 1), ('saohlin_credits_850', 850, 2),
  ('saohlin_credits_2200', 2200, 3), ('saohlin_credits_4000', 4000, 4);
alter table public.credit_products enable row level security;
revoke all on public.credit_products from public, anon, authenticated;
grant select on public.credit_products to authenticated;
create policy credit_products_read on public.credit_products for select to authenticated using (active);

-- 2. Purchases --------------------------------------------------------------------------

create table public.credit_purchases (
  store          text not null check (store in ('app_store', 'play_store', 'test_store')),
  transaction_id text not null check (transaction_id ~ '^[A-Za-z0-9._:-]{1,200}$'),
  user_id        uuid not null references auth.users (id) on delete cascade,
  product_id     text not null,
  credits        int not null default 0 check (credits >= 0),   -- what it is worth
  applied        int not null default 0 check (applied >= 0),   -- what the balance holds of it now
  seen           boolean not null default false,                -- false: only its refund arrived so far
  refunded       boolean not null default false,
  refund_event_ms bigint,                                       -- the last refund or reversal applied
  sandbox        boolean not null,
  price          numeric(12, 4),                                -- in the buyer's currency
  price_usd      numeric(12, 4),
  currency       text check (currency ~ '^[A-Z]{3}$'),
  tax_rate       numeric(6, 4),
  store_rate     numeric(6, 4),
  purchased_at   timestamptz,
  created_at     timestamptz not null default now(),
  primary key (store, transaction_id)
);
create index credit_purchases_user_idx on public.credit_purchases (user_id, created_at desc);
alter table public.credit_purchases enable row level security;
revoke all on public.credit_purchases from public, anon, authenticated, service_role;

-- What was used by an account that is gone: a fingerprint, no user and no transaction id.
create table ops.credit_used (
  fingerprint text primary key,
  used_at     timestamptz not null default now()
);
alter table ops.credit_used enable row level security;
revoke all on ops.credit_used from public, anon, authenticated;

create or replace function private.credit_fingerprint(p_what text)
returns text
language sql
immutable
set search_path = ''
as $$ select encode(sha256(convert_to(p_what, 'UTF8')), 'hex') $$;
revoke all on function private.credit_fingerprint(text) from public, anon, authenticated;

create or replace function private.credit_purchase_deleted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into ops.credit_used (fingerprint)
  values (private.credit_fingerprint('purchase:' || old.store || ':' || old.transaction_id))
  on conflict do nothing;
  return old;
end $$;
revoke all on function private.credit_purchase_deleted() from public, anon, authenticated;
create trigger credit_purchase_deleted after delete on public.credit_purchases
  for each row execute function private.credit_purchase_deleted();

create or replace function private.credit_sandbox_ok(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.is_tester(p_user) or coalesce((
    select c.value ? p_user::text from public.app_config c
    where c.key = 'credits.sandbox_accounts' and jsonb_typeof(c.value) = 'array'), false)
$$;
revoke all on function private.credit_sandbox_ok(uuid) from public, anon, authenticated;

-- 3. One report about one transaction -----------------------------------------------------
-- p_kind: purchase | refund | reversed. p: {store, transactionId, productId, sandbox,
-- quantity?, eventMs?, purchasedMs?, price?, priceUsd?, currency?, taxRate?, storeRate?}
-- Returns {"ok": true, "changed": <credits added or taken back now>, "note"?} or
-- {"ok": false, "reason": "no_user" | "unknown_product"}. Safe to repeat, in any order.

create or replace function public.credits_purchase(p_user uuid, p_kind text, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_store text := p ->> 'store';
  v_tx    text := p ->> 'transactionId';
  v_test  boolean := coalesce((p ->> 'sandbox')::boolean, false);
  v_ms    bigint := (p ->> 'eventMs')::bigint;
  worth   int;
  r       public.credit_purchases;
  want    int;
  base    text;
begin
  if p_user is null or p_kind not in ('purchase', 'refund', 'reversed') or v_store is null or v_tx is null
     or (v_store = 'test_store' and not v_test) then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  select c.credits into worth from public.credit_products c where c.product_id = p ->> 'productId';
  if worth is null then
    return jsonb_build_object('ok', false, 'reason', 'unknown_product');
  end if;
  if exists (select 1 from ops.credit_used u
             where u.fingerprint = private.credit_fingerprint('purchase:' || v_store || ':' || v_tx)) then
    return jsonb_build_object('ok', true, 'changed', 0, 'note', 'used_by_deleted_account');
  end if;
  if not exists (select 1 from auth.users where id = p_user) then
    return jsonb_build_object('ok', false, 'reason', 'no_user');
  end if;

  insert into public.credit_purchases (store, transaction_id, user_id, product_id, sandbox)
  values (v_store, v_tx, p_user, p ->> 'productId', v_test)
  on conflict (store, transaction_id) do nothing;
  select * into r from public.credit_purchases where store = v_store and transaction_id = v_tx for update;

  if p_kind = 'purchase' then
    if not r.seen then
      r.seen := true;
      r.credits := worth * least(greatest(coalesce((p ->> 'quantity')::int, 1), 1), 100);
    end if;
    -- The app's report carries no price; the webhook's fills it in, whichever comes first.
    r.price        := coalesce(r.price, (p ->> 'price')::numeric);
    r.price_usd    := coalesce(r.price_usd, (p ->> 'priceUsd')::numeric);
    r.currency     := coalesce(r.currency, p ->> 'currency');
    r.tax_rate     := coalesce(r.tax_rate, (p ->> 'taxRate')::numeric);
    r.store_rate   := coalesce(r.store_rate, (p ->> 'storeRate')::numeric);
    r.purchased_at := coalesce(r.purchased_at, to_timestamp((p ->> 'purchasedMs')::bigint / 1000.0));
  elsif r.refund_event_ms is null or v_ms is null or v_ms > r.refund_event_ms then
    -- An older report that comes late changes nothing.
    r.refunded := p_kind = 'refund';
    r.refund_event_ms := coalesce(v_ms, r.refund_event_ms);
  end if;

  want := case when r.seen and not r.refunded and (not r.sandbox or r.applied > 0 or private.credit_sandbox_ok(r.user_id))
               then r.credits else 0 end;
  base := v_store || ':' || v_tx;
  if want > r.applied then
    if not exists (select 1 from public.credit_ledger l where l.key = 'purchase:' || base) then
      perform private.credit_add(r.user_id, 'purchase', want - r.applied, 'purchase:' || base);
    elsif not private.credit_add(r.user_id, 'refund_reversed', want - r.applied, 'reversed:' || base || ':' || coalesce(v_ms, 0)) then
      raise exception 'CREDIT_KEY_USED' using errcode = '55000';
    end if;
  elsif want < r.applied then
    if not private.credit_add(r.user_id, 'refund', want - r.applied, 'refund:' || base || ':' || coalesce(v_ms, 0)) then
      raise exception 'CREDIT_KEY_USED' using errcode = '55000';
    end if;
  end if;

  update public.credit_purchases set
    seen = r.seen, credits = r.credits, refunded = r.refunded, refund_event_ms = r.refund_event_ms, applied = want,
    price = r.price, price_usd = r.price_usd, currency = r.currency, tax_rate = r.tax_rate,
    store_rate = r.store_rate, purchased_at = r.purchased_at
  where store = v_store and transaction_id = v_tx;

  return jsonb_strip_nulls(jsonb_build_object('ok', true, 'changed', want - r.applied,
    'note', case when r.user_id <> p_user then 'other_account'
                 when r.sandbox and want = 0 and not r.refunded and r.seen then 'sandbox_ignored' end));
end $$;
revoke all on function public.credits_purchase(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.credits_purchase(uuid, text, jsonb) to service_role;

-- 4. Welcome credits ------------------------------------------------------------------------
-- Once per person, when their first membership starts, and once per store subscription: a
-- new account with the same subscription (deleted and signed up again, or restored) gets none.
-- p_key is the store's id of the whole subscription, the same for every renewal. Only the
-- webhook carries it, so the credits arrive with the webhook, seconds after the purchase.

create or replace function private.credit_welcome(p_user uuid, p_key text, p_sandbox boolean)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  n int := private.config_int('credits.welcome', 100);
begin
  if n <= 0 or p_key is null or not private.credits_on(p_user)
     or (coalesce(p_sandbox, false) and not private.credit_sandbox_ok(p_user))
     or exists (select 1 from public.credit_ledger l where l.key = 'welcome:' || p_user) then
    return false;
  end if;
  insert into ops.credit_used (fingerprint) values (private.credit_fingerprint('welcome:' || p_key))
  on conflict do nothing;
  if not found then
    return false;
  end if;
  return private.credit_add(p_user, 'welcome', n, 'welcome:' || p_user);
end $$;
revoke all on function private.credit_welcome(uuid, text, boolean) from public, anon, authenticated;

-- payments_apply: as in 20261129130000_subscription_status, plus the welcome credits.
drop function public.payments_apply(uuid, boolean, text, text, timestamptz, boolean, text, text, boolean);

create function public.payments_apply(
  p_user           uuid,
  p_active         boolean,
  p_product        text,
  p_store          text,
  p_period_ends_at timestamptz,
  p_will_renew     boolean,
  p_event_id       text default null,
  p_event_type     text default null,
  p_billing_issue  boolean default false,
  -- Names the subscription across renewals and accounts, for the welcome credits.
  p_welcome_key    text default null,
  p_sandbox        boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  store_v public.store_kind;
  plan_v  public.plan_kind;
begin
  if not exists (select 1 from auth.users where id = p_user) then
    return jsonb_build_object('ok', false, 'reason', 'no_user');
  end if;

  if p_event_id is not null then
    insert into ops.payment_events (id, user_id, type)
    values (p_event_id, p_user, coalesce(p_event_type, 'UNKNOWN'))
    on conflict (id) do nothing;
    if not found then
      return jsonb_build_object('ok', true, 'duplicate', true, 'active', private.is_paid(p_user));
    end if;
  end if;

  -- Test access (ops.grant_test_access) is managed by hand, never by a purchase sync.
  if exists (select 1 from public.entitlements e
             where e.user_id = p_user and e.store = 'promotional' and e.unlimited) then
    return jsonb_build_object('ok', true, 'testAccess', true, 'active', private.is_paid(p_user));
  end if;

  store_v := case p_store
    when 'app_store'     then 'app_store'::public.store_kind
    when 'mac_app_store' then 'app_store'::public.store_kind
    when 'play_store'    then 'play_store'::public.store_kind
    when 'promotional'   then 'promotional'::public.store_kind
    else null end;
  plan_v := coalesce(
    (select (value #>> '{}')::public.plan_kind from public.app_config where key = 'payments.plan'),
    'founding');

  insert into public.entitlements as e
    (user_id, active, plan, product_id, store, period_ends_at, will_renew, billing_issue, last_event_id, updated_at)
  values
    (p_user, p_active, case when p_active then plan_v end, p_product, store_v, p_period_ends_at,
     p_will_renew, coalesce(p_billing_issue, false), p_event_id, now())
  on conflict (user_id) do update set
    active         = excluded.active,
    -- A subscriber keeps the plan they joined on (founding price stays founding).
    plan           = coalesce(e.plan, excluded.plan),
    product_id     = coalesce(excluded.product_id, e.product_id),
    store          = coalesce(excluded.store, e.store),
    period_ends_at = excluded.period_ends_at,
    will_renew     = excluded.will_renew,
    billing_issue  = excluded.billing_issue,
    last_event_id  = coalesce(excluded.last_event_id, e.last_event_id),
    updated_at     = now();

  -- The credit account is locked last.
  if p_active and private.is_paid(p_user) then
    perform private.credit_welcome(p_user, p_welcome_key, p_sandbox);
  end if;

  return jsonb_build_object('ok', true, 'active', private.is_paid(p_user));
end $$;
revoke all on function public.payments_apply(uuid, boolean, text, text, timestamptz, boolean, text, text, boolean, text, boolean)
  from public, anon, authenticated;
grant execute on function public.payments_apply(uuid, boolean, text, text, timestamptz, boolean, text, text, boolean, text, boolean)
  to service_role;

-- 5. What every store event was about, for the admin's sales figures --------------------------
-- No receipt, no name. Price as RevenueCat reports it: negative for a refund, null if unknown.

alter table ops.payment_events
  add column product_id text,
  add column store      text,
  add column sandbox    boolean,
  add column reason     text check (reason ~ '^[A-Z_]{1,64}$'),
  add column price      numeric(12, 4),
  add column price_usd  numeric(12, 4),
  add column currency   text check (currency ~ '^[A-Z]{3}$'),
  add column tax_rate   numeric(6, 4),
  add column store_rate numeric(6, 4);

create or replace function public.payments_event(p_event_id text, p_user uuid, p_type text, p jsonb)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into ops.payment_events as e
    (id, user_id, type, product_id, store, sandbox, reason, price, price_usd, currency, tax_rate, store_rate)
  values (p_event_id, (select u.id from auth.users u where u.id = p_user), p_type, p ->> 'productId', p ->> 'store',
          (p ->> 'sandbox')::boolean, p ->> 'reason', (p ->> 'price')::numeric, (p ->> 'priceUsd')::numeric,
          p ->> 'currency', (p ->> 'taxRate')::numeric, (p ->> 'storeRate')::numeric)
  on conflict (id) do update set
    product_id = excluded.product_id, store = excluded.store, sandbox = excluded.sandbox, reason = excluded.reason,
    price = excluded.price, price_usd = excluded.price_usd, currency = excluded.currency,
    tax_rate = excluded.tax_rate, store_rate = excluded.store_rate
$$;
revoke all on function public.payments_event(text, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.payments_event(text, uuid, text, jsonb) to service_role;

create or replace function public.payments_config()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'entitlement', coalesce((select value #>> '{}' from public.app_config where key = 'payments.entitlement'), 'members'),
    'packs', coalesce((select jsonb_agg(product_id order by position) from public.credit_products), '[]'::jsonb),
    'syncPurchases', coalesce((select value = 'true'::jsonb from public.app_config where key = 'credits.sync_purchases'), false))
$$;

-- 6. By hand, in the SQL editor: test credits, or a mistake put right -------------------------
--    select ops.correct_credits('eva@example.com', 100, 'Test credits');

create or replace function ops.correct_credits(p_email text, p_amount int, p_reason text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid;
begin
  select id into uid from auth.users where lower(email) = lower(btrim(p_email));
  if uid is null then
    return 'no account with that email';
  end if;
  perform private.credit_add(uid, 'correction', p_amount, 'correction:' || gen_random_uuid(), p_reason);
  return 'balance now ' || (select balance from public.credit_accounts where user_id = uid);
end $$;
revoke all on function ops.correct_credits(text, int, text) from public, anon, authenticated, service_role;

-- 7. Every night: does RevenueCat know a pack that is missing here? ----------------------------
-- The jobs function (task purchases_check) asks RevenueCat about recent members. A webhook that
-- never arrived shows up as `missing`; with credits.sync_purchases on it is credited as well.

create table ops.purchase_checks (
  id        bigint generated always as identity primary key,
  ran_at    timestamptz not null default now(),
  people    int not null,
  purchases int not null,
  missing   int not null,
  added     int not null,
  failed    int not null
);
alter table ops.purchase_checks enable row level security;
revoke all on ops.purchase_checks from public, anon, authenticated;

-- Members of the last 35 days. More than the limit: another part of them each night.
create or replace function public.purchases_people(p_limit int default 500)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select e.user_id from public.entitlements e
  where e.store in ('app_store', 'play_store') and e.period_ends_at > now() - interval '35 days'
  order by md5(e.user_id::text || current_date::text)
  limit least(greatest(p_limit, 1), 2000)
$$;
revoke all on function public.purchases_people(int) from public, anon, authenticated;
grant execute on function public.purchases_people(int) to service_role;

-- p: [{store, transactionId}, ...] -> the transaction ids that are not known here.
create or replace function public.purchases_missing(p jsonb)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(x ->> 'transactionId'), '[]'::jsonb)
  from jsonb_array_elements(p) x
  where not exists (select 1 from public.credit_purchases c
                    where c.store = x ->> 'store' and c.transaction_id = x ->> 'transactionId' and c.seen)
    and not exists (select 1 from ops.credit_used u
                    where u.fingerprint = private.credit_fingerprint('purchase:' || (x ->> 'store') || ':' || (x ->> 'transactionId')))
$$;
revoke all on function public.purchases_missing(jsonb) from public, anon, authenticated;
grant execute on function public.purchases_missing(jsonb) to service_role;

create or replace function public.purchases_checked(p_people int, p_purchases int, p_missing int, p_added int, p_failed int)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into ops.purchase_checks (people, purchases, missing, added, failed)
  values (p_people, p_purchases, p_missing, p_added, p_failed)
$$;
revoke all on function public.purchases_checked(int, int, int, int, int) from public, anon, authenticated;
grant execute on function public.purchases_checked(int, int, int, int, int) to service_role;

-- Same Vault secrets as the other jobs (20261003100100_memory_cron); without them nothing is called.
create or replace function ops.purchases_tick()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  url    text;
  secret text;
begin
  if to_regnamespace('net') is null
     or coalesce((select value #>> '{}' from public.app_config where key = 'credits.access'), 'off') = 'off' then
    return;
  end if;
  select decrypted_secret into url    from vault.decrypted_secrets where name = 'jobs_function_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'jobs_secret';
  if url is null or secret is null then return; end if;
  begin
    execute 'select net.http_post(url := $1, headers := $2, body := $3, timeout_milliseconds := 5000)'
      using url, jsonb_build_object('Content-Type', 'application/json', 'x-jobs-secret', secret),
            '{"task":"purchases_check"}'::jsonb;
  exception when others then
    raise warning 'purchases_tick: kick failed (%)', sqlstate;
  end;
end $$;
revoke all on function ops.purchases_tick() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron')
     and exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'saohlin-purchases-check';
    perform cron.schedule('saohlin-purchases-check', '30 3 * * *', 'select ops.purchases_tick()');
  else
    raise notice 'pg_cron not available: the purchase check is not scheduled here';
  end if;
end $$;
