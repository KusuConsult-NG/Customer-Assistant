'use client';

/**
 * The queue of citizens we owe a call.
 *
 * ── Why this screen exists ──────────────────────────────────────────────────
 *
 * The AI can now promise a citizen a call back, with a time. A promise nobody
 * can see is not a promise — it is a row. This is where an officer sees who
 * was promised what, which promises are late, and what the carrier said when
 * one could not be placed.
 *
 * ── Every button here makes a request and reports the response ──────────────
 *
 * The scheduling screen once had four buttons that showed "Booking for Jane
 * Citizen cancelled." and made no request at all. So each action here awaits
 * the API, reports what came BACK (including the carrier's own refusal), and
 * reloads. "Call now" in particular reports the dispatcher's recorded outcome,
 * never the intention to dial.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { PhoneCall, Clock, CheckCircle2, XCircle, AlertTriangle, RefreshCw, Phone, Plus } from 'lucide-react';
import { API_URL, apiFetch } from '@/lib/api';
import { useToast } from '@/components/ui/Toast';
import EmptyState from '@/components/ui/EmptyState';
import { RoleNotice } from '@/components/RoleNotice';
import { canWrite } from '@/lib/roles';
import { fromLagosInput } from '@/lib/lagos-time';
import { NewCallback, whoRings } from './NewCallback';

type Callback = {
  id: string;
  reference: string;
  phoneNumber: string;
  reason: string;
  promisedText: string;
  dueAt: string;
  status: 'PENDING' | 'DUE' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  attempts: number;
  maxAttempts: number;
  failureReason: string | null;
  overdue: boolean;
  escalated?: boolean;
  preferredTime?: string | null;
  updateNote?: string | null;
  noUpdateCalls?: number;
  assignedUser?: { id: string; fullName: string } | null;
  attemptLog?: Array<{ id: string; outcome: string; via: string; note: string | null; createdAt: string }>;
  contact?: { id: string; fullName: string; phoneNumber: string } | null;
};

const ATTEMPT_OUTCOMES: Array<[string, string]> = [
  ['REACHED', 'They answered'],
  ['NO_ANSWER', 'No answer'],
  ['BUSY', 'Line busy'],
  ['VOICEMAIL', 'Voicemail'],
  ['WRONG_NUMBER', 'Wrong number'],
  ['FAILED', 'Call would not connect'],
];

const STATUS_STYLES: Record<Callback['status'], string> = {
  PENDING: 'bg-slate-100 dark:bg-slate-500/20 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
  DUE: 'bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-500/30',
  IN_PROGRESS: 'bg-blue-100 dark:bg-blue-500/20 text-blue-700 dark:text-blue-400 border-blue-200 dark:border-blue-500/30',
  COMPLETED: 'bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-500/30',
  FAILED: 'bg-red-100 dark:bg-red-500/20 text-red-700 dark:text-red-400 border-red-200 dark:border-red-500/30',
  CANCELLED: 'bg-slate-100 dark:bg-slate-500/20 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700',
};

/**
 * What each status means to the officer reading the queue.
 *
 * The raw enum names were shown, and two of them were actively misleading
 * once the dispatcher stopped claiming a dialled call had been answered:
 * IN_PROGRESS is "we are ringing them, nobody has answered yet", and
 * COMPLETED is "the carrier reported that they answered" — not "we tried".
 */
const STATUS_LABELS: Record<Callback['status'], string> = {
  PENDING: 'PROMISED',
  DUE: 'DUE NOW',
  IN_PROGRESS: 'DIALLING',
  COMPLETED: 'REACHED',
  FAILED: 'NOT REACHED',
  CANCELLED: 'CANCELLED',
};

const CHIP = 'px-2.5 py-1 text-[10px] font-bold rounded-lg border whitespace-nowrap';
const BUTTON = 'px-3 py-2 rounded-xl text-xs font-bold whitespace-nowrap disabled:opacity-50 transition-colors';
const PLAIN = 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800';

/** "Fri 25 Dec, 2:03 pm" in Plateau State, whatever the computer is set to: read at a glance, no seconds. */
const when = (iso: string) =>
  new Date(iso).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hourCycle: 'h12' });

export default function CallbacksPage() {
  const toast = useToast();
  const [rows, setRows] = useState<Callback[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [booked, setBooked] = useState<string | null>(null);
  // Read after mount: the server that first draws the page has no signed-in member.
  const [mayBook, setMayBook] = useState(false);
  useEffect(() => setMayBook(canWrite('/callbacks')), []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch(`${API_URL}/api/callbacks`);
      if (!res.ok) throw new Error(`The queue could not be loaded (${res.status})`);
      setRows(await res.json());
      setError(null);
    } catch (e: any) {
      // A failed load must NOT render the empty state: "no callbacks" is a
      // statement about the agency's promises, and it would be made here
      // while nothing at all is known about them.
      setError(e?.message || 'The callback queue could not be loaded');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);


  // The action segment is written out at each call site rather than passed in
  // as a variable. `apps/api/test/route-accounting.spec.ts` matches a caller
  // to a route by its LAST LITERAL segment, so `/${id}/${path}` makes three
  // real endpoints invisible to it — and an endpoint no screen appears to
  // reach is exactly what that test exists to catch.
  /**
   * An officer rang from their own phone. What the server decided — reached,
   * retry at a time, or given up — is what is reported back, not the request.
   */
  const logAttempt = async (r: Callback, outcome: string) => {
    if (!outcome) return;
    const note = outcome === 'REACHED' ? '' : (window.prompt('Anything to note about this attempt? (optional)') ?? '');
    setBusy(r.id);
    try {
      const res = await apiFetch(`${API_URL}/api/callbacks/${r.id}/attempt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ outcome, ...(note ? { note } : {}) }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(body?.message || `Could not record the attempt (${res.status})`);
        return;
      }
      if (body.status === 'COMPLETED') toast.success(`Recorded as reached — ${body.reference}`);
      else if (body.status === 'FAILED') toast.error(`No attempts left — ${body.reference} is now NOT REACHED for a supervisor`);
      else toast.success(`Attempt ${body.attempts} recorded — next try ${when(body.dueAt)}`);
      await load();
    } catch (e: any) {
      toast.error(e?.message || 'Could not record the attempt');
    } finally {
      setBusy(null);
    }
  };

  /** Send a JSON PATCH and report what the server said. */
  const patchJson = async (r: Callback, path: 'assign' | 'reschedule', body: Record<string, unknown>, done: string) => {
    setBusy(r.id);
    try {
      // Written out per path: a route checker reads the last segment literally.
      const url = path === 'assign' ? `${API_URL}/api/callbacks/${r.id}/assign` : `${API_URL}/api/callbacks/${r.id}/reschedule`;
      const res = await apiFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(out?.message || `Failed (${res.status})`);
        return;
      }
      toast.success(`${done} — ${out.reference ?? r.reference}`);
      await load();
    } catch (e: any) {
      toast.error(e?.message || 'Failed');
    } finally {
      setBusy(null);
    }
  };

  const assignToMe = (r: Callback) => {
    let me: { id?: string; userId?: string } = {};
    try { me = JSON.parse(localStorage.getItem('ace_user') || '{}'); } catch { /* the API decides */ }
    const userId = me.id ?? me.userId;
    if (!userId) { toast.error('Sign in again to take this callback.'); return; }
    patchJson(r, 'assign', { userId }, 'Assigned to you');
  };

  /** News for the citizen: the next call opens with it. */
  const addUpdate = async (r: Callback) => {
    const update = window.prompt('What has changed? The assistant tells the citizen this on the next call, for example "Your complaint has been resolved". Leave it empty to remove the update.', r.updateNote ?? '');
    if (update === null) return;
    setBusy(r.id);
    try {
      const res = await apiFetch(`${API_URL}/api/callbacks/${r.id}/update-note`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ update: update.trim() }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(out?.message || `The update could not be saved (${res.status})`);
        return;
      }
      toast.success(`${update.trim() ? 'Update saved' : 'Update removed'}: ${out.reference ?? r.reference}`);
      await load();
    } catch (e: any) {
      toast.error(e?.message || 'The update could not be saved');
    } finally {
      setBusy(null);
    }
  };

  const reschedule = (r: Callback) => {
    const at = window.prompt('New time agreed with the citizen (e.g. 2026-11-12 16:00)');
    if (!at) return;
    let dueAt: string;
    try { dueAt = fromLagosInput(at.trim().replace(' ', 'T')); } catch { toast.error('That is not a date and time.'); return; }
    const preferredTime = window.prompt('What did they say suits them? (optional, e.g. "after 4pm")') ?? '';
    patchJson(r, 'reschedule', { dueAt, ...(preferredTime ? { preferredTime } : {}) }, 'Rescheduled');
  };

  const act = async (id: string, url: string, method: 'POST' | 'PATCH', label: string, path: string) => {
    // A callback is for NEWS: the assistant opens the call with this update, so
    // the citizen hears at once why we are ringing. No update, no call.
    let payload: { update: string } | undefined;
    if (path === 'call-now') {
      const update = window.prompt(
        'What has changed? The assistant tells the citizen this first — e.g. "Your complaint has been resolved" or "The Water Board will repair the pipe on Friday".'
      );
      if (update === null) return;
      if (update.trim().length < 10) {
        toast.error('Say what has changed before calling. Only ring a citizen back with an update.');
        return;
      }
      payload = { update: update.trim() };
    }
    setBusy(id);
    try {
      const res = await apiFetch(url, payload
        ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
        : { method });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(body?.message || `${label} failed (${res.status})`);
        return;
      }
      // Reports what the server recorded, not what was asked for.
      if (path === 'call-now') {
        // DIALLING is the honest success state. The dispatcher no longer writes
        // COMPLETED when the carrier accepts a dial — the citizen may not pick
        // up — so this must not report a kept promise either. COMPLETED can
        // still arrive here if the carrier's status callback beat the response.
        if (body.status === 'COMPLETED') toast.success(`Answered — ${body.reference}`);
        else if (body.status === 'IN_PROGRESS') toast.success(`Dialling now — ${body.reference}`);
        else if (body.failureReason) toast.error(`Not placed: ${body.failureReason}`);
        else toast.error(`Not placed — the callback is now ${body.status}`);
      } else {
        toast.success(`${label} — ${body.reference ?? id}`);
      }
      await load();
    } catch (e: any) {
      toast.error(e?.message || `${label} failed`);
    } finally {
      setBusy(null);
    }
  };

  const open = rows.filter((r) => ['PENDING', 'DUE', 'IN_PROGRESS'].includes(r.status));
  const late = open.filter((r) => r.overdue);

  return (
    <div className="space-y-6">
      <RoleNotice path="/callbacks" />
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-2xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <PhoneCall className="w-6 h-6 text-brand-700 dark:text-brand-300" /> Callback Queue
          </h2>
          <p className="text-slate-600 dark:text-slate-400 text-sm mt-1">
            People we owe a call, and whether each one was reached.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {mayBook && (
            <button
              onClick={() => { setAdding(true); setBooked(null); }}
              className="whitespace-nowrap flex items-center gap-2 px-4 py-2.5 rounded-xl bg-brand-600 hover:bg-brand-700 text-white font-semibold text-sm transition-all shadow-sm"
            >
              <Plus className="w-4 h-4" /> New callback
            </button>
          )}
          <button onClick={load} className={`${BUTTON} ${PLAIN} flex items-center gap-2 px-4 py-2.5 !text-sm`}>
            <RefreshCw className="w-4 h-4" /> Refresh
          </button>
        </div>
      </div>

      {adding && (
        <NewCallback
          onClose={() => setAdding(false)}
          onBooked={(b, name, hadMessage) => {
            setAdding(false);
            setBooked(
              `${b.existing ? `${name} already had a callback waiting, so it was changed to` : `${name} is booked for`} ${when(b.dueAt)}. ` +
                `Reference ${b.reference}. ${whoRings(b, hadMessage)}`,
            );
            load();
          }}
        />
      )}
      {booked && (
        <p role="status" className="rounded-2xl border border-emerald-300 dark:border-emerald-500/40 bg-emerald-50 dark:bg-emerald-500/10 p-4 text-sm text-emerald-900 dark:text-emerald-200 break-words">
          {booked}
        </p>
      )}

      <div className="grid grid-cols-3 gap-2 sm:gap-4">
        <Stat label="Open promises" value={open.length} icon={<Clock className="w-4 h-4" />} />
        <Stat label="Overdue" value={late.length} icon={<AlertTriangle className="w-4 h-4" />} tone={late.length ? 'warn' : undefined} />
        {/* "Reached", not "Completed": COMPLETED now means the carrier reported
            the citizen actually answered. A dialled-but-unanswered promise is
            still open, and counting it here was the console's version of
            recording a call that never happened. */}
        <Stat label="Reached" value={rows.filter((r) => r.status === 'COMPLETED').length} icon={<CheckCircle2 className="w-4 h-4" />} />
      </div>

      {loading ? (
        <div className="p-10 text-center text-sm text-slate-500 dark:text-slate-400">Loading the queue…</div>
      ) : error ? (
        <EmptyState
          icon={XCircle}
          title="Could not load the callback queue"
          description={error}
          actions={[{ label: 'Try again', primary: true, onClick: load }]}
        />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={PhoneCall}
          title="No callbacks promised yet"
          description="When a citizen asks to be called back — on WhatsApp or on a call — the promise and its deadline appear here."
        />
      ) : (
        // Cards, not a table: six buttons and a citizen's whole request do not
        // fit in columns, and the table cut the last buttons off (22 Dec 2026).
        <ul className="space-y-3">
          {rows.map((r) => {
            const waiting = ['PENDING', 'DUE'].includes(r.status);
            const live = !['COMPLETED', 'CANCELLED'].includes(r.status);
            return (
              <li
                key={r.id}
                data-callback-row={r.reference}
                className={`rounded-2xl border bg-white dark:bg-slate-900 shadow-sm ${r.overdue ? 'border-red-300 dark:border-red-500/40' : 'border-slate-200 dark:border-slate-800'}`}
              >
                <div className="p-5 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                    <div className="min-w-0">
                      <div className="text-base font-bold text-slate-900 dark:text-white break-words">{r.contact?.fullName || 'No name given'}</div>
                      <div className="text-xs text-slate-600 dark:text-slate-400">
                        <span className="font-mono">{r.phoneNumber}</span> · Ref <span className="font-mono font-bold">{r.reference}</span>
                        {r.assignedUser && <> · With {r.assignedUser.fullName}</>}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {r.escalated && <span className={`${CHIP} ${STATUS_STYLES.FAILED}`}>OVER AN HOUR LATE</span>}
                      <span className={`${CHIP} ${STATUS_STYLES[r.status]}`}>{STATUS_LABELS[r.status] ?? r.status}</span>
                    </div>
                  </div>

                  <p className="text-sm leading-relaxed text-slate-700 dark:text-slate-300 max-w-prose break-words">{r.reason}</p>

                  <dl className="flex flex-wrap gap-x-8 gap-y-2">
                    <Fact label={r.overdue ? 'Overdue since' : 'Due'} tone={r.overdue ? 'bad' : undefined}>{when(r.dueAt)}</Fact>
                    <Fact label="Promised">{r.promisedText}</Fact>
                    {r.preferredTime && <Fact label="Prefers">{r.preferredTime}</Fact>}
                    {r.attempts > 0 && <Fact label="Attempts">{r.attempts} of {r.maxAttempts}</Fact>}
                  </dl>

                  {r.updateNote && (
                    <p className="text-sm text-slate-700 dark:text-slate-300 max-w-prose break-words"><strong>Update:</strong> {r.updateNote}</p>
                  )}
                  {!!r.noUpdateCalls && !r.updateNote && live && (
                    <p className="text-sm font-semibold text-amber-700 dark:text-amber-400">
                      Called {r.noUpdateCalls} {r.noUpdateCalls === 1 ? 'time' : 'times'} with no update. Add one.
                    </p>
                  )}
                  {/* The carrier's own words. An officer explaining a missed
                      call needs the reason, not "it failed". */}
                  {r.failureReason && <p className="text-sm text-red-700 dark:text-red-400 max-w-prose break-words">{r.failureReason}</p>}
                  {(r.attemptLog?.length ?? 0) > 0 && (
                    <ol className="space-y-0.5" aria-label={`Attempts for ${r.reference}`}>
                      {r.attemptLog!.map((a) => (
                        <li key={a.id} className="text-xs text-slate-600 dark:text-slate-400">
                          {when(a.createdAt)} · {a.outcome.toLowerCase().replace(/_/g, ' ')}
                          {a.via === 'OWN_PHONE' ? ' (own phone)' : a.via === 'BROWSER' ? ' (browser)' : ''}
                        </li>
                      ))}
                    </ol>
                  )}
                </div>

                {live && (
                  <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-t border-slate-200 dark:border-slate-800">
                    {waiting && (
                      <button
                        disabled={busy === r.id}
                        onClick={() => act(r.id, `${API_URL}/api/callbacks/${r.id}/call-now`, 'POST', 'Call placed', 'call-now')}
                        className={`${BUTTON} inline-flex items-center gap-1.5 bg-brand-600 hover:bg-brand-700 text-white`}
                      >
                        <Phone className="w-3.5 h-3.5" /> Call now
                      </button>
                    )}
                    {r.status !== 'FAILED' && (
                      <select
                        aria-label={`Record an attempt from your own phone for ${r.reference}`}
                        disabled={busy === r.id}
                        value=""
                        onChange={(e) => logAttempt(r, e.target.value)}
                        className={`${BUTTON} ${PLAIN}`}
                      >
                        <option value="">I rang from my phone…</option>
                        {ATTEMPT_OUTCOMES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      </select>
                    )}
                    {r.status !== 'IN_PROGRESS' && (
                      <>
                        <button disabled={busy === r.id} onClick={() => addUpdate(r)} className={`${BUTTON} ${PLAIN}`}>
                          {r.updateNote ? 'Change update' : 'Add update'}
                        </button>
                        {!r.assignedUser && (
                          <button disabled={busy === r.id} onClick={() => assignToMe(r)} className={`${BUTTON} ${PLAIN}`}>Take it</button>
                        )}
                        <button disabled={busy === r.id} onClick={() => reschedule(r)} className={`${BUTTON} ${PLAIN}`}>Reschedule</button>
                      </>
                    )}
                    <button
                      disabled={busy === r.id}
                      onClick={() => act(r.id, `${API_URL}/api/callbacks/${r.id}/complete`, 'PATCH', 'Marked complete', 'complete')}
                      className={`${BUTTON} ${PLAIN}`}
                    >
                      Mark done
                    </button>
                    <button
                      disabled={busy === r.id}
                      onClick={() => act(r.id, `${API_URL}/api/callbacks/${r.id}/cancel`, 'PATCH', 'Callback cancelled', 'cancel')}
                      className={`${BUTTON} sm:ml-auto border border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10`}
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function Fact({ label, tone, children }: { label: string; tone?: 'bad'; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">{label}</dt>
      <dd className={`text-sm ${tone === 'bad' ? 'font-bold text-red-700 dark:text-red-400' : 'text-slate-800 dark:text-slate-200'}`}>{children}</dd>
    </div>
  );
}

function Stat({ label, value, icon, tone }: { label: string; value: number; icon: React.ReactNode; tone?: 'warn' }) {
  return (
    <div className="p-3 sm:p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
      <div className={`flex items-center gap-2 text-[11px] sm:text-xs font-bold sm:uppercase sm:tracking-wider ${tone === 'warn' ? 'text-amber-700 dark:text-amber-400' : 'text-slate-500 dark:text-slate-400'}`}>
        {icon} {label}
      </div>
      <div className="text-2xl font-black text-slate-900 dark:text-white mt-1">{value}</div>
    </div>
  );
}
