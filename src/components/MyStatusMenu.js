// src/components/MyStatusMenu.js
// Header control letting ANY signed-in user set their own presence status. Shows
// a colored dot for the current status; clicking opens a dropdown of all statuses
// (plus an optional custom note when the org allows it). Reads/writes through the
// global PresenceProvider. Renders nothing until presence is enabled.

import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { usePresence } from '../context/PresenceContext';
import { useToast } from '../context/ToastContext';
import { useAuth } from '../hooks/useAuth';
import { supabase } from '../supabaseClient';

// Statuses that should prompt the user for a note (e.g. what the meeting is about).
const NOTE_STATUSES = ['in meeting', 'coaching'];
const needsNote = (name) => NOTE_STATUSES.includes((name || '').toLowerCase());

export default function MyStatusMenu() {
  const { enabled, statusTypes, myPresence, statusById, setMyStatus, settings } = usePresence();
  const toast = useToast();
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  // Whether I have an open shift, checked each time the menu opens. A status
  // change while not clocked in is not recorded on any timesheet, so say so.
  const [clockedIn, setClockedIn] = useState(null); // null = unknown
  useEffect(() => {
    if (!open || !user?.id) return undefined;
    let cancelled = false;
    supabase
      .from('time_entries')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .in('status', ['active', 'on_break'])
      .then(({ count, error }) => {
        if (!cancelled) setClockedIn(error ? null : (count || 0) > 0);
      });
    return () => {
      cancelled = true;
    };
  }, [open, user?.id]);
  const [note, setNote] = useState('');
  const ref = useRef(null);
  const noteInputRef = useRef(null);

  // Keep the note field in sync with the server value.
  useEffect(() => {
    setNote(myPresence?.custom_note || '');
  }, [myPresence]);

  // Close on outside click.
  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  if (!enabled) return null;

  const current = myPresence ? statusById(myPresence.status_type_id) : null;
  const color = current?.color || '#6B7280';
  // Notes are shown for meeting/coaching regardless of the free-notes toggle.
  const showNote = settings.allow_custom_notes || needsNote(current?.name);

  const pick = (st) => {
    const includeNote = settings.allow_custom_notes || needsNote(st.name);
    setMyStatus(st.id, includeNote ? note : undefined).then(({ error } = {}) => {
      if (error) toast.error(`Status not saved — please try again. (${error.message})`);
    });
    if (needsNote(st.name)) {
      // Keep the menu open so they can type what the meeting/coaching is about.
      setTimeout(() => noteInputRef.current?.focus(), 0);
    } else {
      setOpen(false);
    }
  };
  const saveNote = () => {
    if (current) setMyStatus(current.id, note);
  };

  return (
    <div className="mystatus" ref={ref}>
      <style>{`
        .mystatus { position: relative; }
        .mystatus__btn {
          background: none; border: none; cursor: pointer; padding: 6px;
          display: inline-flex; align-items: center; justify-content: center;
        }
        .mystatus__dot {
          width: 12px; height: 12px; border-radius: 50%;
          box-shadow: 0 0 0 2px var(--bg-card);
        }
        .mystatus__menu {
          position: absolute; right: 0; top: calc(100% + 8px);
          width: 220px; background: var(--bg-card);
          border: 1px solid var(--border-color); border-radius: var(--radius);
          box-shadow: 0 14px 40px rgba(0,0,0,0.35); padding: 8px; z-index: 2600;
        }
        .mystatus__title {
          font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em;
          color: var(--text-muted); padding: 4px 8px 8px;
        }
        .mystatus__opt {
          display: flex; align-items: center; gap: 9px; width: 100%;
          background: none; border: none; cursor: pointer; text-align: left;
          padding: 8px; border-radius: var(--radius-sm); color: var(--text-primary);
          font-size: 14px;
        }
        .mystatus__opt:hover { background: rgba(127,127,127,0.12); }
        .mystatus__check { margin-left: auto; color: var(--text-secondary); }
        .mystatus__warn {
          margin: 0 4px 8px; padding: 8px; border-radius: var(--radius-sm);
          background: rgba(240,136,139,0.14); color: var(--text-primary); font-size: 12.5px; line-height: 1.4;
        }
        .mystatus__warn a { font-weight: 600; }
        .mystatus__note { padding: 8px 6px 4px; border-top: 1px solid var(--border-color); margin-top: 6px; }
        .mystatus__note .input { font-size: 13px; }
      `}</style>

      <button
        className="mystatus__btn"
        title={current ? `Status: ${current.name}` : 'Set your status'}
        aria-label="Set your status"
        onClick={() => setOpen((o) => !o)}
      >
        <span className="mystatus__dot" style={{ background: color }} />
      </button>

      {open && (
        <div className="mystatus__menu">
          <div className="mystatus__title">Set your status</div>
          {clockedIn === false && (
            <div className="mystatus__warn">
              You're not clocked in, so this time isn't recorded.{' '}
              <Link to="/timeclock" onClick={() => setOpen(false)}>
                Clock in
              </Link>
            </div>
          )}
          {statusTypes.map((st) => (
            <button key={st.id} className="mystatus__opt" onClick={() => pick(st)}>
              <span className="mystatus__dot" style={{ background: st.color }} />
              <span>
                {st.emoji} {st.name}
              </span>
              {current?.id === st.id && <span className="mystatus__check">✓</span>}
            </button>
          ))}
          {showNote && (
            <div className="mystatus__note">
              <input
                ref={noteInputRef}
                className="input"
                placeholder={needsNote(current?.name) ? 'Add a note (e.g. topic)…' : 'Add a note…'}
                maxLength={80}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onBlur={saveNote}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    saveNote();
                    setOpen(false);
                  }
                }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
