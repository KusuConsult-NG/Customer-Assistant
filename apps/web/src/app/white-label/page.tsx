"use client";
import React, { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { API_URL, apiFetch } from '@/lib/api';
// The ONE list, shared with the dispatcher that sends these.
//
// This screen used to carry its own copy, and it had drifted: it offered
// `call.ended` while the API dispatched `call.completed`, so a tenant ticked
// Call Ended, saw it saved, and never received one. It offered
// `appointment.booked` and `handover.requested`, which nothing dispatches at
// all, and it did not offer `contact.created`, which is dispatched — leaving
// that one receivable only by a tenant holding `'*'`, which this screen cannot
// set.
import { WEBHOOK_EVENTS, canonicalWebhookEvent, isWebhookEventEnabled } from '@ace/shared-types';
import { RoleNotice, useScreenAccess } from '@/components/RoleNotice';
import {
  Palette, Key, Webhook, Save, CheckCircle2, Loader2, AlertCircle, Lock,
  ToggleLeft, ToggleRight
} from 'lucide-react';

const inputCls = "w-full px-4 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/40 focus:border-blue-500/40 transition-all placeholder-gray-600";
const labelCls = "text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1.5 block uppercase tracking-wider";

export default function WhiteLabelPage() {
  const [org, setOrg] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' } | null>(null);

  const [companyName, setCompanyName] = useState('');

  // Webhook state
  const [webhookUrl, setWebhookUrl] = useState('');
  const [enabledEvents, setEnabledEvents] = useState<string[]>([]);

  const token = typeof window !== 'undefined' ? localStorage.getItem('ace_token') : '';
  const authHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const showToast = (msg: string, type: 'success' | 'error' = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3000);
  };

  const fetchOrg = useCallback(async () => {
    try {
      const res = await apiFetch(`${API_URL}/api/organizations/me`, { headers: authHeaders });
      if (res.ok) {
        const data = await res.json();
        setOrg(data);
        setCompanyName(data.name || '');
        setWebhookUrl(data.webhookUrl || '');
        setEnabledEvents(data.enabledWebhookEvents || []);
      } else {
        // The forms are empty now, so saving them would blank what is stored:
        // both Save buttons stay off until the settings have loaded.
        setToast({ msg: 'Could not load this agency’s settings. Reload the page to change them.', type: 'error' });
      }
    } catch {
      setToast({ msg: 'Could not reach the server to load the settings. Reload the page to change them.', type: 'error' });
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { fetchOrg(); }, [fetchOrg]);

  const saveName = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await apiFetch(`${API_URL}/api/organizations/settings`, {
        method: 'PATCH', headers: authHeaders,
        body: JSON.stringify({ name: companyName }),
      });
      // Read the reason. `throw new Error()` discarded the body, so a refusal
      // the API explained in full — an agency name that is a placeholder, for
      // instance — reached the operator as "Failed to save" and left them to
      // guess what was wrong.
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.message || `Failed to save (${res.status})`);
      }
      showToast('Name saved.');
    } catch (err: any) { showToast(err?.message || 'Failed to save', 'error'); }
    finally { setSaving(false); }
  };

  const saveWebhooks = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await apiFetch(`${API_URL}/api/organizations/settings`, {
        method: 'PATCH', headers: authHeaders,
        body: JSON.stringify({ webhookUrl, enabledWebhookEvents: enabledEvents }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.message || `Failed to save (${res.status})`);
      }
      showToast('Webhook settings saved!');
    } catch (err: any) { showToast(err?.message || 'Failed to save', 'error'); }
    finally { setSaving(false); }
  };

  /**
   * Toggling writes the CANONICAL key and drops every alias of it.
   *
   * A row can already hold `call.completed` from before the two lists were
   * reconciled. Without the filter, un-ticking Call Ended would remove
   * `call.ended` and leave `call.completed` behind — still a live subscription,
   * on a switch the operator had just turned off.
   *
   * A row holding `'*'` is converted to the explicit set on the first toggle.
   * `'*'` cannot express "everything except this one", so without the
   * conversion the switch would read as on, filter nothing, leave `'*'` in
   * place and do nothing at all — a control that moves and changes no
   * subscription. `'*'` is not something this screen can set, so the
   * conversion only ever narrows what was already agreed.
   */
  const toggleEvent = (key: string) => {
    setEnabledEvents(prev => {
      const explicit = prev.includes('*')
        ? WEBHOOK_EVENTS.filter(e => e.delivered).map(e => e.key)
        : prev;
      const others = explicit.filter(e => canonicalWebhookEvent(e) !== canonicalWebhookEvent(key));
      return isWebhookEventEnabled(explicit, key) ? others : [...others, key];
    });
  };

  // This screen exists to CHANGE things, so a member who cannot change
  // anything here is told so instead of being shown the controls and
  // left to discover it by pressing one. Cosmetic either way: the API
  // re-checks the role on every request.
  const access = useScreenAccess('/white-label');
  if (access === 'denied') return <div className="p-6"><RoleNotice path="/white-label" /></div>;

  return (
    <div className="max-w-6xl space-y-6">
      <RoleNotice path="/white-label" />
      {/* Toast */}
      {toast && (
        <div className={`fixed top-5 right-5 z-50 flex items-center gap-3 px-4 py-3 rounded-xl shadow-2xl border text-sm font-medium ${
          toast.type === 'success' ? 'bg-emerald-900/80 border-emerald-200 dark:border-emerald-500/30 text-emerald-700 dark:text-emerald-300' : 'bg-red-900/80 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
        }`}>
          {toast.type === 'success' ? <CheckCircle2 className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
          {toast.msg}
        </div>
      )}

      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
          <Palette className="w-6 h-6 text-purple-700 dark:text-purple-400" /> White-Label & API
        </h1>
        <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">Set the agency's name and connect other systems.</p>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-20"><Loader2 className="w-8 h-8 text-blue-700 dark:text-blue-400 animate-spin" /></div>
      ) : (
        <div className="max-w-3xl">
          <div className="space-y-5">
            {/* Branding */}
            <div className="rounded-2xl bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
              <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2">
                <Palette className="w-4 h-4 text-purple-700 dark:text-purple-400" />
                <h3 className="font-semibold text-slate-900 dark:text-white">Agency Name</h3>
              </div>
              <form onSubmit={saveName} className="p-6 space-y-4">
                <div>
                  <label htmlFor="agency-name" className={labelCls}>Agency Name</label>
                  <input id="agency-name" type="text" value={companyName} onChange={e => setCompanyName(e.target.value)} className={inputCls} placeholder="Your agency" />
                </div>

                <button type="submit" disabled={saving || !org} className="whitespace-nowrap flex items-center gap-2 px-5 py-2.5 rounded-xl bg-brand-600 hover:bg-brand-700 text-white font-semibold text-sm disabled:opacity-50 transition-all shadow-lg shadow-brand-600/20">
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                  Save Name
                </button>
              </form>
            </div>

            {/* API key: issued at Settings, where it is real.
                This card showed "sk-ace-••••" with Show and Copy buttons. The
                organization has no apiKey field, so it was ALWAYS that
                placeholder: Copy put a fake key on the clipboard, and had a
                real key ever been returned it would have been shown in full,
                because the mask only matched the fake prefix. Keys are
                generated, and shown once, at Settings → API Key. */}
            <div className="rounded-2xl bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 shadow-sm p-6 flex items-start gap-3">
              <Key className="w-4 h-4 mt-0.5 text-amber-700 dark:text-amber-400 shrink-0" />
              <div className="text-sm text-slate-700 dark:text-slate-300 space-y-1">
                <p className="font-semibold text-slate-900 dark:text-white">API Access</p>
                <p>
                  API keys are issued at{' '}
                  <Link href="/settings" className="font-semibold text-brand-700 dark:text-brand-300 underline">System Settings → API Key</Link>.
                  A key is shown once, when it is generated, and stored only in a form that cannot be read back.
                </p>
              </div>
            </div>

            {/* Webhooks */}
            <div className="rounded-2xl bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
              <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2">
                <Webhook className="w-4 h-4 text-blue-700 dark:text-blue-400" />
                <h3 className="font-semibold text-slate-900 dark:text-white">Webhook Subscriptions</h3>
              </div>
              <form onSubmit={saveWebhooks} className="p-6 space-y-5">
                <div>
                  <label className={labelCls}>Webhook Endpoint URL</label>
                  <input type="url" value={webhookUrl} onChange={e => setWebhookUrl(e.target.value)} className={inputCls} placeholder="https://yourserver.com/webhook/ace" />
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5">We'll POST JSON events to this URL with <code className="text-blue-700 dark:text-blue-400">X-ACE-Signature</code> header for HMAC verification.</p>
                </div>

                <div>
                  <label className={labelCls}>Event Subscriptions</label>
                  {enabledEvents.includes('*') && (
                    // Otherwise every switch simply reads as on, and an
                    // operator cannot tell a wildcard subscription from having
                    // ticked each box.
                    <p className="text-xs text-blue-700 dark:text-blue-300 mb-2">
                      This agency is subscribed to <code>*</code> — every event, including ones added later.
                      Changing any switch below replaces that with the explicit list.
                    </p>
                  )}
                  <div className="space-y-2">
                    {WEBHOOK_EVENTS.map(ev => (
                      <div key={ev.key} className={`flex items-center justify-between p-3 rounded-xl border transition-all ${ev.delivered ? 'bg-white dark:bg-slate-900/80 border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/60' : 'bg-slate-50 dark:bg-slate-900/40 border-dashed border-slate-300 dark:border-slate-700'}`}>
                        <div>
                          <p className="text-sm font-medium text-slate-800 dark:text-slate-200">{ev.label}</p>
                          <p className="text-xs text-slate-500 dark:text-slate-400">{ev.description}</p>
                          <code className="text-[11px] text-slate-500 dark:text-slate-400">{ev.key}</code>
                          {!ev.delivered && (
                            // An event nobody sends must not be offered as a
                            // subscription: ticked, it waits forever, and an
                            // operator cannot tell "never happened" from
                            // "never implemented".
                            <p className="text-xs text-amber-700 dark:text-amber-300 mt-1">
                              Not sent yet — the platform does not emit this event, so there is nothing to subscribe to.
                            </p>
                          )}
                        </div>
                        {ev.delivered ? (
                          <button type="button" role="switch" aria-checked={isWebhookEventEnabled(enabledEvents, ev.key)} aria-label={ev.label} onClick={() => toggleEvent(ev.key)} className="flex-shrink-0">
                            {isWebhookEventEnabled(enabledEvents, ev.key)
                              ? <ToggleRight className="w-8 h-8 text-blue-700 dark:text-blue-400" />
                              : <ToggleLeft className="w-8 h-8 text-slate-500 dark:text-slate-400" />
                            }
                          </button>
                        ) : (
                          <Lock className="w-5 h-5 flex-shrink-0 text-slate-400 dark:text-slate-500" />
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                <button type="submit" disabled={saving || !org} className="whitespace-nowrap flex items-center gap-2 px-5 py-2.5 rounded-xl bg-brand-600 hover:bg-brand-700 text-white font-semibold text-sm disabled:opacity-50 transition-all shadow-lg shadow-brand-600/20">
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                  Save Webhooks
                </button>
              </form>
            </div>
          </div>

        </div>
      )}
    </div>
  );
}
