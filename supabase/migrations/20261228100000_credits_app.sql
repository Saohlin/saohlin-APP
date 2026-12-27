-- AI credits, part 6: what the app needs (needs 20261227230000_credits_purchases).
--
--   get_me           also says whether credits are on for this account, how many are left,
--                    and how many the first membership brings
--   draw_card        a new card needs the membership
--   new journal      entries (written, or saved from the chat) need it too. Until now only the
--   entries          app closed these screens; somebody with credits and no membership is now
--                    let into the app for the chat, so the database checks it itself.
--
-- Unlimited test access counts as a membership; free replies, if they are ever switched on
-- again (trial.total_replies), open the app as before.

create or replace function private.has_membership(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$ select private.is_paid(p_user) or private.trial_remaining(p_user) > 0 $$;
revoke all on function private.has_membership(uuid) from public, anon, authenticated;

-- As in 20261129130000_subscription_status, plus credits.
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
    'credits', jsonb_build_object(
      'on',        private.credits_on(u.id),
      'available', coalesce((select a.balance - a.held from public.credit_accounts a where a.user_id = u.id), 0),
      'welcome',   private.config_int('credits.welcome', 100)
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

-- As in 20261010100100_journal_rpc, plus the membership.
create or replace function private.journal_create_gate(p_user uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  wait     int;
  today    date := private.prague_today();
  midnight timestamptz := today::timestamp at time zone 'Europe/Prague';
begin
  -- New entries belong to the membership. Reading, editing, deleting and the export stay open.
  if not private.has_membership(p_user) then
    return private.journal_limit('PAYWALL', null);
  end if;
  wait := private.journal_rate(p_user, 'write');
  if wait > 0 then
    return private.journal_limit('RATE_LIMITED', wait);
  end if;

  if (select count(*) from public.journal_entries e where e.user_id = p_user and e.created_at >= midnight)
     >= private.config_int('journal.entries_per_day', 100) then
    return private.journal_limit('RATE_LIMITED',
      greatest(1, ceil(extract(epoch from (midnight + interval '1 day' - now())))::int));
  end if;

  if (select count(*) from public.journal_entries e where e.user_id = p_user and e.deleted_at is null)
     >= private.config_int('journal.entries_max', 5000) then
    return private.journal_limit('LIMIT_REACHED');
  end if;
  return null;
end $$;

-- As in 20261116100000_tester_extra_draws, plus the membership.
create or replace function public.draw_card(p_card_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid    uuid := auth.uid();
  day    date := private.card_day();
  d      public.card_draws;
  drawn  boolean;
  tester boolean;
  name   text;
begin
  if uid is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;
  if p_card_id is null then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;

  select * into d from public.card_draws
  where user_id = uid and draw_day = day
  order by drawn_at desc, extra desc
  limit 1;
  drawn := found;
  tester := private.is_tester(uid);
  if drawn and not tester then
    return private.card_draw_json(d, false);
  end if;

  -- A card already drawn today stays visible; a new one needs the membership.
  if not private.has_membership(uid) then
    raise exception 'MEMBERSHIP_REQUIRED' using errcode = 'P0001';
  end if;

  select c.name into name from public.cards c where c.id = p_card_id and c.status = 'published';
  if not found then
    raise exception 'CARD_NOT_FOUND' using errcode = 'P0002';
  end if;

  -- A tester's further draw today.
  if drawn then
    -- clock_timestamp: several draws in one transaction still sort by when.
    insert into public.card_draws (user_id, card_id, card_name, draw_day, extra, drawn_at)
    values (uid, p_card_id, name, day, true, clock_timestamp())
    returning * into d;
    return private.card_draw_json(d, true);
  end if;

  d := null;
  insert into public.card_draws (user_id, card_id, card_name, draw_day)
  values (uid, p_card_id, name, day)
  on conflict (user_id, draw_day) where not extra do nothing
  returning * into d;

  -- Two taps at the same moment: the other one won, and its draw is today's.
  if d.id is null then
    select * into d from public.card_draws where user_id = uid and draw_day = day and not extra;
    return private.card_draw_json(d, false);
  end if;
  return private.card_draw_json(d, true);
end $$;
