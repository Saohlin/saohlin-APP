-- Admin panel, "Členství a náklady": members, usage and AI costs in one read.
-- Counts and sums only: no names, no emails, no user ids, no message text. The
-- ten most expensive accounts are shown as ranks, so unusual use is visible
-- without saying who it is.
--
--   membership  who pays now (by store), cancelled but still paid for, payment
--               problems, ended, test accounts; new, cancelled and ended in the period
--   usage       CLAUDIA AI replies per day, replies on the cheaper model (past the
--               monthly allowance), voice minutes, active people
--   costs       AI spend per day and by purpose, per paying member, top ten accounts
--   limits      the fair-use settings and the free trial, as the server uses them
--
-- Service role only, admin flag checked, nothing written to ops.admin_log (it
-- only reads and runs on every visit to the tab).

create or replace function public.admin_membership(p_admin uuid, p_days int default 30)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  days  int := case when p_days in (7, 30, 90) then p_days else 30 end;
  since timestamptz := now() - make_interval(days => days);
  first_day date := ((now() at time zone 'Europe/Prague')::date - (days - 1));
  members jsonb;
  usage jsonb;
  costs jsonb;
  paying_n int;
begin
  perform private.require_admin(p_admin);

  with e as (
    select e.*,
           (e.store = 'promotional' and e.unlimited) as test,
           (e.active and (e.period_ends_at is null or e.period_ends_at > now())) as live
    from public.entitlements e
  )
  select jsonb_build_object(
    'paying',          count(*) filter (where live and not test),
    'appStore',        count(*) filter (where live and not test and store = 'app_store'),
    'playStore',       count(*) filter (where live and not test and store = 'play_store'),
    'renewing',        count(*) filter (where live and not test and coalesce(will_renew, false)),
    'cancelledActive', count(*) filter (where live and not test and will_renew is false and not billing_issue),
    'billingProblem',  count(*) filter (where live and not test and billing_issue),
    'ended',           count(*) filter (where not live and not test and plan is not null),
    'testAccess',      count(*) filter (where test),
    'founding',        count(*) filter (where live and not test and plan = 'founding'),
    'public',          count(*) filter (where live and not test and plan = 'public'),
    'accounts',        (select count(*) from public.profiles where profile_completed_at is not null),
    'withoutMembership', (select count(*) from public.profiles p
                          where p.profile_completed_at is not null
                            and not private.is_paid(p.user_id))
  )
  into members
  from e;

  select coalesce(members, '{}'::jsonb) || jsonb_build_object(
    'newInPeriod',       count(*) filter (where type = 'INITIAL_PURCHASE'),
    'renewalsInPeriod',  count(*) filter (where type = 'RENEWAL'),
    'cancelledInPeriod', count(*) filter (where type = 'CANCELLATION'),
    'endedInPeriod',     count(*) filter (where type = 'EXPIRATION'),
    'refundsInPeriod',   count(*) filter (where type = 'REFUND'),
    'billingIssuesInPeriod', count(*) filter (where type = 'BILLING_ISSUE')
  )
  into members
  from ops.payment_events
  where received_at > since;
  paying_n := (members ->> 'paying')::int;

  with days_list as (
    select generate_series(first_day, (now() at time zone 'Europe/Prague')::date, interval '1 day')::date as day
  ),
  per_day as (
    select (l.created_at at time zone 'Europe/Prague')::date as day,
           count(*) filter (where l.kind in ('reply', 'trial_reply')) as replies,
           count(*) filter (where l.kind = 'reply_degraded') as degraded,
           coalesce(sum(l.quantity) filter (where l.kind = 'stt'), 0) as stt_seconds
    from public.usage_ledger l
    where l.created_at > since
    group by 1
  )
  select jsonb_build_object(
    'days', days,
    'perDay', coalesce(jsonb_agg(jsonb_build_object(
        'day', d.day,
        'replies', coalesce(p.replies, 0) + coalesce(p.degraded, 0),
        'degraded', coalesce(p.degraded, 0),
        'voiceMinutes', round(coalesce(p.stt_seconds, 0) / 60.0, 1)) order by d.day), '[]'::jsonb),
    'replies', coalesce(sum(p.replies + p.degraded), 0),
    'degraded', coalesce(sum(p.degraded), 0),
    'voiceMinutes', round(coalesce(sum(p.stt_seconds), 0) / 60.0, 1),
    'activePeople', (select count(distinct l.user_id) from public.usage_ledger l
                     where l.created_at > since and l.kind in ('reply', 'reply_degraded', 'trial_reply')),
    'repliesPerActive', (select round(count(*)::numeric / nullif(count(distinct l.user_id), 0), 1)
                         from public.usage_ledger l
                         where l.created_at > since and l.kind in ('reply', 'reply_degraded', 'trial_reply'))
  )
  into usage
  from days_list d
  left join per_day p on p.day = d.day;

  with calls as (
    select * from ops.ai_calls where created_at > since
  ),
  days_list as (
    select generate_series(first_day, (now() at time zone 'Europe/Prague')::date, interval '1 day')::date as day
  ),
  per_day as (
    select (created_at at time zone 'Europe/Prague')::date as day, sum(cost_eur) as eur, count(*) as n
    from calls group by 1
  ),
  per_user as (
    select user_id, sum(cost_eur) as eur, count(*) as n
    from calls where user_id is not null
    group by user_id
  ),
  ranked as (
    select row_number() over (order by eur desc) as rank, eur, n,
           (select count(*) from public.usage_ledger l
            where l.user_id = u.user_id and l.created_at > since
              and l.kind in ('reply', 'reply_degraded', 'trial_reply')) as replies,
           private.is_paid(u.user_id) as paying,
           exists (select 1 from public.entitlements e
                   where e.user_id = u.user_id and e.store = 'promotional' and e.unlimited) as test
    from per_user u
    order by eur desc
    limit 10
  )
  select jsonb_build_object(
    'totalEur', round(coalesce((select sum(cost_eur) from calls), 0), 2),
    'calls', (select count(*) from calls),
    'failedCalls', (select count(*) from calls where not ok),
    -- Calls logged with no price: model.prices is missing for that model.
    'unpricedCalls', (select count(*) from calls where cost_eur = 0 and ok),
    'perPayingMemberEur', case when paying_n > 0
      then round(coalesce((select sum(cost_eur) from calls), 0) / paying_n, 2) end,
    'perDay', (select coalesce(jsonb_agg(jsonb_build_object('day', d.day, 'eur', round(coalesce(p.eur, 0), 2), 'calls', coalesce(p.n, 0))
                 order by d.day), '[]'::jsonb)
               from days_list d left join per_day p on p.day = d.day),
    'byPurpose', (select coalesce(jsonb_object_agg(purpose, jsonb_build_object('eur', round(eur, 2), 'calls', n)), '{}'::jsonb)
                  from (select purpose, sum(cost_eur) as eur, count(*) as n from calls group by purpose) b),
    'topAccounts', (select coalesce(jsonb_agg(jsonb_build_object(
                      'rank', rank, 'eur', round(eur, 2), 'calls', n, 'replies', replies,
                      'kind', case when test then 'test' when paying then 'member' else 'none' end) order by rank), '[]'::jsonb)
                    from ranked)
  )
  into costs;

  return jsonb_build_object(
    'days', days,
    'members', members,
    'usage', usage,
    'costs', costs,
    'limits', jsonb_build_object(
      'freeReplies',      private.config_int('trial.total_replies', 5),
      'dailySoftCap',     private.config_int('limits.daily_soft_cap', 30),
      'monthlyAllowance', private.config_int('limits.monthly_allowance', 400),
      'ratePerMinute',    private.config_int('limits.rate_per_minute', 6),
      'voiceDailyMinutes', round(private.config_int('limits.stt_daily_seconds', 3600) / 60.0)
    )
  );
end $$;
revoke all on function public.admin_membership(uuid, int) from public, anon, authenticated;
grant execute on function public.admin_membership(uuid, int) to service_role;
