-- Subscriptions (Claudia, 24 Nov 2026): no free trial at launch. A user
-- registers, completes onboarding and then subscribes before using the app.
--
-- Purchases go through RevenueCat (Apple App Store, later Google Play). The
-- `payments` Edge Function is the only writer: on a RevenueCat webhook, and when
-- the app asks right after a purchase or restore, it reads the subscriber from
-- RevenueCat's API and stores the result through public.payments_apply (service
-- role only; in `public` so the function can call it over PostgREST).
-- The app never decides access; private.is_paid reads public.entitlements.

-- 1. No free replies. The trial counter stays, so it can be switched back on.
update public.app_config
set value = '0', description = 'Free AI replies before the paywall (0 = subscription required from the start)',
    updated_at = now()
where key = 'trial.total_replies';

insert into public.app_config (key, value, description, public) values
  ('payments.entitlement', '"members"',  'RevenueCat entitlement that unlocks the app', false),
  ('payments.plan',        '"founding"', 'Plan recorded for new subscribers (founding = Private Members price)', false)
on conflict (key) do nothing;

-- 2. Webhook events already handled, so a redelivery does nothing twice.
create table ops.payment_events (
  id          text primary key,
  user_id     uuid references auth.users (id) on delete cascade,
  type        text not null check (type ~ '^[A-Z_]{1,64}$'),
  received_at timestamptz not null default now()
);
alter table ops.payment_events enable row level security;
create index payment_events_user_idx on ops.payment_events (user_id, received_at desc);
revoke all on ops.payment_events from public, anon, authenticated;

-- 3. Store the subscriber's state. A test-access row (store = promotional,
--    unlimited) is never overwritten by a purchase sync: those accounts are
--    managed by hand with ops.grant_test_access.
create or replace function public.payments_apply(
  p_user           uuid,
  p_active         boolean,
  p_product        text,
  p_store          text,
  p_period_ends_at timestamptz,
  p_will_renew     boolean,
  p_event_id       text default null,
  p_event_type     text default null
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
    (user_id, active, plan, product_id, store, period_ends_at, will_renew, last_event_id, updated_at)
  values
    (p_user, p_active, case when p_active then plan_v end, p_product, store_v, p_period_ends_at,
     p_will_renew, p_event_id, now())
  on conflict (user_id) do update set
    active         = excluded.active,
    -- A subscriber keeps the plan they joined on (founding price stays founding).
    plan           = coalesce(e.plan, excluded.plan),
    product_id     = coalesce(excluded.product_id, e.product_id),
    store          = coalesce(excluded.store, e.store),
    period_ends_at = excluded.period_ends_at,
    will_renew     = excluded.will_renew,
    last_event_id  = coalesce(excluded.last_event_id, e.last_event_id),
    updated_at     = now();

  return jsonb_build_object('ok', true, 'active', private.is_paid(p_user));
end $$;
revoke all on function public.payments_apply(uuid, boolean, text, text, timestamptz, boolean, text, text)
  from public, anon, authenticated;
grant execute on function public.payments_apply(uuid, boolean, text, text, timestamptz, boolean, text, text)
  to service_role;

-- The Edge Function reads the entitlement id from config.
create or replace function public.payments_config()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'entitlement', coalesce((select value #>> '{}' from public.app_config where key = 'payments.entitlement'), 'members'))
$$;
revoke all on function public.payments_config() from public, anon, authenticated;
grant execute on function public.payments_config() to service_role;
