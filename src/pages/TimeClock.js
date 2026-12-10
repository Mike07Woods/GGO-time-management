// src/pages/TimeClock.js
// Time clock with GPS stamping and break tracking.
//   Clock in  -> capture GPS, create an 'active' time_entries row
//   Break     -> toggle 'on_break' / 'active' with break_start / break_end
//   Clock out -> capture GPS, compute total_hours, mark 'completed'

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../hooks/useAuth';
import { useToast } from '../context/ToastContext';
import { usePresence } from '../context/PresenceContext';
import { useRole } from '../hooks/useRole';
import { Clock } from 'lucide-react';
import { supabase } from '../supabaseClient';
import { SkeletonList } from '../components/Skeleton';
import DepartmentClockBoard from '../components/DepartmentClockBoard';

// Promisified geolocation lookup. Resolves to { lat, lng } or rejects with a message.
// Clock-in/out used to wait for a fresh HIGH-ACCURACY fix (up to 10s, and forever
// while the browser's location prompt sat unanswered) before writing anything —
// agents saw the button hang and clicked again. Now: normal accuracy (desktops
// have no GPS anyway), accept a fix up to 5 min old, and never wait more than
// `maxWaitMs` in total — the punch is saved without coordinates rather than late.
// Rejections carry `code`: 1 = blocked by the user, 2 = unavailable (e.g. Windows
// location services off), 3 = timed out, 'unsupported', 'slow' (our own cap).
function getPosition(maxWaitMs = 3000) {
  const fail = (message, code) => Object.assign(new Error(message), { code });
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(fail('Geolocation is not supported by this browser.', 'unsupported'));
      return;
    }
    const cap = setTimeout(() => reject(fail('Location took too long.', 'slow')), maxWaitMs);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        clearTimeout(cap);
        resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude });
      },
      (err) => {
        clearTimeout(cap);
        reject(fail(err.message || 'Could not get your location.', err.code));
      },
      { enableHighAccuracy: false, timeout: maxWaitMs, maximumAge: 5 * 60000 }
    );
  });
}

// What to tell someone whose location isn't reaching us.
const LOCATION_HELP = {
  prompt: {
    title: 'Allow your location',
    body: 'Your browser is asking to use your location — click "Allow" so your clock-ins and clock-outs are stamped with it.',
  },
  denied: {
    title: 'Your location is blocked',
    body:
      'Your clock-ins and clock-outs are being saved WITHOUT your location. To fix it: click the icon at the left of the ' +
      'web address (padlock / settings) → Site settings → Location → Allow, then press "Re-check".',
  },
  unavailable: {
    title: 'Your location is off',
    body:
      'Your clock-ins and clock-outs are being saved WITHOUT your location. Turn on Windows location: Start → Settings → ' +
      'Privacy & security → Location → turn on "Location services" and "Let apps access your location", then press "Re-check".',
  },
  unsupported: {
    title: 'Location not supported',
    body: 'This browser cannot share your location. Please use Google Chrome or Microsoft Edge.',
  },
};

function formatTime(value) {
  if (!value) return '—';
  return new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

// Pretty-print coordinates, or a dash.
function formatCoords(lat, lng) {
  if (lat == null || lng == null) return '—';
  return `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`;
}

// Dispositions that prompt for a note (what the meeting/coaching is about).
const NOTE_STATUSES = ['in meeting', 'coaching'];

// Just the time (e.g. 9:03 AM).
function hmTime(v) {
  if (!v) return '—';
  return new Date(v).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}
// Duration of a segment (ongoing runs to nowMs).
function durMin(seg, nowMs) {
  const end = seg.ended_at ? new Date(seg.ended_at).getTime() : nowMs;
  const m = Math.max(0, Math.round((end - new Date(seg.started_at).getTime()) / 60000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

export default function TimeClock() {
  const { user } = useAuth();
  const toast = useToast();
  // Dispositions ARE the on-shift controls: clock-in -> Active, then the user
  // sets Break / AFK / Meeting / etc.; clock-out -> Offline.
  const {
    enabled: presenceEnabled,
    statusTypes,
    myPresence,
    statusById,
    setMyStatusByName,
  } = usePresence();
  const { isMonitor } = useRole();

  const [entry, setEntry] = useState(null); // current open entry (active/on_break)
  const [history, setHistory] = useState([]); // recent completed entries
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [note, setNote] = useState(''); // note for meeting/coaching dispositions
  const [openSeg, setOpenSeg] = useState(null); // current open unpaid break/afk segment
  const [todaySegs, setTodaySegs] = useState([]); // my disposition segments today

  // My disposition timeline for today (most recent first).
  const loadToday = useCallback(async () => {
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const { data } = await supabase
      .from('time_entry_breaks')
      .select('id, kind, started_at, ended_at')
      .eq('user_id', user.id)
      .gte('started_at', dayStart.toISOString())
      .order('started_at', { ascending: false });
    setTodaySegs(data || []);
  }, [user.id]);

  // Refresh the timeline when the shift changes (clock in/out).
  useEffect(() => {
    loadToday();
  }, [loadToday, entry]);

  // The current open segment is derived from today's timeline (a single source
  // of truth managed by the database) — used for the disposition timer.
  useEffect(() => {
    setOpenSeg(todaySegs.find((s) => !s.ended_at) || null);
  }, [todaySegs]);

  // Refresh the timeline whenever my disposition changes — including changes made
  // from the header menu or another tab, which this page never saw before. The
  // short delay lets the database trigger finish opening the new segment.
  const myStatusId = myPresence?.status_type_id || null;

  // When I switch disposition on THIS device, remember the moment by this
  // device's own clock. The timer then counts from exactly that instant and never
  // depends on a database timestamp. (The database clock is correct; it is the
  // office PCs whose clocks run ~1 min FAST, so a server timestamp looks "old" to
  // them and the timer started at 0:45+.) After a page refresh there is no
  // local moment, so it falls back to the stored `updated_at`.
  const prevStatusRef = useRef(null);
  const [switchedAt, setSwitchedAt] = useState(null); // { id, at }
  useEffect(() => {
    if (prevStatusRef.current && myStatusId && prevStatusRef.current !== myStatusId) {
      setSwitchedAt({ id: myStatusId, at: Date.now() });
    }
    prevStatusRef.current = myStatusId;
  }, [myStatusId]);

  useEffect(() => {
    if (!entry) return undefined;
    const t = setTimeout(loadToday, 1000);
    return () => clearTimeout(t);
  }, [myStatusId, entry, loadToday]);

  // Keep the note field in sync with the server value.
  useEffect(() => {
    setNote(myPresence?.custom_note || '');
  }, [myPresence]);

  // "Still working?" prompt (sent by the server after the shift ends). Polled
  // every 30s while this page is open; quietly ignored if the table isn't set up.
  const [prompt, setPrompt] = useState(null);
  const loadPrompt = useCallback(async () => {
    // Only a prompt for the entry I'm clocked into right now counts. Matching on
    // user alone let an old unanswered prompt from a closed entry show on the next
    // shift, where "Yes, still working" could never clear it.
    if (!entry?.id) {
      setPrompt(null);
      return;
    }
    const { data, error } = await supabase
      .from('time_prompts')
      .select('id, asked_at')
      .eq('user_id', user.id)
      .eq('entry_id', entry.id)
      .is('answer', null)
      .order('asked_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    setPrompt(error ? null : data || null);
  }, [user.id, entry?.id]);

  useEffect(() => {
    loadPrompt();
    const t = setInterval(loadPrompt, 30000);
    return () => clearInterval(t);
  }, [loadPrompt, entry]);

  async function answerStillWorking() {
    const { error } = await supabase.rpc('answer_time_prompt', { p_answer: 'working' });
    if (error) {
      toast.error(error.message);
      return;
    }
    setPrompt(null);
    toast.success('Thanks — we will ask again in 30 minutes.');
  }

  // Tick every second so the elapsed timer updates live.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // Warm the browser's location cache (and surface any permission prompt) as soon
  // as the page opens, so the Clock in / Clock out click doesn't wait on it.
  // The same check drives the "location is off" warning: null = fine (or not
  // known yet), otherwise a key of LOCATION_HELP.
  const [locIssue, setLocIssue] = useState(null);
  const [locChecking, setLocChecking] = useState(false);
  const permStateRef = useRef(null); // 'granted' | 'denied' | 'prompt' | null (unknown)

  // Map a failed lookup to a warning. Our own short cap at clock-in ('slow') says
  // nothing about whether location is on, so it never raises the warning.
  const noteLocationError = useCallback((err) => {
    if (err?.code === 'slow' && permStateRef.current !== 'denied') return;
    if (err?.code === 'unsupported') setLocIssue('unsupported');
    else if (err?.code === 1 || permStateRef.current === 'denied') setLocIssue('denied');
    else if (permStateRef.current === 'prompt') setLocIssue('prompt');
    else setLocIssue('unavailable');
  }, []);

  const checkLocation = useCallback(async () => {
    setLocChecking(true);
    try {
      await getPosition(15000);
      setLocIssue(null);
    } catch (err) {
      noteLocationError(err.code === 'slow' ? { code: 3 } : err);
    } finally {
      setLocChecking(false);
    }
  }, [noteLocationError]);

  useEffect(() => {
    let status = null;
    const onPermChange = () => {
      permStateRef.current = status?.state || null;
      checkLocation();
    };
    (async () => {
      try {
        status = await navigator.permissions?.query({ name: 'geolocation' });
        if (status) {
          permStateRef.current = status.state;
          if (status.state === 'denied') setLocIssue('denied');
          else if (status.state === 'prompt') setLocIssue('prompt');
          status.addEventListener('change', onPermChange);
        }
      } catch {
        // Permissions API not available — the lookup below still tells us.
      }
      checkLocation();
    })();
    return () => status?.removeEventListener('change', onPermChange);
  }, [checkLocation]);

  // Re-read just the open shift, quietly (no skeleton). The page used to load it
  // once and never again, so a tab left open overnight still showed yesterday's
  // shift after the server auto-clocked it out (Clock out then failed), and a
  // second tab still said "Clocked out" after clocking in on the first (agents
  // clocked in twice).
  const refreshEntry = useCallback(async () => {
    const { data, error } = await supabase
      .from('time_entries')
      .select('*')
      .eq('user_id', user.id)
      .in('status', ['active', 'on_break'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) return null;
    setEntry((prev) => (prev?.id === data?.id && prev?.status === data?.status ? prev : data || null));
    return data || null;
  }, [user.id]);

  // Whenever the tab comes back into view or focus, sync with the server.
  useEffect(() => {
    const onShow = () => {
      if (document.visibilityState === 'visible') refreshEntry();
    };
    document.addEventListener('visibilitychange', onShow);
    window.addEventListener('focus', onShow);
    return () => {
      document.removeEventListener('visibilitychange', onShow);
      window.removeEventListener('focus', onShow);
    };
  }, [refreshEntry]);

  // A tab left open in front of everything all day never fires those events,
  // so also re-check every 30 s (one small indexed query).
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') refreshEntry();
    }, 30000);
    return () => clearInterval(t);
  }, [refreshEntry]);

  async function loadState() {
    setLoading(true);

    const [openRes, histRes] = await Promise.all([
      supabase
        .from('time_entries')
        .select('*')
        .eq('user_id', user.id)
        .in('status', ['active', 'on_break'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
      supabase
        .from('time_entries')
        .select('*')
        .eq('user_id', user.id)
        .eq('status', 'completed')
        .order('clock_in', { ascending: false })
        .limit(10),
    ]);

    setEntry(openRes.data || null);
    setHistory(histRes.data || []);
    setLoading(false);
  }

  useEffect(() => {
    if (user) loadState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  // CLOCK IN — capture GPS then open a new entry. The DB trigger opens the first
  // (Active) disposition segment automatically.
  async function clockIn() {
    if (busy) return;
    setBusy(true);
    try {
      // Another tab/device may already have clocked in — check before opening a
      // second shift.
      const existing = await refreshEntry();
      if (existing) {
        toast.info('You are already clocked in.');
        return;
      }

      let coords = { lat: null, lng: null };
      try {
        coords = await getPosition();
        setLocIssue(null);
      } catch (geoErr) {
        toast.info(`Location not captured: ${geoErr.message}`);
        noteLocationError(geoErr);
      }

      const { data, error } = await supabase
        .from('time_entries')
        .insert({
          user_id: user.id,
          clock_in: new Date().toISOString(),
          clock_in_lat: coords.lat,
          clock_in_lng: coords.lng,
          status: 'active',
        })
        .select()
        .single();
      if (error) {
        // The server refuses a second open shift (see supabase-clock-reliability.sql).
        if (/already clocked in/i.test(error.message)) {
          await refreshEntry();
          toast.info('You are already clocked in.');
        } else {
          toast.error(error.message);
        }
        return;
      }
      setEntry(data); // timeline reloads from the entry change
      toast.success('Clocked in');
      const { error: stErr } = await setMyStatusByName('Active');
      if (stErr) toast.error(`Clocked in, but your status did not update: ${stErr.message}`);
    } finally {
      setBusy(false);
    }
  }

  // START BREAK
  async function startBreak() {
    setBusy(true);
    const { data, error } = await supabase
      .from('time_entries')
      .update({ break_start: new Date().toISOString(), status: 'on_break' })
      .eq('id', entry.id)
      .select()
      .single();
    setBusy(false);
    if (error) {
      toast.error(error.message);
      refreshEntry(); // the shift may have been closed elsewhere
      return;
    }
    setEntry(data);
    setMyStatusByName('On Break');
    toast.info('Break started');
  }

  // END BREAK
  async function endBreak() {
    setBusy(true);
    const { data, error } = await supabase
      .from('time_entries')
      .update({ break_end: new Date().toISOString(), status: 'active' })
      .eq('id', entry.id)
      .select()
      .single();
    setBusy(false);
    if (error) {
      toast.error(error.message);
      refreshEntry(); // the shift may have been closed elsewhere
      return;
    }
    setEntry(data);
    setMyStatusByName('Active');
    toast.success('Break ended');
  }

  // Set the current disposition. Just changes presence — a DB trigger atomically
  // closes the prior segment and opens the new one (no client-side races), so the
  // timeline stays consistent no matter how fast the user switches.
  async function setDisposition(name) {
    if (!entry || busy) return;
    setBusy(true);
    try {
      const isNoteStatus = NOTE_STATUSES.includes(name.toLowerCase());
      const { error } = await setMyStatusByName(name, isNoteStatus ? note : '');
      if (error) toast.error(`Disposition not saved — please try again. (${error.message})`);
      // No await on the timeline here: it reloads by itself ~1s after the status
      // changes. Waiting for it kept every button disabled for that long.
    } finally {
      setBusy(false);
    }
  }

  // Save the note for the current meeting/coaching disposition.
  function saveNote() {
    const cur = myPresence ? statusById(myPresence.status_type_id) : null;
    if (cur) setMyStatusByName(cur.name, note);
  }

  // CLOCK OUT — capture GPS, record gross hours, complete. Completing the entry
  // fires a DB trigger that closes any open disposition segment.
  async function clockOut() {
    if (busy) return;
    setBusy(true);
    try {
      let coords = { lat: null, lng: null };
      try {
        coords = await getPosition();
        setLocIssue(null);
      } catch (geoErr) {
        toast.info(`Location not captured: ${geoErr.message}`);
        noteLocationError(geoErr);
      }

      const clockOutAt = new Date();
      const totalHours = Math.max(0, (clockOutAt.getTime() - new Date(entry.clock_in).getTime()) / 3600000);

      // Only close it if it is still open: the server may already have closed it
      // (auto clock-out) while this tab was left open.
      const { data: closed, error } = await supabase
        .from('time_entries')
        .update({
          clock_out: clockOutAt.toISOString(),
          clock_out_lat: coords.lat,
          clock_out_lng: coords.lng,
          total_hours: Number(totalHours.toFixed(2)),
          status: 'completed',
        })
        .eq('id', entry.id)
        .in('status', ['active', 'on_break'])
        .select('id');
      if (error) {
        toast.error(error.message);
        await loadState();
        return;
      }
      setEntry(null);
      if (!closed || closed.length === 0) {
        toast.info('This shift was already closed (automatic clock-out). Refreshed.');
      } else {
        toast.success(`Clocked out — ${totalHours.toFixed(2)} h logged`);
      }
      await setMyStatusByName('Offline');
      await loadState();
    } finally {
      setBusy(false);
    }
  }

  // Live elapsed time since clock-in (HH:MM:SS).
  function hms(fromIso) {
    if (!fromIso) return '00:00:00';
    const total = Math.max(0, Math.floor((now - new Date(fromIso).getTime()) / 1000));
    const h = String(Math.floor(total / 3600)).padStart(2, '0');
    const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
    const s = String(total % 60).padStart(2, '0');
    return `${h}:${m}:${s}`;
  }
  // Total shift time since clock-in.
  const elapsed = () => hms(entry?.clock_in);
  // Time in the CURRENT disposition (resets each time they switch). Uses when the
  // current status began (`updated_at`, stamped by this same device's clock, so it
  // lines up with the ticking `now`). The segment's started_at is stamped by the
  // (correct) database clock, which differs from a PC whose clock is wrong and made
  // the timer start at ~0:46 instead of 0:00. The segment is only a fallback, and the shift's
  // clock-in time (the total) is the last resort.
  const dispElapsed = () => {
    if (switchedAt && switchedAt.id === myStatusId) return hms(switchedAt.at);
    const segIsCurrent = openSeg && currentDisp && openSeg.kind === currentDisp.name;
    return hms(myPresence?.updated_at || (segIsCurrent ? openSeg.started_at : null) || entry?.clock_in);
  };

  const onBreak = entry?.status === 'on_break';
  const currentDisp = presenceEnabled && myPresence ? statusById(myPresence.status_type_id) : null;
  const dispositions = statusTypes.filter((s) => s.name !== 'Offline');

  return (
    <div>
      <div className="page-header">
        <div>
          <h1><Clock size={20} /> Time Clock</h1>
          <p>Clock in and out — your location is stamped automatically.</p>
        </div>
      </div>

      {locIssue && LOCATION_HELP[locIssue] && (
        <div
          className={'alert ' + (locIssue === 'prompt' ? 'alert--info' : 'alert--error')}
          role="alert"
          style={{ marginBottom: 16 }}
        >
          <strong>📍 {LOCATION_HELP[locIssue].title}.</strong> {LOCATION_HELP[locIssue].body}
          {locIssue !== 'unsupported' && (
            <div className="row" style={{ gap: 8, marginTop: 10 }}>
              <button className="btn btn--sm btn--ghost" disabled={locChecking} onClick={checkLocation}>
                {locChecking ? 'Checking…' : 'Re-check'}
              </button>
            </div>
          )}
        </div>
      )}

      {entry && prompt && (
        <div className="alert alert--info" role="alert" style={{ marginBottom: 16 }}>
          <strong>Still working?</strong> Your shift has ended. Answer by{' '}
          {new Date(new Date(prompt.asked_at).getTime() + 30 * 60000).toLocaleTimeString(undefined, {
            hour: 'numeric',
            minute: '2-digit',
          })}{' '}
          or you will be clocked out automatically.
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <button className="btn btn--primary btn--sm" onClick={answerStillWorking}>
              Yes, still working
            </button>
            <button className="btn btn--danger btn--sm" disabled={busy} onClick={clockOut}>
              Clock out now
            </button>
          </div>
        </div>
      )}

      <div className="grid grid--2">
        {/* Current status / actions */}
        <div className="card">
          <div className="card__title">
            Current Status
            {entry ? (
              <span className="badge badge--green">Clocked in</span>
            ) : (
              <span className="badge badge--gray">Clocked out</span>
            )}
          </div>

          {loading ? (
            <SkeletonList rows={2} />
          ) : entry ? (
            <>
              {/* Current-disposition timer (resets each time they switch) */}
              <div style={{ textAlign: 'center', padding: '6px 0 14px' }}>
                {currentDisp && (
                  <div style={{ fontWeight: 700, color: currentDisp.color, marginBottom: 2 }}>
                    {currentDisp.emoji} {currentDisp.name}
                  </div>
                )}
                <div style={{ fontSize: 40, fontWeight: 800, fontVariantNumeric: 'tabular-nums' }}>
                  {dispElapsed()}
                </div>
                <div className="dim" style={{ fontSize: 12 }}>on this disposition</div>
                <div className="dim" style={{ fontSize: 12, marginTop: 6 }}>
                  Shift total {elapsed()} · since {formatTime(entry.clock_in)}
                </div>
              </div>

              {/* Disposition controls (fallback to a simple break toggle if
                  live presence isn't set up yet) */}
              {presenceEnabled && dispositions.length > 0 ? (
                <>
                  <div className="dim" style={{ fontSize: 12, marginBottom: 6 }}>
                    Set your disposition
                  </div>
                  <div className="row" style={{ flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
                    {dispositions.map((s) => {
                      const active = currentDisp?.id === s.id;
                      return (
                        <button
                          key={s.id}
                          className={'btn btn--sm ' + (active ? 'btn--primary' : 'btn--ghost')}
                          disabled={busy}
                          onClick={() => setDisposition(s.name)}
                        >
                          {s.emoji} {s.name}
                        </button>
                      );
                    })}
                  </div>
                  {currentDisp && NOTE_STATUSES.includes(currentDisp.name.toLowerCase()) && (
                    <div className="field" style={{ marginBottom: 12 }}>
                      <input
                        className="input"
                        placeholder={`Note for this ${currentDisp.name.toLowerCase()}…`}
                        maxLength={80}
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        onBlur={saveNote}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            saveNote();
                            e.currentTarget.blur();
                          }
                        }}
                      />
                    </div>
                  )}
                </>
              ) : (
                <div className="row" style={{ marginBottom: 12 }}>
                  {onBreak ? (
                    <button className="btn btn--secondary btn--block" disabled={busy} onClick={endBreak}>
                      End break
                    </button>
                  ) : (
                    <button className="btn btn--ghost btn--block" disabled={busy} onClick={startBreak}>
                      Start break
                    </button>
                  )}
                </div>
              )}

              <button className="btn btn--danger btn--block" disabled={busy} onClick={clockOut}>
                Clock out
              </button>

              {/* Details */}
              <div className="stack" style={{ marginTop: 16 }}>
                <div className="row row--between">
                  <span className="muted">Clock-in location</span>
                  <span>{formatCoords(entry.clock_in_lat, entry.clock_in_lng)}</span>
                </div>
              </div>
            </>
          ) : (
            <div style={{ textAlign: 'center', padding: '14px 0' }}>
              <p className="muted">You are currently clocked out.</p>
              <button className="btn btn--primary btn--block" disabled={busy} onClick={clockIn}>
                {busy ? 'Capturing location…' : '⏱️  Clock in'}
              </button>
            </div>
          )}
        </div>

        {/* Right column: (monitor) department board, then today's timeline + entries */}
        <div className="stack">
          {isMonitor && <DepartmentClockBoard />}

          <div className="card">
            <div className="card__title">Today’s Timeline</div>
            {todaySegs.length === 0 ? (
              <div className="empty-state">No activity yet today.</div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Disposition</th>
                      <th>Start</th>
                      <th>End</th>
                      <th>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {todaySegs.map((s) => {
                      const em = statusTypes.find((t) => t.name === s.kind)?.emoji || '';
                      return (
                        <tr key={s.id}>
                          <td style={{ fontWeight: 600 }}>
                            {em} {s.kind}
                          </td>
                          <td>{hmTime(s.started_at)}</td>
                          <td>{s.ended_at ? hmTime(s.ended_at) : <span className="badge badge--green">now</span>}</td>
                          <td>{durMin(s, now)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card">
            <div className="card__title">Recent Entries</div>
            {history.length === 0 ? (
              <div className="empty-state">No completed entries yet.</div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Clock in</th>
                      <th>Clock out</th>
                      <th>Hours</th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.map((h) => (
                      <tr key={h.id}>
                        <td>{formatTime(h.clock_in)}</td>
                        <td>{formatTime(h.clock_out)}</td>
                        <td>{h.total_hours != null ? `${h.total_hours}h` : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
