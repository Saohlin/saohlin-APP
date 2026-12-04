-- Subscription status for the app (iOS and Android): the renewal date, whether
-- it renews, the store, and a failed payment (Apple/Google retry the card while
-- access continues in the grace period). Shown on the profile and as the
-- "Platba neproběhla" banner on the membership screen.

alter table public.entitlements add column billing_issue boolean not null default false;

-- payments_apply as in 20261129100000_subscriptions, plus p_billing_issue.
drop function public.payments_apply(uuid, boolean, text, text, timestamptz, boolean, text, text);

create function public.payments_apply(
  p_user           uuid,
  p_active         boolean,
  p_product        text,
  p_store          text,
  p_period_ends_at timestamptz,
  p_will_renew     boolean,
  p_event_id       text default null,
  p_event_type     text default null,
  p_billing_issue  boolean default false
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

  return jsonb_build_object('ok', true, 'active', private.is_paid(p_user));
end $$;
revoke all on function public.payments_apply(uuid, boolean, text, text, timestamptz, boolean, text, text, boolean)
  from public, anon, authenticated;
grant execute on function public.payments_apply(uuid, boolean, text, text, timestamptz, boolean, text, text, boolean)
  to service_role;

-- get_me: as in 20261018100000_admin_testing.sql, with the subscription status.
create or replace function public.get_me()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'userId',        u.id,
    'email',         u.email,
    'emailVerified', u.email_confirmed_at is not null,
    'tester',        private.is_tester(u.id),
    'profile', jsonb_build_object(
      'displayName', p.display_name,
      'vocative',    p.vocative,
      'firstName',   p.first_name,
      'lastName',    p.last_name,
      'dateOfBirth', private.decrypt(u.id, p.date_of_birth_enc),
      'gender',      p.gender,
      'zodiac',      p.zodiac
    ),
    'context', jsonb_strip_nulls(jsonb_build_object(
      'work',      private.decrypt(u.id, c.work_enc),
      'situation', private.decrypt(u.id, c.situation_enc),
      'blocking',  private.decrypt(u.id, c.blocking_enc),
      'visions',   private.decrypt(u.id, c.visions_enc)
    )),
    'onboarding', jsonb_strip_nulls(jsonb_build_object(
      'consentGrantedAt',   p.consent_granted_at,
      'profileCompletedAt', p.profile_completed_at,
      'deeperCompletedAt',  p.deeper_completed_at,
      'aiPausedAt',         p.ai_processing_paused_at
    )),
    'entitlement', jsonb_build_object(
      'active',         private.is_paid(u.id),
      'plan',           e.plan,
      'periodEndsAt',   e.period_ends_at,
      -- The next charge, only while it renews (a cancelled one ends instead).
      'renewsAt',       case when private.is_paid(u.id) and e.will_renew then e.period_ends_at end,
      'willRenew',      e.will_renew,
      'store',          e.store,
      'billingProblem', coalesce(e.billing_issue, false),
      'trialTotal',     private.config_int('trial.total_replies', 5),
      'trialRemaining', private.trial_remaining(u.id)
    ),
    'settings', jsonb_build_object(
      'notifications', s.notifications,
      'voicePlayback', s.voice_playback,
      'haptics',       s.haptics
    )
  )
  from auth.users u
  join public.profiles p on p.user_id = u.id
  left join public.user_context c on c.user_id = u.id
  left join public.user_settings s on s.user_id = u.id
  left join public.entitlements e on e.user_id = u.id
  where u.id = auth.uid()
$$;
