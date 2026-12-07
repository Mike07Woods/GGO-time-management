-- ============================================================================
-- GGO Time Management — Teams
-- Run once in the Supabase SQL Editor (after supabase-department-managers.sql
-- and supabase-security-hardening.sql). Safe to re-run.
--
-- A team is a hand-picked group of people, independent of departments: people
-- from any department can be on it, a person can be on several teams, and a team
-- can have several managers. A manager's team scope is everyone in the
-- departments they manage PLUS everyone on the teams they manage.
-- ============================================================================

create extension if not exists pgcrypto;

create table if not exists public.teams (
  id          uuid default gen_random_uuid() primary key,
  name        text not null,
  description text,
  created_at  timestamptz default now()
);

create table if not exists public.team_members (
  team_id    uuid not null references public.teams (id) on delete cascade,
  user_id    uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz default now(),
  primary key (team_id, user_id)
);

create table if not exists public.team_managers (
  team_id    uuid not null references public.teams (id) on delete cascade,
  user_id    uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz default now(),
  primary key (team_id, user_id)
);

create index if not exists idx_team_members_user on public.team_members (user_id);
create index if not exists idx_team_managers_user on public.team_managers (user_id);

-- RLS: everyone signed in can read (pages + each manager's own scope); only
-- admins/owners can create, edit or delete teams and their memberships.
alter table public.teams enable row level security;
alter table public.team_members enable row level security;
alter table public.team_managers enable row level security;

drop policy if exists teams_select on public.teams;
create policy teams_select on public.teams for select to authenticated using (true);
drop policy if exists teams_manage on public.teams;
create policy teams_manage on public.teams for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists team_members_select on public.team_members;
create policy team_members_select on public.team_members for select to authenticated using (true);
drop policy if exists team_members_manage on public.team_members;
create policy team_members_manage on public.team_members for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists team_managers_select on public.team_managers;
create policy team_managers_select on public.team_managers for select to authenticated using (true);
drop policy if exists team_managers_manage on public.team_managers;
create policy team_managers_manage on public.team_managers for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- same_team(): extend the manager's scope to the teams they manage, so team
-- managers get the same powers as department managers (see team timesheets,
-- create shifts, correct time entries) for their team members.
create or replace function public.same_team(target uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select case
    when target is null then true
    when target = auth.uid() then true
    else exists (
      select 1
      from public.profiles me
      join public.profiles tgt on tgt.id = target
      where me.id = auth.uid()
        and me.role = 'manager'
        and (
          tgt.department_id in (
            select dm.department_id from public.department_managers dm where dm.user_id = me.id
          )
          or exists (
            select 1
            from public.team_managers tmg
            join public.team_members tmb on tmb.team_id = tmg.team_id
            where tmg.user_id = me.id and tmb.user_id = tgt.id
          )
        )
    )
  end;
$$;

-- ============================================================================
-- DONE. Create teams on the Teams page (admins/owners).
-- ============================================================================
