-- Unused ingredients back to the store (ඉතුරු බඩු).
-- After an approved list is cooked, the chef writes what was not used. The supervisor
-- (or HR) checks it: approving adds every line to the store (new items are created for
-- things the store did not keep yet), or sends it back to the chef with a reason.

-- Store history gets its own reason for these.
alter table public.stock_moves drop constraint if exists stock_moves_reason_check;
alter table public.stock_moves add constraint stock_moves_reason_check
  check (reason in ('issue', 'receive', 'adjust', 'return'));

create table if not exists public.stock_returns (
  supply_id uuid primary key references public.supply_lists (id) on delete cascade,
  supply_title text not null default '',
  -- [{ "name": text, "unit": text, "qty": number }]
  lines jsonb not null default '[]'::jsonb,
  status text not null check (status in ('pending_supervisor', 'returned_to_chef', 'approved')),
  -- [{ "at", "uid", "name", "role", "action", "note" }]
  history jsonb not null default '[]'::jsonb,
  created_by uuid not null default auth.uid() references public.profiles (id),
  created_by_name text not null default coalesce(public.my_name(), ''),
  created_at bigint not null default (extract(epoch from now()) * 1000)::bigint,
  updated_at bigint not null default (extract(epoch from now()) * 1000)::bigint
);

alter table public.stock_returns enable row level security;

drop policy if exists returns_read on public.stock_returns;
drop policy if exists returns_insert on public.stock_returns;
drop policy if exists returns_update on public.stock_returns;

create policy returns_read on public.stock_returns for select to authenticated using (public.my_role() is not null);
-- Only the chef starts one, for an approved list, waiting for the supervisor.
create policy returns_insert on public.stock_returns for insert to authenticated
  with check (
    public.my_role() = 'chef'
    and status = 'pending_supervisor'
    and created_by = auth.uid()
    and jsonb_array_length(history) = 1
    and exists (select 1 from public.supply_lists s where s.id = supply_id and s.status = 'approved')
  );
-- Every change is checked by guard_return below.
create policy returns_update on public.stock_returns for update to authenticated
  using (public.my_role() is not null) with check (public.my_role() is not null);

-- Allowed steps: chef resends after it came back; supervisor/HR send it back with a reason.
-- Approving only happens inside approve_return(), which also fills the store.
create or replace function public.guard_return() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  r text := my_role();
begin
  if auth.uid() is null then
    return new; -- server (secret key)
  end if;
  if current_setting('app.approving_return', true) = 'on' then
    if old.status <> 'pending_supervisor' or new.status <> 'approved' then
      raise exception 'this step is not allowed';
    end if;
  elsif r = 'chef' and old.status = 'returned_to_chef' and new.status = 'pending_supervisor' then
    null; -- the chef may correct the lines
  elsif r in ('supervisor', 'hr') and old.status = 'pending_supervisor' and new.status = 'returned_to_chef' then
    if new.lines is distinct from old.lines then
      raise exception 'only the chef can change the lines';
    end if;
    if coalesce(btrim(new.history -> -1 ->> 'note'), '') = '' then
      raise exception 'a reason is needed to send it back';
    end if;
  else
    raise exception 'this step is not allowed for %', r;
  end if;

  if jsonb_array_length(new.history) <> jsonb_array_length(old.history) + 1 then
    raise exception 'history must grow by one step';
  end if;
  new.supply_id := old.supply_id;
  new.supply_title := old.supply_title;
  new.created_by := old.created_by;
  new.created_by_name := old.created_by_name;
  new.created_at := old.created_at;
  return new;
end;
$$;

drop trigger if exists guard_return on public.stock_returns;
create trigger guard_return before update on public.stock_returns
  for each row execute function public.guard_return();

-- Supervisor/HR approve: every line goes into the store, then it is marked approved.
-- A line matches a store item by name and unit (g ⇄ kg, ml ⇄ l are converted);
-- anything the store does not keep yet becomes a new store item.
create or replace function public.approve_return(p_supply uuid, p_entry jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  ret stock_returns;
  l jsonb;
  item stock_items;
  amount numeric;
  lname text;
  lunit text;
begin
  if coalesce(my_role(), '') not in ('supervisor', 'hr') then
    raise exception 'only the supervisor or HR can approve';
  end if;
  select * into ret from stock_returns where supply_id = p_supply for update;
  if not found or ret.status <> 'pending_supervisor' then
    raise exception 'nothing waiting to approve';
  end if;
  -- If the list had store items, it must be taken out of the store first,
  -- or what comes back would be counted on top of what never left.
  if not exists (select 1 from stock_issues where supply_id = p_supply) and exists (
    select 1
      from supply_lists sl, jsonb_array_elements(sl.items) it, stock_items si
     where sl.id = p_supply
       and lower(si.name) = lower(btrim(it->>'name'))
       and (si.unit = it->>'unit'
            or (si.unit, it->>'unit') in (('g', 'kg'), ('kg', 'g'), ('ml', 'l'), ('l', 'ml')))
  ) then
    raise exception 'take the list out of the store first';
  end if;

  for l in select * from jsonb_array_elements(ret.lines) loop
    amount := (l->>'qty')::numeric;
    lname := btrim(l->>'name');
    lunit := l->>'unit';
    continue when amount is null or amount <= 0 or lname = '';

    select * into item from stock_items where lower(name) = lower(lname) and unit = lunit;
    if not found then
      select * into item from stock_items where lower(name) = lower(lname) and (
        (lunit = 'g' and unit = 'kg') or (lunit = 'kg' and unit = 'g') or
        (lunit = 'ml' and unit = 'l') or (lunit = 'l' and unit = 'ml'));
      if found then
        amount := case
          when lunit in ('g', 'ml') then amount / 1000
          else amount * 1000 end;
      end if;
    end if;
    if not found then
      -- Kept in the store from now on.
      insert into stock_items (name, unit, qty, min_qty, updated_at)
      values (lname, lunit, 0, 0, (extract(epoch from now()) * 1000)::bigint)
      returning * into item;
    end if;

    perform stock_change(item.id, amount, 'return', ret.supply_title, 'return', p_supply::text);
  end loop;

  perform set_config('app.approving_return', 'on', true);
  update stock_returns
     set status = 'approved',
         history = history || jsonb_build_array(p_entry),
         updated_at = (extract(epoch from now()) * 1000)::bigint
   where supply_id = p_supply;
  perform set_config('app.approving_return', 'off', true);
end;
$$;

revoke all on function public.approve_return(uuid, jsonb) from public;
grant execute on function public.approve_return(uuid, jsonb) to authenticated;

-- ---------------------------------------------------------------- live updates

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'stock_returns'
  ) then
    alter publication supabase_realtime add table public.stock_returns;
  end if;
end $$;
