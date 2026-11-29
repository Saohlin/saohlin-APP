begin;
select plan(19);

insert into auth.users (id, email, raw_app_meta_data) values
  ('00000000-0000-0000-0000-0000000000ad', 'admin@test.local', '{"saohlin_admin": true}'),
  ('00000000-0000-0000-0000-0000000000c3', 'user@test.local', '{}');

-- The catalogue, as uploaded after a release.
set local role service_role;
select is(public.admin_texts_catalog('00000000-0000-0000-0000-0000000000ad', '[
  {"key":"membership.gateTitle","locale":"cs","value":"Vítej v SAOHLIN"},
  {"key":"membership.renewNoteWithPrice","locale":"cs","value":"Předplatné {price} měsíčně se obnovuje automaticky."},
  {"key":"membership.gateTitle","locale":"en","value":"Welcome to SAOHLIN"},
  {"key":"legal:terms","locale":"cs","value":"# Obchodní podmínky\n\n## 1. Provozovatel"}
]'::jsonb) ->> 'rows', '4', 'the catalogue is uploaded');
select throws_ok($$ select public.admin_texts_catalog('00000000-0000-0000-0000-0000000000c3', '[{"key":"a.b","locale":"cs","value":"x"}]') $$,
  '42501', null, 'only an admin uploads the catalogue');
select throws_ok($$ select public.admin_texts_catalog('00000000-0000-0000-0000-0000000000ad', '[{"key":"Bad Key","locale":"cs","value":"x"}]') $$,
  '23514', null, 'keys must look like i18n paths or legal documents');

-- Listing.
select is(jsonb_array_length(public.admin_texts_list('00000000-0000-0000-0000-0000000000ad', 'cs') -> 'texts'), 3, 'three Czech texts');
select is(public.admin_texts_list('00000000-0000-0000-0000-0000000000ad', 'cs') #> '{texts,2,placeholders}', '["price"]'::jsonb,
  'the placeholders are shown to the editor');

-- Saving a change.
select is(public.admin_texts_save('00000000-0000-0000-0000-0000000000ad', 'membership.gateTitle', 'cs', '  Vítej, krásná duše ') ->> 'value',
  'Vítej, krásná duše', 'a change is saved, trimmed');
select is(public.admin_texts_save('00000000-0000-0000-0000-0000000000ad', 'membership.renewNoteWithPrice', 'cs',
  'Za {price} měsíčně. Obnovuje se samo.') ->> 'value', 'Za {price} měsíčně. Obnovuje se samo.', 'placeholders kept: saved');
select throws_ok($$ select public.admin_texts_save('00000000-0000-0000-0000-0000000000ad', 'membership.renewNoteWithPrice', 'cs', 'Obnovuje se samo.') $$,
  'P0001', 'PLACEHOLDERS', 'a missing placeholder is refused');
select throws_ok($$ select public.admin_texts_save('00000000-0000-0000-0000-0000000000ad', 'membership.gateTitle', 'cs', 'Ahoj {name}') $$,
  'P0001', 'PLACEHOLDERS', 'an invented placeholder is refused');
select throws_ok($$ select public.admin_texts_save('00000000-0000-0000-0000-0000000000ad', 'no.such', 'cs', 'x') $$,
  'P0002', null, 'an unknown text is refused');
select throws_ok($$ select public.admin_texts_save('00000000-0000-0000-0000-0000000000ad', 'membership.gateTitle', 'cs', '   ') $$,
  '22023', null, 'an empty text is refused');
select throws_ok($$ select public.admin_texts_save('00000000-0000-0000-0000-0000000000c3', 'membership.gateTitle', 'cs', 'x') $$,
  '42501', null, 'only an admin saves');
reset role;

-- Everyone reads the changes; nobody but the admin API writes them.
set local role anon;
select is((select value from public.app_texts where key = 'membership.gateTitle' and locale = 'cs'), 'Vítej, krásná duše',
  'the app reads the change before sign-in');
select throws_ok($$ insert into public.app_texts (key, locale, value) values ('membership.gateTitle', 'cs', 'hack') $$,
  '42501', null, 'the app cannot write texts');
select throws_ok($$ select * from public.app_text_defaults $$, '42501', null, 'the catalogue is admin only');
reset role;

-- Back to the shipped text: by saving it unchanged, or by reset.
set local role service_role;
select is(public.admin_texts_save('00000000-0000-0000-0000-0000000000ad', 'membership.gateTitle', 'cs', 'Vítej v SAOHLIN') ->> 'value',
  null, 'saving the shipped text removes the change');
select public.admin_texts_reset('00000000-0000-0000-0000-0000000000ad', 'membership.renewNoteWithPrice', 'cs');
reset role;
select is((select count(*)::int from public.app_texts), 0, 'reset removes the change');

-- A new catalogue keeps changes; a change to a removed text shows as an orphan.
set local role service_role;
select public.admin_texts_save('00000000-0000-0000-0000-0000000000ad', 'membership.gateTitle', 'en', 'Hello');
select public.admin_texts_catalog('00000000-0000-0000-0000-0000000000ad',
  '[{"key":"membership.renamed","locale":"en","value":"Welcome"}]'::jsonb);
select is(public.admin_texts_list('00000000-0000-0000-0000-0000000000ad', 'en') #>> '{orphans,0,key}', 'membership.gateTitle',
  'a change to a text no longer shipped is listed as an orphan');
reset role;
select ok((select count(*) from ops.admin_log where action like 'texts.%') >= 5, 'every change is in the admin log');

select * from finish();
rollback;
