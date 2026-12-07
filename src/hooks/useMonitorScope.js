// src/hooks/useMonitorScope.js
// Helper for team-scoping pages. Two kinds of user are restricted to "their
// team" and get `scoped = true`:
//   - monitors  -> their own department (read-only)
//   - managers  -> everyone in the departments they are assigned to manage
//                  (department_managers) plus everyone on the teams they
//                  manage (team_managers / team_members); none = no team
// Returns the team's member ids + a display name so pages can filter their
// queries (e.g. .in('user_id', memberIds)). `memberIds` always includes the
// viewer; `teamMemberIds` is the same list without forcing the viewer in, for
// pages that list the team itself (Team Status, Directory). For everyone else (employees, admins,
// owners) scoped=false and memberIds=null, so callers simply skip filtering.
// `isMonitor` is still returned because monitors are additionally read-only.

import { useEffect, useState } from 'react';
import { useAuth } from './useAuth';
import { useRole } from './useRole';
import { supabase } from '../supabaseClient';

export function useMonitorScope() {
  const { user } = useAuth();
  const { role, isMonitor, getCurrentDepartment } = useRole();
  const ownDept = getCurrentDepartment();
  const isTeamLead = role === 'manager';
  const scoped = isMonitor || isTeamLead;
  const userId = user?.id;

  const [memberIds, setMemberIds] = useState(null); // null until loaded (or not scoped)
  const [teamMemberIds, setTeamMemberIds] = useState(null);
  const [deptIds, setDeptIds] = useState(null);
  const [deptName, setDeptName] = useState('');
  const [ready, setReady] = useState(false); // true once we know the member list (or n/a)

  useEffect(() => {
    if (!scoped || !userId) {
      setMemberIds(null);
      setTeamMemberIds(null);
      setDeptIds(null);
      setDeptName('');
      setReady(true);
      return undefined;
    }
    let active = true;
    setReady(false);
    (async () => {
      // A manager's scope is the department(s) they are assigned to manage plus
      // the teams they manage. Their own profile department does not count:
      // everyone defaults into one department (e.g. Operations), so using it
      // would let managers see each other. Monitors use their own department.
      let list = [];
      let teamIds = [];
      if (isTeamLead) {
        const [dmRes, tmRes] = await Promise.all([
          supabase.from('department_managers').select('department_id').eq('user_id', userId),
          // Fails quietly (empty) until supabase-teams.sql has been run.
          supabase.from('team_managers').select('team_id').eq('user_id', userId),
        ]);
        list = (dmRes.data || []).map((d) => d.department_id);
        teamIds = tmRes.error ? [] : (tmRes.data || []).map((t) => t.team_id);
      } else if (ownDept) {
        list = [ownDept];
      }

      const [pRes, dRes, tmbRes, tRes] = await Promise.all([
        list.length ? supabase.from('profiles').select('id').in('department_id', list) : { data: [] },
        list.length ? supabase.from('departments').select('name').in('id', list) : { data: [] },
        teamIds.length ? supabase.from('team_members').select('user_id').in('team_id', teamIds) : { data: [] },
        teamIds.length ? supabase.from('teams').select('name').in('id', teamIds) : { data: [] },
      ]);
      const members = [
        ...new Set([...(pRes.data || []).map((p) => p.id), ...(tmbRes.data || []).map((m) => m.user_id)]),
      ];
      const names = [...(dRes.data || []), ...(tRes.data || [])].map((d) => d.name).filter(Boolean);
      if (!active) return;
      // A scoped user always sees themselves, even with no team yet. An empty
      // list (rather than null) keeps pages filtered instead of showing everyone.
      setMemberIds([...new Set([...members, userId])]);
      setTeamMemberIds(members);
      setDeptIds(list);
      setDeptName(names.join(', '));
      setReady(true);
    })();
    return () => {
      active = false;
    };
  }, [scoped, isTeamLead, ownDept, userId]);

  return { isMonitor, scoped, monitorDept: ownDept, deptIds, memberIds, teamMemberIds, deptName, ready };
}

export default useMonitorScope;
