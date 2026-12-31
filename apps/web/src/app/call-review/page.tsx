"use client";

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { API_URL, apiFetch } from '@/lib/api';
import { CallRecordingPlayer } from '@/components/CallRecordingPlayer';
import { RoleNotice } from '@/components/RoleNotice';
import { canWrite, storedRole, type Role } from '@/lib/roles';
import { AlertCircle, CheckCircle, ClipboardCheck, FileText, RefreshCw, RotateCcw, Save, User } from 'lucide-react';
import { lagosDateTime } from '@/lib/lagos-time';

/**
 * Call review (owner's rule, 20 Dec 2026).
 *
 * The voice agent saves a caller's name, where they are calling from and any
 * other number exactly as the phone line heard them, and never reads them
 * back. A member of staff checks every call here: listens, corrects the
 * transcript (the original is kept), corrects the caller's details — which is
 * what the agent greets them with on their next call — and marks it reviewed.
 */
interface Caller {
  id: string;
  phoneNumber: string;
  fullName: string | null;
  community: string | null;
  ward: string | null;
  lga: string | null;
  callbackNumber: string | null;
  previousLocation: { community?: string | null; ward?: string | null; lga?: string | null; until?: string } | null;
  gender: 'male' | 'female' | null;
  /** 'voice' is the line's own guess: shown, but never used on a later call. */
  genderSource: string | null;
  nameNeedsCheck: boolean;
  nameSource: string | null;
}

interface CallRow {
  id: string;
  startedAt: string;
  /** The citizen's number, whoever placed the call. */
  citizenNumber: string | null;
  direction: string;
  durationSeconds: number;
  summary: string | null;
  reviewedAt: string | null;
  transcriptCorrectedAt: string | null;
  recordingPlayable: boolean;
  caller: Caller | null;
  /** The name the caller gave, when their record has none: a suggestion, saved only by a person. */
  saidName?: string | null;
}

interface CallDetail extends CallRow {
  transcript: string | null;
  transcriptCorrected: string | null;
  transcriptCorrectedBy: string | null;
  reviewedBy: string | null;
  history: Array<{ at: string; by: string | null; action: string; previousValue: any; newValue: any }>;
}

type Filter = 'unreviewed' | 'missed-names' | 'reviewed' | 'all';

/** Calls fetched at a time; the server allows up to 100. */
const PAGE_SIZE = 50;

const ACTIONS: Record<string, string> = {
  'call_review.transcript_corrected': 'Transcript corrected',
  'call_review.caller_corrected': 'Caller details corrected',
  'call_review.reviewed': 'Marked reviewed',
  'call_review.reopened': 'Review reopened',
};

const when = (iso: string) => lagosDateTime(iso);
const minutes = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/** What a person said; the line's own guess is not a choice anyone made. */
const checkedGender = (c: Caller | null) => (c?.gender && c.genderSource !== 'voice' ? c.gender : '');
/** The boxes as this call's record fills them. */
const transcriptOf = (d: CallDetail) => d.transcriptCorrected ?? d.transcript ?? '';
const callerOf = (d: CallDetail) => ({
  fullName: d.saidName ?? d.caller?.fullName ?? '',
  community: d.caller?.community ?? '',
  ward: d.caller?.ward ?? '',
  lga: d.caller?.lga ?? '',
  callbackNumber: d.caller?.callbackNumber ?? '',
  gender: checkedGender(d.caller) as string,
});
const ADDRESS: Record<string, string> = { male: 'Sir', female: 'Ma' };

async function call(path: string, init: RequestInit = {}) {
  const token = localStorage.getItem('ace_token');
  const res = await apiFetch(`${API_URL}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.message ? String(body.message) : `The server answered ${res.status}.`);
  return body;
}

export default function CallReviewPage() {
  const [role, setRole] = useState<Role | undefined>(undefined);
  const [filter, setFilter] = useState<Filter>('unreviewed');
  const [rows, setRows] = useState<CallRow[]>([]);
  const [unreviewed, setUnreviewed] = useState(0);
  const [missedNames, setMissedNames] = useState(0);
  // The page of calls shown (50 a page, newest first) and how many calls the filter holds:
  // Next and Previous move between pages, so every call back to the first can be reached.
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [listError, setListError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<CallDetail | null>(null);
  const [transcript, setTranscript] = useState('');
  const [caller, setCaller] = useState({ fullName: '', community: '', ward: '', lga: '', callbackNumber: '', gender: '' });
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => setRole(storedRole()), []);
  const editable = canWrite('/call-review', role);

  const load = useCallback(async (to = 1) => {
    setLoading(true);
    try {
      let res = await call(`/api/call-review/calls?filter=${filter}&limit=${PAGE_SIZE}&page=${to}`);
      // Reviewing the last call of the last "to review" page empties it: show the page before.
      const last = Math.max(1, Math.ceil((res.total ?? 0) / PAGE_SIZE));
      if (to > last) {
        to = last;
        res = await call(`/api/call-review/calls?filter=${filter}&limit=${PAGE_SIZE}&page=${to}`);
      }
      setRows(res.data ?? []);
      setPage(to);
      setTotal(res.total ?? 0);
      setUnreviewed(res.unreviewed ?? 0);
      setMissedNames(res.missedNames ?? 0);
      setListError(null);
    } catch (e: any) {
      setListError(`The calls could not be loaded: ${e.message}`);
    } finally {
      setLoading(false);
    }
  }, [filter]);

  // A new filter starts again at its first page.
  useEffect(() => {
    load(1);
  }, [load]);

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const show = (d: CallDetail) => {
    setSelected(d);
    setTranscript(transcriptOf(d));
    setCaller(callerOf(d));
  };

  /**
   * After a save: refresh what was saved, and keep what is typed but not yet
   * saved in the other part. Resetting both threw away an officer's transcript
   * correction when they saved the caller's name, under a "saved" notice.
   */
  const showSaved = (d: CallDetail, before: CallDetail, saved: 'caller' | 'transcript' | 'review') => {
    setSelected(d);
    setTranscript((typed) => (saved !== 'transcript' && typed !== transcriptOf(before) ? typed : transcriptOf(d)));
    setCaller((typed) => (saved !== 'caller' && JSON.stringify(typed) !== JSON.stringify(callerOf(before)) ? typed : callerOf(d)));
  };

  // The call on screen now, for a save that answers after another was opened.
  const selectedId = useRef<string | null>(null);
  useEffect(() => { selectedId.current = selected?.id ?? null; }, [selected?.id]);

  const open = async (id: string) => {
    setNotice(null);
    try {
      show(await call(`/api/call-review/calls/${id}`));
    } catch (e: any) {
      setNotice({ ok: false, text: e.message });
    }
  };

  const act = async (saved: 'caller' | 'transcript' | 'review', label: string, path: string, method: string, body: object) => {
    if (!selected) return;
    setBusy(label);
    setNotice(null);
    try {
      const d = await call(path, { method, body: JSON.stringify(body) });
      if (selectedId.current === selected.id) showSaved(d, selected, saved);
      setNotice({ ok: true, text: `${label}: saved.` });
      load(page);
    } catch (e: any) {
      setNotice({ ok: false, text: `${label}: ${e.message}` });
    } finally {
      setBusy(null);
    }
  };

  const changedCaller = () => {
    if (!selected?.caller) return {};
    const c = selected.caller;
    const out: Record<string, string> = {};
    if (caller.fullName.trim() !== (c.fullName ?? '') || c.nameNeedsCheck) out.fullName = caller.fullName;
    if (caller.community.trim() !== (c.community ?? '')) out.community = caller.community;
    if (caller.ward.trim() !== (c.ward ?? '')) out.ward = caller.ward;
    if (caller.lga.trim() !== (c.lga ?? '')) out.lga = caller.lga;
    if (caller.callbackNumber.trim() !== (c.callbackNumber ?? '')) out.callbackNumber = caller.callbackNumber;
    if (caller.gender !== checkedGender(c)) out.gender = caller.gender;
    return out;
  };

  const input = 'w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm disabled:opacity-60';

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2"><ClipboardCheck className="w-6 h-6" /> Call Review</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 max-w-3xl">
            The voice agent writes down names, places and numbers exactly as the phone line heard them and never reads them back.
            Listen to each call, correct anything it misheard, and mark it reviewed. A corrected name is what the agent greets the caller with next time.
          </p>
        </div>
        <button onClick={() => load(page)} className="inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-sm" disabled={loading}>
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>

      <RoleNotice path="/call-review" />

      <div className="flex flex-wrap gap-2">
        {(['unreviewed', 'missed-names', 'reviewed', 'all'] as Filter[]).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={`whitespace-nowrap rounded-full px-4 py-1.5 text-sm border ${filter === f ? 'bg-emerald-600 text-white border-emerald-600' : 'border-slate-300 dark:border-slate-700'}`}
          >
            {f === 'unreviewed' ? `To review (${unreviewed})` : f === 'missed-names' ? `Missed names (${missedNames})` : f === 'reviewed' ? 'Reviewed' : 'All calls'}
          </button>
        ))}
      </div>

      {listError && <p className="text-sm text-red-600 flex items-center gap-2"><AlertCircle className="w-4 h-4" /> {listError}</p>}

      <div className="grid lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-6">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 divide-y divide-slate-200 dark:divide-slate-800 max-h-[75vh] overflow-y-auto">
          {!rows.length && !loading && <p className="p-4 text-sm text-slate-500">{filter === 'unreviewed' ? 'Every call has been reviewed.' : filter === 'missed-names' ? 'No missed names in the last 90 days.' : 'No calls.'}</p>}
          {rows.map((r) => (
            <button key={r.id} onClick={() => open(r.id)} className={`w-full text-left p-4 hover:bg-slate-50 dark:hover:bg-slate-900 ${selected?.id === r.id ? 'bg-emerald-50 dark:bg-emerald-950/30' : ''}`}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{r.caller?.fullName || 'Name not given'}</span>
                <span className="text-xs text-slate-500">{when(r.startedAt)}</span>
              </div>
              <div className="text-xs text-slate-500 mt-1 flex flex-wrap gap-x-3">
                <span>{r.direction === 'OUTBOUND' ? `We called ${r.citizenNumber ?? 'an unknown number'}` : r.citizenNumber ?? 'Withheld number'}</span>
                <span>{minutes(r.durationSeconds)}</span>
                {r.caller?.community && <span>{r.caller.community}</span>}
                {r.caller?.nameNeedsCheck && <span className="text-amber-700 dark:text-amber-400 font-medium">Name needs checking</span>}
                {r.saidName && <span className="text-amber-700 dark:text-amber-400 font-medium">Said their name: {r.saidName}</span>}
                {r.reviewedAt && <span className="text-emerald-700 dark:text-emerald-400">Reviewed</span>}
              </div>
              {r.summary && <p className="text-xs text-slate-600 dark:text-slate-400 mt-1 line-clamp-2">{r.summary}</p>}
            </button>
          ))}
          {total > 0 && (
            <div className="p-4 flex items-center justify-between gap-3 text-sm text-slate-500">
              <button onClick={() => load(page - 1)} disabled={loading || page <= 1} className="rounded-lg border px-3 py-1.5 text-slate-700 dark:text-slate-300 disabled:opacity-40">
                Previous
              </button>
              <span className="whitespace-nowrap">
                Page {page} of {pages} · {total} {total === 1 ? 'call' : 'calls'}
              </span>
              <button onClick={() => load(page + 1)} disabled={loading || page >= pages} className="rounded-lg border px-3 py-1.5 text-slate-700 dark:text-slate-300 disabled:opacity-40">
                Next
              </button>
            </div>
          )}
        </div>

        <div className="space-y-5">
          {notice && (
            <p className={`text-sm flex items-center gap-2 ${notice.ok ? 'text-emerald-700' : 'text-red-600'}`}>
              {notice.ok ? <CheckCircle className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />} {notice.text}
            </p>
          )}
          {!selected && <p className="text-sm text-slate-500">Choose a call to review it.</p>}
          {selected && (
            <>
              <section className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <h2 className="font-semibold">{when(selected.startedAt)} · {selected.direction === 'OUTBOUND' ? `We called ${selected.citizenNumber ?? 'an unknown number'}` : selected.citizenNumber ?? 'Withheld number'} · {minutes(selected.durationSeconds)}</h2>
                  {selected.reviewedAt ? (
                    <span className="text-sm text-emerald-700 dark:text-emerald-400">Reviewed by {selected.reviewedBy ?? 'staff'}, {when(selected.reviewedAt)}</span>
                  ) : (
                    <span className="text-sm text-amber-700 dark:text-amber-400">Not reviewed yet</span>
                  )}
                </div>
                <CallRecordingPlayer key={selected.id} callId={selected.id} playable={selected.recordingPlayable} />
                {selected.summary && <p className="text-sm text-slate-700 dark:text-slate-300">{selected.summary}</p>}
              </section>

              <section className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3">
                <h3 className="font-semibold flex items-center gap-2"><User className="w-4 h-4" /> Caller details</h3>
                {!selected.caller ? (
                  <p className="text-sm text-slate-500">This call is not linked to a caller record.</p>
                ) : (
                  <>
                    {selected.caller.nameNeedsCheck && (
                      <p className="text-sm text-amber-700 dark:text-amber-400">
                        The name may have been misheard (it looks like a place, or is one word). Until it is saved here, the agent welcomes this caller back without a name.
                      </p>
                    )}
                    {selected.saidName && (
                      <p className="text-sm text-amber-700 dark:text-amber-400">
                        No name was saved for this caller, but the transcript has them saying “{selected.saidName}”. Listen to the call, correct it if needed, then save it.
                      </p>
                    )}
                    <div className="grid sm:grid-cols-2 gap-3">
                      <label className="text-sm space-y-1">Full name<input className={input} disabled={!editable} value={caller.fullName} onChange={(e) => setCaller({ ...caller, fullName: e.target.value })} /></label>
                      <label className="text-sm space-y-1">Where they are calling from<input className={input} disabled={!editable} value={caller.community} onChange={(e) => setCaller({ ...caller, community: e.target.value })} /></label>
                      <label className="text-sm space-y-1">Ward<input className={input} disabled={!editable} value={caller.ward} onChange={(e) => setCaller({ ...caller, ward: e.target.value })} /></label>
                      <label className="text-sm space-y-1">LGA<input className={input} disabled={!editable} value={caller.lga} onChange={(e) => setCaller({ ...caller, lga: e.target.value })} /></label>
                      <label className="text-sm space-y-1 sm:col-span-2">
                        Call-back number <span className="text-slate-500">(leave empty to call back on {selected.caller.phoneNumber}, the number they call from)</span>
                        <input className={input} disabled={!editable} value={caller.callbackNumber} onChange={(e) => setCaller({ ...caller, callbackNumber: e.target.value })} />
                      </label>
                      <label className="text-sm space-y-1 sm:col-span-2">
                        Address the caller as{' '}
                        {selected.caller.gender && selected.caller.genderSource === 'voice' && (
                          <span className="text-slate-500">(the line heard “{ADDRESS[selected.caller.gender]}” from their voice)</span>
                        )}
                        <select className={input} disabled={!editable} value={caller.gender} onChange={(e) => setCaller({ ...caller, gender: e.target.value })}>
                          <option value="">Let the line decide from the voice on each call</option>
                          <option value="male">Sir</option>
                          <option value="female">Ma</option>
                        </select>
                      </label>
                    </div>
                    {selected.caller.previousLocation && (
                      <p className="text-xs text-slate-500">
                        Before: {[selected.caller.previousLocation.community, selected.caller.previousLocation.ward && `${selected.caller.previousLocation.ward} ward`, selected.caller.previousLocation.lga].filter(Boolean).join(', ')}
                      </p>
                    )}
                    {editable && (
                      <button
                        disabled={!!busy || !Object.keys(changedCaller()).length}
                        onClick={() => act('caller', 'Caller details', `/api/call-review/calls/${selected.id}/caller`, 'PATCH', changedCaller())}
                        className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 text-white px-4 py-2 text-sm disabled:opacity-50"
                      >
                        <Save className="w-4 h-4" /> {selected.caller.nameNeedsCheck || selected.saidName ? 'Save and confirm the name' : 'Save caller details'}
                      </button>
                    )}
                  </>
                )}
              </section>

              <section className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3">
                <h3 className="font-semibold flex items-center gap-2"><FileText className="w-4 h-4" /> Transcript</h3>
                {selected.transcriptCorrected && (
                  <p className="text-xs text-slate-500">Corrected by {selected.transcriptCorrectedBy ?? 'staff'}{selected.transcriptCorrectedAt ? `, ${when(selected.transcriptCorrectedAt)}` : ''}. The original is kept.</p>
                )}
                <textarea aria-label="Transcript" className={`${input} font-mono min-h-[18rem]`} disabled={!editable} value={transcript} onChange={(e) => setTranscript(e.target.value)} />
                {editable && (
                  <div className="flex gap-2 flex-wrap">
                    <button
                      disabled={!!busy || transcript === (selected.transcriptCorrected ?? selected.transcript ?? '')}
                      onClick={() => act('transcript', 'Transcript', `/api/call-review/calls/${selected.id}/transcript`, 'PATCH', { transcript })}
                      className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 text-white px-4 py-2 text-sm disabled:opacity-50"
                    >
                      <Save className="w-4 h-4" /> Save corrected transcript
                    </button>
                    {selected.transcriptCorrected && (
                      <button
                        disabled={!!busy}
                        onClick={() => act('transcript', 'Transcript', `/api/call-review/calls/${selected.id}/transcript`, 'PATCH', { transcript: '' })}
                        className="inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-sm"
                      >
                        <RotateCcw className="w-4 h-4" /> Go back to the original
                      </button>
                    )}
                  </div>
                )}
                {selected.transcriptCorrected && selected.transcript && (
                  <details className="text-sm">
                    <summary className="cursor-pointer text-slate-600 dark:text-slate-400">What the line heard (original)</summary>
                    <pre className="whitespace-pre-wrap text-xs mt-2 p-3 rounded-lg bg-slate-50 dark:bg-slate-900">{selected.transcript}</pre>
                  </details>
                )}
              </section>

              {editable && (
                <button
                  disabled={!!busy}
                  onClick={() => act('review', selected.reviewedAt ? 'Review reopened' : 'Review', `/api/call-review/calls/${selected.id}/reviewed`, 'POST', { reviewed: !selected.reviewedAt })}
                  className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm ${selected.reviewedAt ? 'border' : 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'}`}
                >
                  <ClipboardCheck className="w-4 h-4" /> {selected.reviewedAt ? 'Reopen review' : 'Mark as reviewed'}
                </button>
              )}

              {!!selected.history.length && (
                <section className="rounded-xl border border-slate-200 dark:border-slate-800 p-4">
                  <h3 className="font-semibold mb-2">Changes</h3>
                  <ul className="space-y-1 text-sm">
                    {selected.history.map((h, i) => (
                      <li key={i} className="text-slate-700 dark:text-slate-300">
                        {when(h.at)} — {ACTIONS[h.action] ?? h.action} by {h.by ?? 'staff'}
                        {h.action === 'call_review.caller_corrected' && h.previousValue?.fullName !== h.newValue?.fullName && (
                          <span className="text-slate-500"> (name: “{h.previousValue?.fullName ?? '—'}” → “{h.newValue?.fullName ?? '—'}”)</span>
                        )}
                        {h.action === 'call_review.caller_corrected' && (h.previousValue?.gender !== h.newValue?.gender || h.previousValue?.genderSource !== h.newValue?.genderSource) && (
                          <span className="text-slate-500"> (addressed as: {ADDRESS[h.previousValue?.gender] ?? 'not set'} → {ADDRESS[h.newValue?.gender] ?? 'not set'})</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
