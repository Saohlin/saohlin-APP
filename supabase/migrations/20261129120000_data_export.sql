-- GDPR data export (Proposal §4: "one button"; GDPR Art. 15 and 20). The
-- signed-in user gets everything SAOHLIN keeps about them, readable, in one
-- JSON document: account, profile, what they told us at onboarding, consents,
-- settings, membership, conversations, what CLAUDIA AI remembers, journal,
-- card draws and feedback. Decrypted with the user's own key, for that user
-- only. Search vectors and internal bookkeeping are left out: they are derived
-- from the same texts and mean nothing to a person.

-- Each export is noted in the usage ledger (no content), which also spaces them out.
alter type public.usage_kind add value if not exists 'export';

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
      from public.feedback f where f.user_id = uid), '[]'::jsonb)
  ) into result;

  insert into public.usage_ledger (user_id, kind) values (uid, 'export');
  return result;
end $$;

revoke all on function public.export_my_data() from public, anon;
grant execute on function public.export_my_data() to authenticated;
