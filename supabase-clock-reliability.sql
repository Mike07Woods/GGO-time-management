-- supabase-clock-reliability.sql
-- Fixes for clock-in / disposition lag and "didn't register" reports (2026-12-10).
-- Safe to re-run.
--
-- 1. time_entry_breaks had no index for "my / everyone's segments since today",
--    so every Time Clock / Team Status / Reports load scanned the whole table
--    (~43k rows, 270k full scans so far; slowest seen 7.2 s).
-- 2. Nothing stopped a second open shift for the same person. An agent with two
--    tabs open clocked in on both (two overlapping shifts and double-counted time).
--    This trigger refuses the second one; the app shows "You are already clocked in".

-- 1) Indexes -------------------------------------------------------------------
create index if not exists idx_teb_user_started
  on public.time_entry_breaks (user_id, started_at desc);

create index if not exists idx_teb_started
  on public.time_entry_breaks (started_at);

-- Open-shift lookups (fn_seg_on_presence runs this on every disposition change).
create index if not exists idx_time_entries_user_open
  on public.time_entries (user_id, clock_in desc)
  where status <> 'completed';

-- 2) One open shift per person ---------------------------------------------------
create or replace function public.fn_one_open_shift()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status is distinct from 'completed' then
    -- Serialize concurrent clock-ins for the same user (two tabs clicking at once).
    perform pg_advisory_xact_lock(hashtextextended('open_shift:' || new.user_id::text, 0));
    if exists (
      select 1 from public.time_entries
       where user_id = new.user_id
         and status <> 'completed'
         and id is distinct from new.id
    ) then
      raise exception 'You are already clocked in.' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

revoke execute on function public.fn_one_open_shift() from public, anon, authenticated;

drop trigger if exists one_open_shift on public.time_entries;
create trigger one_open_shift
  before insert on public.time_entries
  for each row execute function public.fn_one_open_shift();
