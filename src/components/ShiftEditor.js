// src/components/ShiftEditor.js
// Manager tool on the Timesheets page: list one person's shifts for the week and
// correct them — change clock-in / clock-out, add a missing shift, delete a
// duplicate. Times are entered and shown in Cairo time, like every other time
// the server reports. The database recomputes hours, refuses overlaps, limits
// managers to their own team, and writes every change to the audit log.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '../supabaseClient';
import { useToast } from '../context/ToastContext';

const TZ = 'Africa/Cairo';

// Wall-clock parts of an instant in Cairo.
function cairoParts(date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { y: get('year'), mo: get('month'), d: get('day'), h: get('hour'), mi: get('minute') };
}

// ISO instant -> "YYYY-MM-DDTHH:mm" in Cairo (for <input type="datetime-local">).
function toCairoInput(iso) {
  if (!iso) return '';
  const p = cairoParts(new Date(iso));
  return `${p.y}-${p.mo}-${p.d}T${p.h}:${p.mi}`;
}

// "YYYY-MM-DDTHH:mm" read as Cairo wall-clock time -> ISO instant.
function fromCairoInput(value) {
  if (!value) return null;
  const [date, time] = value.split('T');
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  const asUtc = Date.UTC(y, mo - 1, d, h, mi);
  // Cairo's offset at that moment (handles summer time): compare its wall clock to UTC.
  const offsetAt = (ms) => {
    const p = cairoParts(new Date(ms));
    return Date.UTC(+p.y, +p.mo - 1, +p.d, +p.h, +p.mi) - ms;
  };
  let ms = asUtc - offsetAt(asUtc);
  ms = asUtc - offsetAt(ms);
  return new Date(ms).toISOString();
}

function showCairo(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-GB', {
    timeZone: TZ,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
}

export default function ShiftEditor({ userId, weekStart, onChanged }) {
  const toast = useToast();
  // The toast object is rebuilt on every toast; keep it out of load's deps so an
  // error toast cannot trigger another load (and another toast…).
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const [shifts, setShifts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null); // { id, clockIn, clockOut, open }
  const [adding, setAdding] = useState(null); // { clockIn, clockOut }
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    // Pad a day either side so a shift near midnight is not missed.
    const from = new Date(weekStart);
    from.setDate(from.getDate() - 1);
    const to = new Date(weekStart);
    to.setDate(to.getDate() + 8);
    const { data, error } = await supabase
      .from('time_entries')
      .select('id, clock_in, clock_out, total_hours, status, auto_close_reason')
      .eq('user_id', userId)
      .gte('clock_in', from.toISOString())
      .lt('clock_in', to.toISOString())
      .order('clock_in', { ascending: true });
    if (error) toastRef.current.error(error.message);
    setShifts(data || []);
    setLoading(false);
  }, [userId, weekStart]);

  useEffect(() => {
    load();
    setEditing(null);
    setAdding(null);
  }, [load]);

  const after = async (message) => {
    toast.success(message);
    setEditing(null);
    setAdding(null);
    await load();
    onChanged?.();
  };

  async function saveEdit() {
    const clockIn = fromCairoInput(editing.clockIn);
    const clockOut = editing.open ? null : fromCairoInput(editing.clockOut);
    if (!clockIn || (!editing.open && !clockOut)) {
      toast.error('Enter both times.');
      return;
    }
    if (clockOut && clockOut <= clockIn) {
      toast.error('Clock-out must be after clock-in.');
      return;
    }
    setBusy(true);
    const patch = editing.open ? { clock_in: clockIn } : { clock_in: clockIn, clock_out: clockOut };
    const { data, error } = await supabase
      .from('time_entries')
      .update(patch)
      .eq('id', editing.id)
      .select('id');
    setBusy(false);
    if (error) return toast.error(error.message);
    if (!data?.length) return toast.error('Not saved: you can only correct shifts for your own team.');
    after('Shift updated');
  }

  async function saveNew() {
    const clockIn = fromCairoInput(adding.clockIn);
    const clockOut = fromCairoInput(adding.clockOut);
    if (!clockIn || !clockOut) {
      toast.error('Enter both times.');
      return;
    }
    if (clockOut <= clockIn) {
      toast.error('Clock-out must be after clock-in.');
      return;
    }
    setBusy(true);
    const { error } = await supabase
      .from('time_entries')
      .insert({ user_id: userId, clock_in: clockIn, clock_out: clockOut, status: 'completed' });
    setBusy(false);
    if (error) return toast.error(error.message);
    after('Shift added');
  }

  async function remove(s) {
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Delete the shift starting ${showCairo(s.clock_in)}? This cannot be undone here.`)) return;
    setBusy(true);
    const { data, error } = await supabase.from('time_entries').delete().eq('id', s.id).select('id');
    setBusy(false);
    if (error) return toast.error(error.message);
    if (!data?.length) return toast.error('Not deleted: you can only change shifts for your own team.');
    after('Shift deleted');
  }

  return (
    <div className="card" style={{ marginTop: 18 }}>
      <div className="card__title">
        <span>Shifts this week (Cairo time)</span>
        {!adding && (
          <button
            className="btn btn--ghost btn--sm"
            onClick={() => {
              setEditing(null);
              setAdding({ clockIn: '', clockOut: '' });
            }}
          >
            + Add missing shift
          </button>
        )}
      </div>

      {adding && (
        <div className="row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 14 }}>
          <div className="field" style={{ margin: 0 }}>
            <label>Clock in</label>
            <input
              type="datetime-local"
              className="input"
              value={adding.clockIn}
              onChange={(e) => setAdding((a) => ({ ...a, clockIn: e.target.value }))}
            />
          </div>
          <div className="field" style={{ margin: 0 }}>
            <label>Clock out</label>
            <input
              type="datetime-local"
              className="input"
              value={adding.clockOut}
              onChange={(e) => setAdding((a) => ({ ...a, clockOut: e.target.value }))}
            />
          </div>
          <button className="btn btn--primary btn--sm" disabled={busy} onClick={saveNew}>
            {busy ? 'Saving…' : 'Add shift'}
          </button>
          <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => setAdding(null)}>
            Cancel
          </button>
        </div>
      )}

      {loading ? (
        <div className="dim">Loading…</div>
      ) : shifts.length === 0 ? (
        <div className="empty-state">No shifts this week.</div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Clock in</th>
                <th>Clock out</th>
                <th>Hours</th>
                <th>Note</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {shifts.map((s) => {
                const open = s.status !== 'completed';
                const isEditing = editing?.id === s.id;
                return (
                  <tr key={s.id}>
                    <td>
                      {isEditing ? (
                        <input
                          type="datetime-local"
                          className="input"
                          value={editing.clockIn}
                          onChange={(e) => setEditing((x) => ({ ...x, clockIn: e.target.value }))}
                        />
                      ) : (
                        showCairo(s.clock_in)
                      )}
                    </td>
                    <td>
                      {isEditing && !open ? (
                        <input
                          type="datetime-local"
                          className="input"
                          value={editing.clockOut}
                          onChange={(e) => setEditing((x) => ({ ...x, clockOut: e.target.value }))}
                        />
                      ) : open ? (
                        <span className="badge badge--green">still clocked in</span>
                      ) : (
                        showCairo(s.clock_out)
                      )}
                    </td>
                    <td>{s.total_hours != null ? `${Number(s.total_hours).toFixed(2)}h` : '—'}</td>
                    <td className="dim">
                      {s.auto_close_reason === 'no_reply' ? 'auto clock-out' : ''}
                      {Number(s.total_hours) > 12 ? ' · check: longer than a shift' : ''}
                    </td>
                    <td>
                      {isEditing ? (
                        <div className="row" style={{ gap: 6 }}>
                          <button className="btn btn--primary btn--sm" disabled={busy} onClick={saveEdit}>
                            {busy ? 'Saving…' : 'Save'}
                          </button>
                          <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => setEditing(null)}>
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div className="row" style={{ gap: 6 }}>
                          <button
                            className="btn btn--ghost btn--sm"
                            disabled={busy}
                            onClick={() => {
                              setAdding(null);
                              setEditing({
                                id: s.id,
                                open,
                                clockIn: toCairoInput(s.clock_in),
                                clockOut: toCairoInput(s.clock_out),
                              });
                            }}
                          >
                            Edit
                          </button>
                          <button className="btn btn--danger btn--sm" disabled={busy} onClick={() => remove(s)}>
                            Delete
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
