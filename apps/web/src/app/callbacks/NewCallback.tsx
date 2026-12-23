'use client';

/**
 * An officer books a call for a person at a time they choose (owner, 23 Dec 2026). The server keeps the time or refuses
 * it, and says whether the assistant will ring or a member of staff must; the page passes both on in words.
 */
import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { API_URL, apiFetch } from '@/lib/api';
import { fromLagosInput } from '@/lib/lagos-time';

type Person = { id: string; fullName: string; phoneNumber: string };
export type Booked = { reference: string; dueAt: string; existing: boolean; ringsItself: boolean; automaticCalls: 'off' | 'trial' | 'on' };

const FIELD =
  'mt-1 w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white';
const LABEL = 'block text-sm font-semibold text-slate-800 dark:text-slate-200';
const HINT = 'mt-1 text-xs text-slate-600 dark:text-slate-400';

/** Who rings, in words. Said wrongly, a citizen waits for a call nobody makes. */
export function whoRings(b: Booked, hadMessage: boolean): string {
  if (b.ringsItself) return 'The assistant will ring them at that time.';
  if (b.automaticCalls === 'off') return 'Automatic calls are off, so a member of staff must ring them.';
  if (!hadMessage) return 'There is no message for the assistant to give, so a member of staff must ring them.';
  return 'Automatic calls are on trial for other numbers only, so a member of staff must ring them.';
}

export function NewCallback({ onBooked, onClose }: { onBooked: (b: Booked, name: string, hadMessage: boolean) => void; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<Person[] | null>(null);
  const [person, setPerson] = useState<Person | null>(null);
  const [phone, setPhone] = useState('');
  const [time, setTime] = useState('');
  const [reason, setReason] = useState('');
  const [update, setUpdate] = useState('');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const q = query.trim();
    setFound(null);
    if (person || q.length < 3) return;
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const res = await apiFetch(`${API_URL}/api/crm/contacts/search?q=${encodeURIComponent(q)}`);
        if (!res.ok) throw new Error(`People could not be searched (${res.status})`);
        const out = await res.json();
        if (current) { setFound(Array.isArray(out) ? out : out.data ?? []); setProblem(null); }
      } catch (e: any) {
        if (current) setProblem(e?.message || 'People could not be searched');
      }
    }, 300);
    return () => { current = false; clearTimeout(timer); };
  }, [query, person]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!person || saving) return;
    setSaving(true);
    setProblem(null);
    try {
      const res = await apiFetch(`${API_URL}/api/callbacks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contactId: person.id,
          phoneNumber: phone.trim(),
          reason: reason.trim(),
          dueAt: fromLagosInput(time),
          ...(update.trim() ? { update: update.trim() } : {}),
        }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out?.message || `The callback was not booked (${res.status})`);
      onBooked(out, person.fullName, !!(out.updateNote || update.trim()));
    } catch (err: any) {
      setProblem(err?.message || 'The callback was not booked');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      onSubmit={save}
      aria-label="New callback"
      className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 shadow-sm space-y-4"
    >
      <h3 className="text-base font-bold text-slate-900 dark:text-white">New callback</h3>

      {person ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm text-slate-800 dark:text-slate-200 break-words min-w-0">
            Calling <strong>{person.fullName}</strong>
          </p>
          <button type="button" onClick={() => { setPerson(null); setQuery(''); }} className="text-sm font-semibold text-brand-700 dark:text-brand-300 underline whitespace-nowrap">
            Choose someone else
          </button>
        </div>
      ) : (
        <div>
          <label htmlFor="cb-person" className={LABEL}>Who should be called?</label>
          <input id="cb-person" autoFocus autoComplete="off" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name or phone number" className={FIELD} />
          {found && found.length > 0 && (
            <ul className="mt-2 max-h-60 overflow-y-auto rounded-xl border border-slate-200 dark:border-slate-700 divide-y divide-slate-200 dark:divide-slate-700">
              {found.slice(0, 20).map((p) => (
                <li key={p.id}>
                  <button
                    type="button"
                    onClick={() => { setPerson(p); setPhone(p.phoneNumber); }}
                    className="w-full px-3 py-2 text-left text-sm text-slate-900 dark:text-white hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <span className="font-semibold break-words">{p.fullName}</span>{' '}
                    <span className="font-mono text-xs text-slate-600 dark:text-slate-400">{p.phoneNumber}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {found && found.length === 0 && (
            <p className={HINT}>
              Nobody by that name or number. Add them on the{' '}
              <Link href="/crm" className="font-semibold underline text-brand-700 dark:text-brand-300">Citizens &amp; Contacts page</Link> first.
            </p>
          )}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="cb-phone" className={LABEL}>Number to call</label>
          <input id="cb-phone" type="tel" required value={phone} onChange={(e) => setPhone(e.target.value)} className={FIELD} />
        </div>
        <div>
          <label htmlFor="cb-time" className={LABEL}>Date and time (Nigeria)</label>
          <input id="cb-time" type="datetime-local" required value={time} onChange={(e) => setTime(e.target.value)} className={`${FIELD} dark:[color-scheme:dark]`} />
        </div>
      </div>

      <div>
        <label htmlFor="cb-reason" className={LABEL}>What is it about?</label>
        <input id="cb-reason" required maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Road complaint in Rantya" className={FIELD} />
      </div>

      <div>
        <label htmlFor="cb-update" className={LABEL}>What should the assistant tell them?</label>
        <textarea id="cb-update" rows={3} maxLength={1000} value={update} onChange={(e) => setUpdate(e.target.value)} placeholder="Your complaint has been sent to the Ministry of Works." className={FIELD} />
        <p className={HINT}>The assistant says this when it rings. Leave it empty if a member of staff will make the call.</p>
      </div>

      {problem && <p role="alert" className="text-sm font-semibold text-red-700 dark:text-red-400 break-words">{problem}</p>}

      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={!person || saving}
          className="px-4 py-2.5 rounded-xl bg-brand-600 hover:bg-brand-700 text-white font-semibold text-sm whitespace-nowrap disabled:opacity-50"
        >
          {saving ? 'Booking…' : 'Book callback'}
        </button>
        <button type="button" onClick={onClose} className="px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 font-semibold text-sm whitespace-nowrap hover:bg-slate-100 dark:hover:bg-slate-800">
          Close
        </button>
      </div>
    </form>
  );
}
