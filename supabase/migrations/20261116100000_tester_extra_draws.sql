-- Testers may draw more than one card a day (Asma, 16 Nov 2026), so they can
-- try card readings on several cards. Everyone else keeps one card per Prague
-- day, exactly as before.
--
-- card_draws.extra marks a tester's second and later draws of a day. The
--   one-per-day rule becomes a unique index over the ordinary draws only.
-- card_today() returns the newest draw of the day (for everyone but testers
--   that is the only one).
-- draw_card(): a tester who already drew today gets a new draw (extra) for
--   the card asked for. Testers are set with ops.set_tester(email).
-- Nothing else changes: card_reading works on any of the user's draws.

alter table public.card_draws add column extra boolean not null default false;
alter table public.card_draws drop constraint card_draws_one_per_day;
create unique index card_draws_one_per_day on public.card_draws (user_id, draw_day) where not extra;

create or replace function public.card_today()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  d   public.card_draws;
begin
  if uid is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;
  select * into d from public.card_draws
  where user_id = uid and draw_day = private.card_day()
  order by drawn_at desc, extra desc
  limit 1;
  if not found then
    return null;
  end if;
  return private.card_draw_json(d, false);
end $$;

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

revoke all on function public.card_today() from public, anon;
revoke all on function public.draw_card(uuid) from public, anon;
grant execute on function public.card_today() to authenticated;
grant execute on function public.draw_card(uuid) to authenticated;
