-- ============================================================================
-- GGO Time Management — manager corrections + guards against lost/inflated time
--
-- 1. total_hours is always computed by the database from clock_in/clock_out.
-- 2. Managers (own team) and admins can ADD and DELETE shifts for their people,
--    not only edit them (the Timesheets page uses this).
-- 3. A shift added by a manager does not start a live disposition timeline.
-- 4. Edits by someone other than the agent may not overlap another shift.
-- 5. Every change to a shift's times, and every delete, goes to the audit log
--    (before, only the first clock-out was logged, so 70 shifts were stretched
--    by stale Time Clock tabs without a trace).
-- 6. Auto clock-out also looks at shifts older than 48 h (a shift that slipped
--    past it for any reason would otherwise stay open forever).
-- 7. Every 5 minutes: anyone changing their status while NOT clocked in gets a
--    reminder; their managers are told once it has happened twice (each at
--    most once per 3 hours).
-- ============================================================================

-- 1. Hours from times, always ----------------------------------------------
create or replace function public.fn_time_entry_hours()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.clock_in is not null and new.clock_out is not null then
    if new.clock_out < new.clock_in and auth.uid() is not null then
      raise exception 'Clock-out must be after clock-in';
    end if;
    new.total_hours := round(greatest(0, extract(epoch from (new.clock_out - new.clock_in)) / 3600)::numeric, 2);
  end if;
  return new;
end;
$$;

drop trigger if exists time_entry_hours on public.time_entries;
create trigger time_entry_hours
  before insert or update of clock_in, clock_out on public.time_entries
  for each row execute function public.fn_time_entry_hours();

-- 2. Managers may add and delete shifts for their own team -------------------
drop policy if exists time_entries_insert_team on public.time_entries;
create policy time_entries_insert_team on public.time_entries
  for insert to authenticated
  with check (
    status = 'completed'
    and user_id <> auth.uid()
    and (public.is_admin()
         or ((select role from public.profiles where id = auth.uid()) = 'manager' and public.same_team(user_id)))
  );

drop policy if exists time_entries_delete_team on public.time_entries;
create policy time_entries_delete_team on public.time_entries
  for delete to authenticated
  using (
    user_id <> auth.uid()
    and (public.is_admin()
         or ((select role from public.profiles where id = auth.uid()) = 'manager' and public.same_team(user_id)))
  );

-- 3. A shift added after the fact gets no live timeline ----------------------
create or replace function public.fn_seg_on_clockin()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status is distinct from 'completed' then
    perform public.fn_sync_disposition(new.user_id, new.id, 'Active');
  end if;
  return new;
end;
$$;

-- 4. Corrections may not overlap another shift -------------------------------
-- The agent's own clock in/out and the server's jobs are not checked: office
-- PC clocks run ~77 s fast, so a quick clock-out/clock-in can touch by seconds.
create or replace function public.fn_no_overlap_on_edit()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or new.user_id = auth.uid() then
    return new;
  end if;
  if exists (
    select 1 from public.time_entries o
     where o.user_id = new.user_id and o.id <> new.id
       and o.clock_in < coalesce(new.clock_out, now())
       and coalesce(o.clock_out, now()) > new.clock_in
  ) then
    raise exception 'This overlaps another shift for this person. Fix or delete that shift first.';
  end if;
  return new;
end;
$$;

drop trigger if exists no_overlap_on_edit on public.time_entries;
create trigger no_overlap_on_edit
  before insert or update of clock_in, clock_out on public.time_entries
  for each row execute function public.fn_no_overlap_on_edit();

-- 5. Audit every change ------------------------------------------------------
create or replace function public.fn_audit_time_entries()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    insert into public.audit_logs (user_id, action, resource_type, resource_id, new_value)
    values (auth.uid(),
            case when new.status = 'completed' then 'add_time_entry' else 'clock_in' end,
            'time_entry', new.id::text,
            jsonb_build_object('user_id', new.user_id, 'clock_in', new.clock_in, 'clock_out', new.clock_out,
                               'lat', new.clock_in_lat, 'lng', new.clock_in_lng));
  elsif tg_op = 'UPDATE' and new.status = 'completed' and old.status is distinct from 'completed' then
    insert into public.audit_logs (user_id, action, resource_type, resource_id, new_value)
    values (auth.uid(), 'clock_out', 'time_entry', new.id::text,
            jsonb_build_object('clock_out', new.clock_out, 'total_hours', new.total_hours));
  elsif tg_op = 'UPDATE' and (new.clock_in is distinct from old.clock_in or new.clock_out is distinct from old.clock_out) then
    insert into public.audit_logs (user_id, action, resource_type, resource_id, old_value, new_value)
    values (auth.uid(), 'edit_time_entry', 'time_entry', new.id::text,
            jsonb_build_object('user_id', old.user_id, 'clock_in', old.clock_in, 'clock_out', old.clock_out, 'total_hours', old.total_hours),
            jsonb_build_object('clock_in', new.clock_in, 'clock_out', new.clock_out, 'total_hours', new.total_hours));
  elsif tg_op = 'DELETE' then
    insert into public.audit_logs (user_id, action, resource_type, resource_id, old_value)
    values (auth.uid(), 'delete_time_entry', 'time_entry', old.id::text,
            jsonb_build_object('user_id', old.user_id, 'clock_in', old.clock_in, 'clock_out', old.clock_out, 'total_hours', old.total_hours));
  end if;
  return coalesce(new, old);
end;
$$;

drop trigger if exists audit_time_entries on public.time_entries;
create trigger audit_time_entries
  after insert or update or delete on public.time_entries
  for each row execute function public.fn_audit_time_entries();

-- 6. Auto clock-out: look back 14 days, not 48 hours -------------------------
create or replace function public.fn_run_auto_clockout()
returns void language plpgsql security definer set search_path = public as $function$
declare
  r record; v_end timestamptz; v_last_working timestamptz; v_last_act timestamptz;
  v_waiting public.time_prompts; v_out timestamptz; v_next timestamptz; v_local text;
  v_offline uuid := (select id from public.status_types where name = 'Offline' limit 1);
begin
  for r in
    select e.id, e.user_id, e.clock_in, p.department_id,
           coalesce(nullif(trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')), ''), p.email) as person
      from public.time_entries e join public.profiles p on p.id = e.user_id
     where e.status <> 'completed'
       and e.clock_in > now() - interval '14 days'
       for update of e skip locked
  loop
    v_end := public.fn_shift_end(r.clock_in);
    if now() < v_end + interval '30 minutes' then continue; end if;
    select max(answered_at) into v_last_working from public.time_prompts where entry_id = r.id and answer = 'working';
    select max(started_at) into v_last_act from public.time_entry_breaks where time_entry_id = r.id;
    select * into v_waiting from public.time_prompts where entry_id = r.id and answer is null;
    v_out := least(now(), greatest(v_end, r.clock_in, coalesce(v_last_working, '-infinity'), coalesce(v_last_act, '-infinity')));
    if v_waiting.id is not null then
      if now() >= v_waiting.asked_at + interval '30 minutes' then
        update public.time_entries
           set clock_out = v_out, status = 'completed',
               total_hours = round((extract(epoch from (v_out - clock_in)) / 3600)::numeric, 2),
               auto_closed = true, auto_close_reason = 'no_reply'
         where id = r.id;
        update public.user_presence set status_type_id = v_offline, updated_at = now()
         where user_id = r.user_id and v_offline is not null;
        v_local := to_char(v_out at time zone 'Africa/Cairo', 'HH24:MI');
        insert into public.notifications (user_id, title, body, type)
        values (r.user_id, 'You were clocked out at ' || v_local,
                'Nobody answered "Still working?", so your shift was closed at ' || v_local || ' (Cairo time). Tell your manager if that is wrong.',
                'time_auto_clockout');
        insert into public.notifications (user_id, title, body, type)
        select mgr.id, r.person || ' was clocked out at ' || v_local,
               'They did not answer "Still working?" after their shift.', 'time_auto_clockout'
          from public.profiles mgr
         where mgr.is_active = true and mgr.id <> r.user_id
           and (mgr.role in ('admin', 'owner') or (mgr.role = 'manager' and mgr.department_id is not distinct from r.department_id));
      end if;
    else
      v_next := case when v_last_working is null then v_end + interval '30 minutes' else v_last_working + interval '30 minutes' end;
      if now() >= v_next then
        insert into public.time_prompts (entry_id, user_id) values (r.id, r.user_id) on conflict do nothing;
        insert into public.notifications (user_id, title, body, type)
        values (r.user_id, 'Still working?',
                'Answer within 30 minutes on the Time Clock page, or you will be clocked out at '
                  || to_char(v_out at time zone 'Africa/Cairo', 'HH24:MI') || ' (Cairo time).',
                'time_still_working');
      end if;
    end if;
  end loop;
end;
$function$;

-- 7. Working but not clocked in ----------------------------------------------
-- Someone changed their status 10–60 minutes ago, was not on a shift at that
-- moment, still is not, and still is not Offline. Only people who used the
-- time clock in the last 14 days count (so managers who never clock in are
-- left alone). The 10-minute wait skips the normal "log in, then clock in".
create or replace function public.fn_check_not_clocked_in()
returns void language plpgsql security definer set search_path = public as $$
declare
  r record;
  v_count int;
  v_offline uuid := (select id from public.status_types where name = 'Offline' limit 1);
begin
  for r in
    select distinct on (l.user_id) l.user_id, l.started_at, st.name as status_name, p.department_id,
           coalesce(nullif(trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')), ''), p.email) as person
      from public.presence_log l
      join public.status_types st on st.id = l.status_type_id
      join public.profiles p on p.id = l.user_id
     where l.started_at between now() - interval '60 minutes' and now() - interval '10 minutes'
       and l.status_type_id is distinct from v_offline
       and p.is_active = true
     order by l.user_id, l.started_at desc
  loop
    -- on a shift at that moment, or now
    if exists (select 1 from public.time_entries e
                where e.user_id = r.user_id
                  and e.clock_in <= r.started_at + interval '2 minutes'
                  and coalesce(e.clock_out, now()) >= r.started_at) then continue; end if;
    if exists (select 1 from public.time_entries e where e.user_id = r.user_id and e.status <> 'completed') then continue; end if;
    -- gone Offline since
    if exists (select 1 from public.user_presence up where up.user_id = r.user_id and up.status_type_id = v_offline) then continue; end if;
    -- does not use the time clock
    if not exists (select 1 from public.time_entries e where e.user_id = r.user_id and e.clock_in > now() - interval '14 days') then continue; end if;
    -- the agent: a reminder, at most once per 3 hours
    if not exists (select 1 from public.notifications n
                    where n.user_id = r.user_id and n.type = 'time_not_clocked_in'
                      and n.created_at > now() - interval '3 hours') then
      insert into public.notifications (user_id, title, body, type)
      values (r.user_id, 'You are not clocked in',
              'Your status is ' || r.status_name || ' but you are not clocked in, so this time is not being recorded. '
                || 'Open Time Clock and clock in. If it says you are already clocked in, reload the page.',
              'time_not_clocked_in');
    end if;

    -- managers: only once the agent has changed status at least twice off the
    -- clock in the last 2 hours (a single early log-in is normal), at most once
    -- per agent per 3 hours
    select count(*) into v_count
      from public.presence_log l
     where l.user_id = r.user_id
       and l.started_at > now() - interval '2 hours'
       and l.status_type_id is distinct from v_offline
       and not exists (select 1 from public.time_entries e
                        where e.user_id = l.user_id
                          and e.clock_in <= l.started_at + interval '2 minutes'
                          and coalesce(e.clock_out, now()) >= l.started_at);
    if v_count >= 2 and not exists (
         select 1 from public.notifications n
          where n.type = 'time_not_clocked_in_mgr'
            and n.title = r.person || ' is working but not clocked in'
            and n.created_at > now() - interval '3 hours') then
      insert into public.notifications (user_id, title, body, type)
      select mgr.id, r.person || ' is working but not clocked in',
             'They have changed status ' || v_count || ' times since '
               || to_char((now() - interval '2 hours') at time zone 'Africa/Cairo', 'HH24:MI')
               || ' (Cairo time), most recently to ' || r.status_name || ', and have no open shift.',
             'time_not_clocked_in_mgr'
        from public.profiles mgr
       where mgr.is_active = true and mgr.id <> r.user_id
         and (mgr.role in ('admin', 'owner') or (mgr.role = 'manager' and mgr.department_id is not distinct from r.department_id));
    end if;
  end loop;
end;
$$;

revoke execute on function public.fn_check_not_clocked_in() from public, anon, authenticated;
revoke execute on function public.fn_no_overlap_on_edit() from public, anon, authenticated;

create index if not exists idx_presence_log_started on public.presence_log (started_at);

select cron.unschedule(jobid) from cron.job where command like '%fn_check_not_clocked_in%';
select cron.schedule('not-clocked-in-check', '*/5 * * * *', $$ select public.fn_check_not_clocked_in(); $$);
