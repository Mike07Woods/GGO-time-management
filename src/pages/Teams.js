// src/pages/Teams.js
// Owner/Admin: create hand-picked teams (independent of departments), assign
// one or more managers, and add/remove members. A manager sees everyone on the
// teams they manage, on top of the departments they manage.
// Backed by teams / team_members / team_managers (see supabase-teams.sql).

import React, { useEffect, useMemo, useState } from 'react';
import { UsersRound, Pencil, Trash2, Plus, X } from 'lucide-react';
import { useToast } from '../context/ToastContext';
import { supabase } from '../supabaseClient';
import { SkeletonList } from '../components/Skeleton';

const EMPTY_FORM = { name: '', description: '' };

function personName(p) {
  if (!p) return '—';
  return [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || '—';
}

export default function Teams() {
  const toast = useToast();

  const [teams, setTeams] = useState([]);
  const [people, setPeople] = useState([]);
  const [teamMembers, setTeamMembers] = useState([]); // [{team_id, user_id}]
  const [teamManagers, setTeamManagers] = useState([]); // [{team_id, user_id}]
  const [loading, setLoading] = useState(true);
  const [migrationMissing, setMigrationMissing] = useState(false);

  // Modal (add / edit) + drawer (members)
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState(null); // null = adding
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [drawerTeam, setDrawerTeam] = useState(null);

  async function loadData() {
    setLoading(true);
    const [teamRes, peopleRes, memRes, mgrRes] = await Promise.all([
      supabase.from('teams').select('*').order('name', { ascending: true }),
      supabase
        .from('profiles')
        .select('id, first_name, last_name, email, role')
        .eq('is_active', true)
        .order('first_name', { ascending: true }),
      supabase.from('team_members').select('team_id, user_id'),
      supabase.from('team_managers').select('team_id, user_id'),
    ]);
    // Most likely supabase-teams.sql hasn't been run yet.
    setMigrationMissing(!!teamRes.error);
    setTeams(teamRes.error ? [] : teamRes.data || []);
    setPeople(peopleRes.error ? [] : peopleRes.data || []);
    setTeamMembers(memRes.error ? [] : memRes.data || []);
    setTeamManagers(mgrRes.error ? [] : mgrRes.data || []);
    setLoading(false);
  }

  useEffect(() => {
    loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const peopleById = useMemo(() => {
    const map = {};
    people.forEach((p) => (map[p.id] = p));
    return map;
  }, [people]);

  const managers = useMemo(() => people.filter((p) => p.role === 'manager'), [people]);

  const byTeam = (rows) => {
    const map = {};
    rows.forEach((r) => (map[r.team_id] = map[r.team_id] || []).push(r.user_id));
    return map;
  };
  const membersByTeam = useMemo(() => byTeam(teamMembers), [teamMembers]);
  const managersByTeam = useMemo(() => byTeam(teamManagers), [teamManagers]);

  function openAdd() {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setModalOpen(true);
  }

  function openEdit(team) {
    setEditingId(team.id);
    setForm({ name: team.name || '', description: team.description || '' });
    setModalOpen(true);
  }

  async function saveTeam(e) {
    e.preventDefault();
    if (!form.name.trim()) {
      toast.error('Team name is required.');
      return;
    }
    setSaving(true);
    const payload = { name: form.name.trim(), description: form.description.trim() || null };
    const resp = editingId
      ? await supabase.from('teams').update(payload).eq('id', editingId).select().single()
      : await supabase.from('teams').insert(payload).select().single();
    setSaving(false);
    if (resp.error) {
      toast.error(resp.error.message);
      return;
    }
    setTeams((prev) => {
      if (editingId) return prev.map((t) => (t.id === editingId ? resp.data : t));
      return [...prev, resp.data].sort((a, b) => a.name.localeCompare(b.name));
    });
    setModalOpen(false);
    toast.success(editingId ? 'Team updated' : 'Team created');
  }

  async function deleteTeam(team) {
    if (!window.confirm(`Delete "${team.name}"? Its members and managers are unlinked; nobody's account is affected.`)) return;
    const { error } = await supabase.from('teams').delete().eq('id', team.id);
    if (error) {
      toast.error(error.message);
      return;
    }
    setTeams((prev) => prev.filter((t) => t.id !== team.id));
    setTeamMembers((prev) => prev.filter((r) => r.team_id !== team.id));
    setTeamManagers((prev) => prev.filter((r) => r.team_id !== team.id));
    toast.success('Team deleted');
  }

  // Add/remove a row in team_members or team_managers, optimistically.
  async function addLink(table, setRows, team, userId, msg) {
    if (!userId) return;
    const row = { team_id: team.id, user_id: userId };
    setRows((list) => [...list, row]);
    const { error } = await supabase.from(table).insert(row);
    if (error) {
      setRows((list) => list.filter((r) => !(r.team_id === team.id && r.user_id === userId)));
      toast.error(error.message);
      return;
    }
    toast.success(msg);
  }

  async function removeLink(table, setRows, team, userId, msg) {
    setRows((list) => list.filter((r) => !(r.team_id === team.id && r.user_id === userId)));
    const { error } = await supabase.from(table).delete().eq('team_id', team.id).eq('user_id', userId);
    if (error) {
      setRows((list) => [...list, { team_id: team.id, user_id: userId }]);
      toast.error(error.message);
      return;
    }
    toast.success(msg);
  }

  const addManager = (team, uid) => addLink('team_managers', setTeamManagers, team, uid, 'Manager added');
  const removeManager = (team, uid) => removeLink('team_managers', setTeamManagers, team, uid, 'Manager removed');
  const addMember = (team, uid) => addLink('team_members', setTeamMembers, team, uid, 'Member added');
  const removeMember = (team, uid) => removeLink('team_members', setTeamMembers, team, uid, 'Member removed');

  return (
    <div>
      <div className="page-header">
        <div>
          <h1><UsersRound size={20} /> Teams</h1>
          <p>Group people across departments and assign managers. Managers see their teams on Team Status, Timesheets and Reports.</p>
        </div>
        <button className="btn btn--primary" onClick={openAdd} disabled={migrationMissing}>
          <Plus size={16} /> Add Team
        </button>
      </div>

      {migrationMissing && (
        <div className="alert alert--error">
          Teams need a one-time setup. Run <strong>supabase-teams.sql</strong> in the Supabase SQL Editor, then reload.
        </div>
      )}

      {loading ? (
        <div className="card">
          <SkeletonList />
        </div>
      ) : teams.length === 0 && !migrationMissing ? (
        <div className="card">
          <div className="empty-state">No teams yet — add your first one.</div>
        </div>
      ) : (
        <div className="grid grid--2">
          {teams.map((team) => {
            const members = membersByTeam[team.id] || [];
            const mgrs = managersByTeam[team.id] || [];
            return (
              <div className="card" key={team.id}>
                <div className="row row--between" style={{ alignItems: 'flex-start' }}>
                  <div className="row" style={{ gap: 10 }}>
                    <UsersRound size={20} style={{ color: 'var(--accent-text)' }} />
                    <div>
                      <div style={{ fontWeight: 700, fontSize: 16 }}>{team.name}</div>
                      {team.description && (
                        <div className="dim" style={{ fontSize: 13, marginTop: 2 }}>
                          {team.description}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <button className="btn btn--ghost btn--sm" title="Edit" onClick={() => openEdit(team)}>
                      <Pencil size={15} />
                    </button>
                    <button className="btn btn--danger btn--sm" title="Delete" onClick={() => deleteTeam(team)}>
                      <Trash2 size={15} />
                    </button>
                  </div>
                </div>

                <div className="field" style={{ margin: '14px 0 10px' }}>
                  <label>Managers</label>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                    {mgrs.length === 0 && <span className="dim">Unassigned</span>}
                    {mgrs.map((uid) => (
                      <span key={uid} className="badge badge--teal" style={{ display: 'inline-flex', gap: 4 }}>
                        {personName(peopleById[uid])}
                        <button
                          type="button"
                          title="Remove manager"
                          onClick={() => removeManager(team, uid)}
                          style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer', color: 'inherit' }}
                        >
                          <X size={12} />
                        </button>
                      </span>
                    ))}
                  </div>
                  <select className="select" value="" onChange={(e) => addManager(team, e.target.value)}>
                    <option value="">Add a manager…</option>
                    {managers
                      .filter((m) => !mgrs.includes(m.id))
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          {personName(m)}
                        </option>
                      ))}
                  </select>
                </div>

                <div className="row row--between">
                  <span className="badge badge--gray">
                    {members.length} member{members.length === 1 ? '' : 's'}
                  </span>
                  <button className="btn btn--ghost btn--sm" onClick={() => setDrawerTeam(team)}>
                    View Members
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Add / Edit modal */}
      {modalOpen && (
        <div className="modal-overlay" onClick={() => setModalOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="row row--between" style={{ marginBottom: 14 }}>
              <h2 style={{ fontSize: 18, margin: 0 }}>{editingId ? 'Edit Team' : 'Add Team'}</h2>
              <button className="btn btn--ghost btn--sm" onClick={() => setModalOpen(false)}>
                <X size={16} />
              </button>
            </div>
            <form onSubmit={saveTeam}>
              <div className="field">
                <label>Name *</label>
                <input
                  className="input"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="e.g. Donna's team"
                  autoFocus
                />
              </div>
              <div className="field">
                <label>Description</label>
                <input
                  className="input"
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder="Optional"
                />
              </div>
              <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn btn--ghost" onClick={() => setModalOpen(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn btn--primary" disabled={saving}>
                  {saving ? 'Saving…' : 'Save'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Members drawer */}
      {drawerTeam && (
        <div className="drawer-backdrop" onClick={() => setDrawerTeam(null)}>
          <div className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="row row--between" style={{ marginBottom: 16 }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 16 }}>{drawerTeam.name}</div>
                <div className="dim" style={{ fontSize: 13 }}>
                  {(membersByTeam[drawerTeam.id] || []).length} members
                </div>
              </div>
              <button className="btn btn--ghost btn--sm" onClick={() => setDrawerTeam(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="field" style={{ marginBottom: 16 }}>
              <label>Add member</label>
              <select className="select" value="" onChange={(e) => addMember(drawerTeam, e.target.value)}>
                <option value="">Select a person…</option>
                {people
                  .filter((p) => !(membersByTeam[drawerTeam.id] || []).includes(p.id))
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {personName(p)}
                    </option>
                  ))}
              </select>
            </div>
            {(membersByTeam[drawerTeam.id] || []).length === 0 ? (
              <div className="empty-state">No members on this team.</div>
            ) : (
              <div className="stack">
                {(membersByTeam[drawerTeam.id] || []).map((uid) => {
                  const m = peopleById[uid];
                  return (
                    <div key={uid} className="row row--between" style={{ gap: 10 }}>
                      <div className="row" style={{ gap: 10 }}>
                        <div className="avatar" style={{ width: 32, height: 32, fontSize: 12 }}>
                          {((m?.first_name?.[0] || '') + (m?.last_name?.[0] || '')).toUpperCase() || '?'}
                        </div>
                        <div>
                          <div style={{ fontWeight: 600, fontSize: 14 }}>{personName(m)}</div>
                          <div className="dim" style={{ fontSize: 12, textTransform: 'capitalize' }}>
                            {!m ? 'inactive' : m.role === 'user' ? 'employee' : m.role}
                          </div>
                        </div>
                      </div>
                      <button
                        className="btn btn--ghost btn--sm"
                        title="Remove from team"
                        onClick={() => removeMember(drawerTeam, uid)}
                      >
                        <X size={14} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
