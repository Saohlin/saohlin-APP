-- App texts editable from the admin panel (Claudia, 24 Nov 2026: "edit also
-- copy text in the app from the admin channel").
--
-- The app ships with all its texts (i18n/cs.ts, en.ts, lib/legalDocuments.ts).
-- Those stay the fallback, so the app works offline and before it has ever
-- reached the server. On top of them it loads the overrides below and keeps a
-- copy on the phone: a changed text shows the next time the app opens, with no
-- new build.
--
--   app_text_defaults  the catalogue: every text as shipped, uploaded by
--                      scripts/texts-catalog.ts after a release (admin only)
--   app_texts          Claudia's changes, readable by everyone (they are app copy)
--
-- Keys: i18n paths ("membership.gateTitle", plural forms as "x.y.one") and the
-- four legal documents ("legal:terms", "legal:privacy", "legal:membership",
-- "legal:ai") in the simple text form of lib/legalText.ts.

create table public.app_text_defaults (
  key        text not null check (key ~ '^([a-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+){1,5}|legal:(terms|privacy|membership|ai))$'),
  locale     text not null check (locale in ('cs', 'en')),
  value      text not null check (char_length(value) <= 30000),
  updated_at timestamptz not null default now(),
  primary key (key, locale)
);
alter table public.app_text_defaults enable row level security;
revoke all on public.app_text_defaults from anon, authenticated;

create table public.app_texts (
  key        text not null,
  locale     text not null check (locale in ('cs', 'en')),
  value      text not null check (char_length(value) between 1 and 30000),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id) on delete set null,
  primary key (key, locale)
);
alter table public.app_texts enable row level security;
revoke all on public.app_texts from anon, authenticated;
grant select (key, locale, value, updated_at) on public.app_texts to anon, authenticated;
create policy "App texts are readable" on public.app_texts for select to anon, authenticated using (true);

-- The {name} placeholders of a text, sorted and unique. A changed text must keep
-- exactly the placeholders of the shipped one, or the screen would show "{name}"
-- or lose a value.
create or replace function private.text_placeholders(p_text text)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select coalesce(array_agg(distinct m[1] order by m[1]), '{}')
  from regexp_matches(p_text, '\{(\w+)\}', 'g') as m
$$;
revoke all on function private.text_placeholders(text) from public, anon, authenticated;

-- Admin: every text of one language, shipped value and change side by side.
create or replace function public.admin_texts_list(p_admin uuid, p_locale text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_admin(p_admin);
  if p_locale not in ('cs', 'en') then raise exception 'INVALID_INPUT' using errcode = '22023'; end if;
  return jsonb_build_object(
    'locale', p_locale,
    'catalogUpdatedAt', (select max(updated_at) from public.app_text_defaults where locale = p_locale),
    'texts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', d.key,
        'default', d.value,
        'value', t.value,
        'updatedAt', t.updated_at,
        'placeholders', to_jsonb(private.text_placeholders(d.value))
      ) order by d.key)
      from public.app_text_defaults d
      left join public.app_texts t on t.key = d.key and t.locale = d.locale
      where d.locale = p_locale), '[]'::jsonb),
    -- Changes whose text no longer exists in the app (renamed or removed in a release).
    'orphans', coalesce((
      select jsonb_agg(jsonb_build_object('key', t.key, 'value', t.value) order by t.key)
      from public.app_texts t
      where t.locale = p_locale
        and not exists (select 1 from public.app_text_defaults d where d.key = t.key and d.locale = t.locale)), '[]'::jsonb)
  );
end $$;

-- Admin: change one text. The same as shipped removes the change.
create or replace function public.admin_texts_save(p_admin uuid, p_key text, p_locale text, p_value text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  shipped text;
  v       text := btrim(coalesce(p_value, ''), E' \t\r\n');
begin
  perform private.require_admin(p_admin);
  select value into shipped from public.app_text_defaults where key = p_key and locale = p_locale;
  if shipped is null then raise exception 'NOT_FOUND' using errcode = 'P0002'; end if;
  if v = '' or char_length(v) > 30000 then raise exception 'INVALID_INPUT' using errcode = '22023'; end if;
  if private.text_placeholders(v) is distinct from private.text_placeholders(shipped) then
    raise exception 'PLACEHOLDERS';
  end if;

  if v = shipped then
    delete from public.app_texts where key = p_key and locale = p_locale;
  else
    insert into public.app_texts (key, locale, value, updated_at, updated_by)
    values (p_key, p_locale, v, now(), p_admin)
    on conflict (key, locale) do update set value = excluded.value, updated_at = now(), updated_by = p_admin;
  end if;
  perform private.admin_log(p_admin, 'texts.save', left(p_key, 100), jsonb_build_object('locale', p_locale, 'chars', char_length(v)));
  return jsonb_build_object('key', p_key, 'locale', p_locale, 'value', case when v = shipped then null else v end);
end $$;

-- Admin: back to the shipped text (also clears an orphaned change).
create or replace function public.admin_texts_reset(p_admin uuid, p_key text, p_locale text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.require_admin(p_admin);
  delete from public.app_texts where key = p_key and locale = p_locale;
  perform private.admin_log(p_admin, 'texts.reset', left(p_key, 100), jsonb_build_object('locale', p_locale));
  return jsonb_build_object('key', p_key, 'locale', p_locale, 'value', null);
end $$;

-- Admin: upload the catalogue after a release (scripts/texts-catalog.ts). Replaces
-- the shipped texts; Claudia's changes are kept.
create or replace function public.admin_texts_catalog(p_admin uuid, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  n int;
begin
  perform private.require_admin(p_admin);
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 or jsonb_array_length(p_rows) > 5000 then
    raise exception 'INVALID_INPUT' using errcode = '22023';
  end if;
  delete from public.app_text_defaults;
  insert into public.app_text_defaults (key, locale, value)
  select r ->> 'key', r ->> 'locale', r ->> 'value'
  from jsonb_array_elements(p_rows) r;
  get diagnostics n = row_count;
  perform private.admin_log(p_admin, 'texts.catalog', null, jsonb_build_object('rows', n));
  return jsonb_build_object('rows', n);
end $$;

revoke all on function public.admin_texts_list(uuid, text) from public, anon, authenticated;
revoke all on function public.admin_texts_save(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.admin_texts_reset(uuid, text, text) from public, anon, authenticated;
revoke all on function public.admin_texts_catalog(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.admin_texts_list(uuid, text) to service_role;
grant execute on function public.admin_texts_save(uuid, text, text, text) to service_role;
grant execute on function public.admin_texts_reset(uuid, text, text) to service_role;
grant execute on function public.admin_texts_catalog(uuid, jsonb) to service_role;
