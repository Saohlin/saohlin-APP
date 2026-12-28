-- "Nahlásit odpověď": a user reports a CLAUDIA AI answer from inside the app.
-- Google Play requires this for AI-generated content.
--
-- App (authenticated): report_answer. Admin (service role): admin_reports_list,
-- admin_report_get, admin_report_review.
--
-- What is kept: a copy of that one answer, the reason and an optional note, encrypted
-- under the user's key like everything else she writes. Her own messages are neither
-- copied nor shown, and the admin is not told who sent it. The copy is there because the
-- conversation can be deleted before anybody has looked; it goes with the account.
--
-- Same rules as feedback: bad requests are exceptions, the daily limit is data
-- ({"kind": "limit"}), and a repeated send is answered without storing anything twice.

create table public.answer_reports (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  message_id  uuid references public.messages (id) on delete set null,
  reason      text not null check (reason in ('harmful', 'offensive', 'wrong', 'other')),
  answer_enc  bytea not null,
  note_enc    bytea,
  answered_at timestamptz not null,
  model       text,
  mode        text,
  app_version text,
  platform    text check (platform in ('ios', 'android', 'web')),
  created_at  timestamptz not null default clock_timestamp(),
  -- The review, in the admin panel.
  status      text not null default 'new' check (status in ('new', 'in_progress', 'fixed', 'wont_fix')),
  comment     text check (char_length(comment) <= 2000),
  reviewed_by uuid references auth.users (id) on delete set null,
  reviewed_at timestamptz,
  unique (user_id, message_id)
);
alter table public.answer_reports enable row level security;
-- No policy and no grant, the service role included: functions only.
revoke all on public.answer_reports from public, anon, authenticated, service_role;
create index answer_reports_created_idx on public.answer_reports (created_at desc);
create index answer_reports_message_idx on public.answer_reports (message_id);
create index answer_reports_reviewer_idx on public.answer_reports (reviewed_by);

insert into public.app_config (key, value, description, public) values
  ('reports.per_day', '20', 'Answers one user can report in 24 hours', false)
on conflict (key) do nothing;

create or replace function public.report_answer(
  p_message_id  uuid,
  p_reason      text,
  p_note        text default null,
  p_app_version text default null,
  p_platform    text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid    uuid := private.require_uid();
  note   text := nullif(regexp_replace(coalesce(p_note, ''), '^\s+|\s+$', '', 'g'), '');
  perday int  := private.config_int('reports.per_day', 20);
  m      public.messages%rowtype;
  n      int;
  oldest timestamptz;
begin
  if p_message_id is null or p_reason is null or p_reason not in ('harmful', 'offensive', 'wrong', 'other')
     or char_length(note) > 1000 then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;

  -- One send at a time per user, so two taps cannot both pass the daily limit.
  insert into public.usage_state (user_id) values (uid) on conflict do nothing;
  perform 1 from public.usage_state where user_id = uid for update;

  if exists (select 1 from public.answer_reports r where r.user_id = uid and r.message_id = p_message_id) then
    return jsonb_build_object('kind', 'ok');
  end if;

  select msg.* into m from public.messages msg
  join public.conversations c on c.id = msg.conversation_id
  where msg.id = p_message_id and msg.user_id = uid and c.user_id = uid and c.cleared_at is null
    and msg.role = 'assistant' and msg.status = 'complete' and msg.content_enc is not null;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;

  select count(*), min(created_at) into n, oldest from public.answer_reports
  where user_id = uid and created_at > now() - interval '24 hours';
  if n >= perday then
    return private.journal_limit('RATE_LIMITED',
      least(86400, greatest(1, ceil(extract(epoch from (coalesce(oldest, now()) + interval '24 hours' - now())))::int)));
  end if;

  insert into public.answer_reports
    (user_id, message_id, reason, answer_enc, note_enc, answered_at, model, mode, app_version, platform)
  values (uid, m.id, p_reason, m.content_enc, private.encrypt(uid, note), m.created_at,
          (select mm.model from public.message_meta mm where mm.message_id = m.id), m.mode::text,
          left(nullif(btrim(p_app_version), ''), 40),
          case when p_platform in ('ios', 'android', 'web') then p_platform end);
  return jsonb_build_object('kind', 'ok');
end $$;
revoke all on function public.report_answer(uuid, text, text, text, text) from public, anon;
grant execute on function public.report_answer(uuid, text, text, text, text) to authenticated;

-- Admin ------------------------------------------------------------------------------------

create or replace function public.admin_reports_list(
  p_admin  uuid,
  p_reason text default null,
  p_status text default null,
  p_limit  int default 25,
  p_offset int default 0)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  lim   int := least(greatest(coalesce(p_limit, 25), 1), 100);
  off   int := greatest(coalesce(p_offset, 0), 0);
  total int;
  items jsonb;
begin
  perform private.require_admin(p_admin);
  if p_status not in ('new', 'in_progress', 'fixed', 'wont_fix') or p_reason not in ('harmful', 'offensive', 'wrong', 'other') then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;

  select count(*) into total from public.answer_reports r
  where (p_reason is null or r.reason = p_reason) and (p_status is null or r.status = p_status);

  select coalesce(jsonb_agg(jsonb_build_object(
      'reportId', p.id, 'reason', p.reason, 'status', p.status, 'reportedAt', p.created_at,
      'answer', left(private.decrypt(p.user_id, p.answer_enc), 200),
      'note', left(private.decrypt(p.user_id, p.note_enc), 200)) order by p.created_at desc, p.id), '[]')
  into items
  from (select r.* from public.answer_reports r
        where (p_reason is null or r.reason = p_reason) and (p_status is null or r.status = p_status)
        order by r.created_at desc, r.id limit lim offset off) p;

  perform private.admin_log(p_admin, 'reports.list', null, jsonb_build_object(
    'shown', jsonb_array_length(items), 'total', total, 'reason', p_reason, 'status', p_status, 'offset', off));
  return jsonb_build_object('items', items, 'total', total, 'limit', lim, 'offset', off);
end $$;

-- How many are new, for the number in the menu. Shows nobody's text, so it is not logged.
create or replace function public.admin_reports_new(p_admin uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_admin(p_admin);
  return jsonb_build_object('total', (select count(*) from public.answer_reports where status = 'new'));
end $$;

create or replace function private.report_review(r public.answer_reports)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('status', r.status, 'comment', r.comment, 'updatedAt', r.reviewed_at,
    'updatedBy', (select u.email from auth.users u where u.id = r.reviewed_by))
$$;
revoke all on function private.report_review(public.answer_reports) from public, anon, authenticated;

create or replace function public.admin_report_get(p_admin uuid, p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.answer_reports%rowtype;
begin
  perform private.require_admin(p_admin);
  select * into r from public.answer_reports where id = p_id;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  perform private.admin_log(p_admin, 'reports.get', p_id::text, '{}'::jsonb);
  return jsonb_build_object(
    'reportId', r.id, 'reason', r.reason, 'reportedAt', r.created_at, 'answeredAt', r.answered_at,
    'answer', private.decrypt(r.user_id, r.answer_enc), 'note', private.decrypt(r.user_id, r.note_enc),
    'model', r.model, 'mode', r.mode, 'appVersion', r.app_version, 'platform', r.platform,
    'review', private.report_review(r));
end $$;

create or replace function public.admin_report_review(p_admin uuid, p_id uuid, p_status text, p_comment text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  clean text := nullif(btrim(p_comment), '');
  before text;
  r     public.answer_reports%rowtype;
begin
  perform private.require_admin(p_admin);
  if p_status is null or p_status not in ('new', 'in_progress', 'fixed', 'wont_fix') or char_length(clean) > 2000 then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  select status into before from public.answer_reports where id = p_id for update;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  update public.answer_reports set status = p_status, comment = clean, reviewed_by = p_admin, reviewed_at = now()
  where id = p_id returning * into r;
  perform private.admin_log(p_admin, 'reports.review', p_id::text, jsonb_build_object('from', before, 'to', p_status));
  return private.report_review(r);
end $$;

revoke all on function public.admin_reports_list(uuid, text, text, int, int)  from public, anon, authenticated;
revoke all on function public.admin_reports_new(uuid)                         from public, anon, authenticated;
revoke all on function public.admin_report_get(uuid, uuid)                    from public, anon, authenticated;
revoke all on function public.admin_report_review(uuid, uuid, text, text)     from public, anon, authenticated;
grant execute on function public.admin_reports_list(uuid, text, text, int, int)  to service_role;
grant execute on function public.admin_reports_new(uuid)                         to service_role;
grant execute on function public.admin_report_get(uuid, uuid)                    to service_role;
grant execute on function public.admin_report_review(uuid, uuid, text, text)     to service_role;

-- export_my_data: as in 20261129120000_data_export, plus the reported answers.
create or replace function public.export_my_data()
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  dek text;
  result jsonb;
begin
  if uid is null then raise exception 'UNAUTHENTICATED' using errcode = '42501'; end if;
  -- One export a minute is plenty; it decrypts everything.
  if exists (select 1 from public.usage_ledger
             where user_id = uid and kind = 'export' and created_at > now() - interval '1 minute') then
    raise exception 'RATE_LIMITED' using errcode = '54000';
  end if;
  dek := private.user_dek(uid);

  select jsonb_build_object(
    'exportedAt', now(),
    'about', 'SAOHLIN: export of your data (GDPR Art. 15 and 20). Questions: info@saohlin.com',
    'account', (select jsonb_build_object('email', u.email, 'createdAt', u.created_at) from auth.users u where u.id = uid),
    'profile', (select jsonb_strip_nulls(jsonb_build_object(
        'displayName', p.display_name, 'vocative', p.vocative, 'firstName', p.first_name, 'lastName', p.last_name,
        'dateOfBirth', private.decrypt_with(dek, p.date_of_birth_enc), 'gender', p.gender, 'zodiac', p.zodiac,
        'locale', p.locale, 'createdAt', p.created_at, 'aiProcessingPausedAt', p.ai_processing_paused_at))
      from public.profiles p where p.user_id = uid),
    'aboutYou', (select jsonb_strip_nulls(jsonb_build_object(
        'work', private.decrypt_with(dek, c.work_enc), 'situation', private.decrypt_with(dek, c.situation_enc),
        'blocking', private.decrypt_with(dek, c.blocking_enc), 'visions', private.decrypt_with(dek, c.visions_enc),
        'updatedAt', c.updated_at))
      from public.user_context c where c.user_id = uid),
    'consents', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'kind', c.kind, 'noticeVersion', c.notice_version, 'grantedAt', c.granted_at, 'withdrawnAt', c.withdrawn_at))
        order by c.granted_at)
      from public.consents c where c.user_id = uid), '[]'::jsonb),
    'settings', (select jsonb_build_object('notifications', s.notifications, 'voicePlayback', s.voice_playback, 'haptics', s.haptics)
      from public.user_settings s where s.user_id = uid),
    'membership', (select jsonb_strip_nulls(jsonb_build_object(
        'active', e.active, 'plan', e.plan, 'store', e.store, 'periodEndsAt', e.period_ends_at, 'willRenew', e.will_renew))
      from public.entitlements e where e.user_id = uid),
    'conversations', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'title', private.decrypt_with(dek, cv.title_enc),
        'origin', cv.origin,
        'startedAt', cv.started_at,
        'summary', (select private.decrypt_with(dek, s.summary_enc) from public.conversation_summaries s where s.conversation_id = cv.id),
        'messages', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
            'from', case m.role when 'user' then 'you' when 'assistant' then 'CLAUDIA AI' else m.role::text end,
            'text', private.decrypt_with(dek, m.content_enc),
            'by', case when m.input_method::text = 'voice' then 'voice' end,
            'at', m.created_at)) order by m.created_at)
          from public.messages m where m.conversation_id = cv.id and m.content_enc is not null), '[]'::jsonb)))
        order by cv.started_at)
      from public.conversations cv where cv.user_id = uid and cv.cleared_at is null), '[]'::jsonb),
    'whatClaudiaAiRemembers', coalesce((select jsonb_agg(jsonb_build_object(
        'about', n.category, 'note', private.decrypt_with(dek, n.content_enc), 'updatedAt', n.updated_at)
        order by n.category, n.updated_at)
      from public.memory_notes n where n.user_id = uid), '[]'::jsonb),
    'journal', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'date', j.entry_date, 'title', private.decrypt_with(dek, j.title_enc), 'text', private.decrypt_with(dek, j.body_enc),
        'sharedWithClaudiaAi', j.shared_with_ai, 'createdAt', j.created_at, 'updatedAt', j.updated_at))
        order by j.entry_date, j.created_at)
      from public.journal_entries j where j.user_id = uid and j.deleted_at is null), '[]'::jsonb),
    'cardDraws', coalesce((select jsonb_agg(jsonb_build_object('card', d.card_name, 'drawnAt', d.drawn_at) order by d.drawn_at)
      from public.card_draws d where d.user_id = uid), '[]'::jsonb),
    'feedback', coalesce((select jsonb_agg(jsonb_build_object(
        'category', f.category, 'text', private.decrypt_with(dek, f.body_enc), 'sentAt', f.created_at) order by f.created_at)
      from public.feedback f where f.user_id = uid), '[]'::jsonb),
    'reportedAnswers', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'reason', r.reason, 'answer', private.decrypt_with(dek, r.answer_enc), 'note', private.decrypt_with(dek, r.note_enc),
        'sentAt', r.created_at)) order by r.created_at)
      from public.answer_reports r where r.user_id = uid), '[]'::jsonb)
  ) into result;

  insert into public.usage_ledger (user_id, kind) values (uid, 'export');
  return result;
end $$;
