-- Journal archive, oldest first (Claudia, 18 Oct 2026: "search entries by date or sort them
-- chronologically"). The same rows, summaries and keyset cursor as journal_list, read in the
-- other direction: p_after is the last row of the previous page. A separate function, so
-- journal_list and the app builds that call it are untouched.
create or replace function public.journal_list_oldest(p_after jsonb default null, p_limit int default 30,
                                                      p_shared_only boolean default false)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  uid    uuid := private.require_uid();
  dek    text;
  lim    int := least(greatest(coalesce(p_limit, 30), 1), 50);
  c_date date := '-infinity';
  c_at   timestamptz := '-infinity';
  c_id   uuid := '00000000-0000-0000-0000-000000000000';
  items  jsonb;
  next_cur jsonb;
begin
  if p_after is not null and jsonb_typeof(p_after) <> 'null' then
    begin
      c_date := (p_after ->> 'date')::date;
      c_at   := (p_after ->> 'createdAt')::timestamptz;
      c_id   := (p_after ->> 'id')::uuid;
    exception when others then
      raise exception 'INVALID_INPUT' using errcode = '22023';
    end;
    if jsonb_typeof(p_after) <> 'object' or c_date is null or c_at is null or c_id is null then
      raise exception 'INVALID_INPUT' using errcode = '22023';
    end if;
  end if;
  dek := private.user_dek(uid);

  with page as (
    select e.id, row_number() over (order by e.entry_date, e.created_at, e.id) as rn
    from public.journal_entries e
    where e.user_id = uid and e.deleted_at is null
      and (not coalesce(p_shared_only, false) or e.shared_with_ai)
      and (e.entry_date, e.created_at, e.id) > (c_date, c_at, c_id)
    order by e.entry_date, e.created_at, e.id
    limit lim + 1
  )
  select
    coalesce(jsonb_agg(private.journal_summary(dek, e) order by p.rn) filter (where p.rn <= lim), '[]'),
    (select jsonb_build_object('date', x.entry_date, 'createdAt', x.created_at, 'id', x.id)
     from page q join public.journal_entries x on x.id = q.id
     where q.rn = lim and exists (select 1 from page m where m.rn > lim))
  into items, next_cur
  from page p join public.journal_entries e on e.id = p.id;

  return jsonb_build_object('items', items, 'nextCursor', next_cur);
end $$;

revoke all on function public.journal_list_oldest(jsonb, int, boolean) from public, anon;
grant execute on function public.journal_list_oldest(jsonb, int, boolean) to authenticated;
