"use client";

import React, { useEffect, useRef, useState, useCallback } from 'react';
import { DealStage, LeadStatus, TicketStatus } from '@ace/shared-types';
import { api, API_URL, apiFetch } from '@/lib/api';
import SelfieRequestPanel from '@/components/SelfieRequestPanel';
import SharedEmptyState from '@/components/ui/EmptyState';
import { TableSkeleton } from '@/components/ui/Skeleton';
import { useToast } from '@/components/ui/Toast';
import { RoleNotice } from '@/components/RoleNotice';
import {
  Search, Plus, Users, X, ChevronDown, Phone, Mail,
  Tag, Briefcase, TicketCheck, TrendingUp, Filter,
  MoreHorizontal, Edit2, Trash2, CheckCircle2, Clock,
  AlertCircle, XCircle, ArrowUpRight, LayoutGrid, List,
  Download, ArrowRight, FileText, ExternalLink, ShieldCheck, Target, DollarSign
} from 'lucide-react';
import { lagosDate, lagosDateTime } from '@/lib/lagos-time';

type Tab = 'enrollees' | 'contacts' | 'leads' | 'deals' | 'tickets';
type ViewMode = 'table' | 'kanban';

// The database's own values. A copy typed here had drifted: it offered stages the
// API refuses and left out ones it stores.
const DEAL_STAGES: string[] = Object.values(DealStage);
const LEAD_STATUSES: string[] = Object.values(LeadStatus);
const TICKET_STATUSES: string[] = Object.values(TicketStatus);

/** One page of leads, deals or tickets, and how many there are in all. */
interface ListPage { rows: any[]; total: number; totalPages: number; page: number; error: string | null }
const EMPTY_PAGE: ListPage = { rows: [], total: 0, totalPages: 1, page: 1, error: null };
type PagedList = 'leads' | 'deals' | 'tickets';

/** The server's own reason, or a plain one. */
async function reasonFrom(res: Response, fallback: string): Promise<string> {
  const body = await res.json().catch(() => null);
  return (Array.isArray(body?.message) ? body.message.join(' ') : body?.message) || fallback;
}

async function loadPage(list: PagedList, page: number): Promise<ListPage> {
  try {
    const res = await apiFetch(`${API_URL}/api/crm/${list}?page=${page}`);
    if (!res.ok) return { ...EMPTY_PAGE, page, error: await reasonFrom(res, `The server answered ${res.status}.`) };
    const body = await res.json();
    const rows = Array.isArray(body) ? body : body?.data ?? [];
    const totalPages = body?.totalPages ?? 1;
    // Deleting the last record of the last page leaves it empty: show the one before.
    if (rows.length === 0 && page > totalPages) return loadPage(list, totalPages);
    return { rows, total: body?.total ?? rows.length, totalPages, page, error: null };
  } catch {
    return { ...EMPTY_PAGE, page, error: 'Could not reach the server.' };
  }
}

function Badge({ text, color }: { text: string; color: string }) {
  return (
    <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-extrabold border ${color}`}>
      {text}
    </span>
  );
}

function statusColor(status: string) {
  const map: Record<string, string> = {
    NEW: 'bg-blue-50 dark:bg-blue-500/15 text-blue-700 dark:text-blue-400 border-blue-200 dark:border-blue-500/20',
    CONTACTED: 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-500/20',
    QUALIFIED: 'bg-purple-50 dark:bg-purple-500/15 text-purple-700 dark:text-purple-400 border-purple-200 dark:border-purple-500/20',
    CONVERTED: 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-500/20',
    UNQUALIFIED: 'bg-red-50 dark:bg-red-500/15 text-red-700 dark:text-red-400 border-red-200 dark:border-red-500/20',
    OPEN: 'bg-blue-50 dark:bg-blue-500/15 text-blue-700 dark:text-blue-400 border-blue-200 dark:border-blue-500/20',
    IN_PROGRESS: 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-500/20',
    PENDING_CUSTOMER: 'bg-purple-50 dark:bg-purple-500/15 text-purple-700 dark:text-purple-400 border-purple-200 dark:border-purple-500/20',
    RESOLVED: 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-500/20',
    CLOSED: 'bg-slate-100 dark:bg-slate-800/40 text-slate-700 dark:text-slate-400 border-slate-200 dark:border-slate-700',
    DISCOVERY: 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-400 border-indigo-200 dark:border-indigo-500/20',
    PROPOSAL: 'bg-purple-50 dark:bg-purple-500/15 text-purple-700 dark:text-purple-400 border-purple-200 dark:border-purple-500/20',
    NEGOTIATION: 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-500/20',
    CLOSED_WON: 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-500/20',
    CLOSED_LOST: 'bg-red-50 dark:bg-red-500/15 text-red-700 dark:text-red-400 border-red-200 dark:border-red-500/20',
  };
  return map[status] || 'bg-slate-100 dark:bg-slate-800/40 text-slate-700 dark:text-slate-400 border-slate-200 dark:border-slate-700';
}

export default function CrmPage() {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('enrollees');
  const [viewMode, setViewMode] = useState<ViewMode>('table');
  const [contactTotal, setContactTotal] = useState<number | null>(null);
  const [registrations, setRegistrations] = useState<{ found: number; all: boolean }>({ found: 0, all: true });
  const [lists, setLists] = useState<Record<PagedList, ListPage>>({ leads: EMPTY_PAGE, deals: EMPTY_PAGE, tickets: EMPTY_PAGE });
  // The contact and registration tables load their own rows; this tells them to load again.
  const [refreshKey, setRefreshKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');

  // Modals & Drawers
  const [modalType, setModalType] = useState<'contact' | 'lead' | 'deal' | 'ticket' | null>(null);
  const [selectedContact, setSelectedContact] = useState<any | null>(null);
  // The citizen on file a new ticket is for, when it was opened from their profile.
  const [ticketContact, setTicketContact] = useState<any | null>(null);
  const [quoteData, setQuoteData] = useState<any | null>(null);
  const [cardHtml, setCardHtml] = useState<string | null>(null);

  const handleFetchDigitalCard = async (contactId: string) => {
    try {
      const token = localStorage.getItem('ace_token');
      const res = await apiFetch(`${API_URL}/api/crm/contacts/${contactId}/digital-card`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (res.ok) {
        const data = await res.json();
        setCardHtml(data.html);
      } else {
        toast.error('Could not generate the digital ID card.');
      }
    } catch {
      toast.error('Could not reach the server to generate the card.');
    }
  };

  const handleApproveEnrollee = async (contactId: string) => {
    try {
      const token = localStorage.getItem('ace_token');
      const res = await apiFetch(`${API_URL}/api/crm/contacts/${contactId}/approve-enrollee`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      });
      if (res.ok) {
        const data = await res.json();
        toast.success(`Registration approved. Reference: ${data.policyId}`);
        fetchAll();
      } else {
        toast.error('Could not approve this registration.');
      }
    } catch {
      toast.error('Failed to communicate with the verification server.');
    }
  };

  const handleFetchQuotation = async (dealId: string) => {
    try {
      const token = localStorage.getItem('ace_token');
      const res = await apiFetch(`${API_URL}/api/crm/deals/${dealId}/quotation`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (res.ok) {
        setQuoteData(await res.json());
      } else {
        toast.error('Could not generate the quotation.');
      }
    } catch {
      toast.error('Could not reach the server to generate the quotation.');
    }
  };

  /**
   * The server's own reason a CRM write was refused.
   *
   * Deleting a citizen's record, approving an enrollment and exporting the
   * contact list are OWNER/ADMIN — they were open to every member until now —
   * so a 403 is the commonest outcome of an agent reaching for one. A generic
   * "could not" sends them hunting for a fault instead of asking an admin.
   */
  const refusalFrom = async (res: Response, fallback: string) => {
    const body = await res.json().catch(() => ({} as any));
    const message = Array.isArray(body?.message) ? body.message.join(' ') : body?.message;
    if (message) return String(message);
    return res.status === 403
      ? 'Only an OWNER or ADMIN can do that — it destroys or exports citizen records.'
      : fallback;
  };

  /**
   * Delete a lead, deal or ticket. One record, nothing hanging off it.
   */
  const handleDelete = async (type: string, id: string) => {
    if (!confirm('Are you sure you want to delete this record?')) return;
    try {
      const res = await apiFetch(`${API_URL}/api/crm/${type}/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${localStorage.getItem('ace_token')}` },
      });
      if (res.ok) {
        fetchAll();
      } else {
        toast.error(await refusalFrom(res, 'Could not delete that record.'));
      }
    } catch (err) {
      toast.error('Could not reach the server to delete that record.');
    }
  };

  /**
   * Delete a CITIZEN, which is a different kind of act.
   *
   * Every relation on a contact cascades, so this destroys their appointments,
   * the callbacks promised to them, their open cases and the whole record of
   * what this agency told them. "Are you sure you want to delete this record?"
   * said none of that.
   *
   * The server refuses the first attempt and names exactly what would go. This
   * shows the officer THAT sentence — the counts included — and only then
   * offers to proceed. Kept separate from `handleDelete` because only this one
   * carries an acknowledgement, and a shared call expression would send it to
   * three endpoints that do not read it.
   */
  const handleDeleteContact = async (id: string) => {
    if (!confirm('Are you sure you want to delete this citizen record?')) return;

    try {
      let res = await apiFetch(`${API_URL}/api/crm/contacts/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${localStorage.getItem('ace_token')}` },
      });

      if (res.status === 400) {
        const reason = await refusalFrom(res, 'Could not delete that citizen.');
        // The server's own sentence, with the counts in it — not a rewrite.
        if (!/acknowledge/i.test(reason)) {
          toast.error(reason);
          return;
        }
        if (!confirm(`${reason}\n\nDelete it anyway?`)) return;

        res = await apiFetch(`${API_URL}/api/crm/contacts/${id}`, {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${localStorage.getItem('ace_token')}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ acknowledgeDestroysRelatedRecords: true }),
        });
      }

      if (res.ok) {
        fetchAll();
      } else {
        toast.error(await refusalFrom(res, 'Could not delete that citizen.'));
      }
    } catch (err) {
      toast.error('Could not reach the server to delete that citizen.');
    }
  };

  const token = typeof window !== 'undefined' ? localStorage.getItem('ace_token') : '';
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const pagesRef = useRef(lists);
  useEffect(() => { pagesRef.current = lists; }, [lists]);

  const showPage = useCallback(async (list: PagedList, page: number) => {
    const next = await loadPage(list, page);
    setLists(prev => ({ ...prev, [list]: next }));
  }, []);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    setRefreshKey(k => k + 1);
    const at = pagesRef.current;
    await Promise.all([
      // For the count on the tab; the table reads its own rows.
      apiFetch(`${API_URL}/api/crm/contacts?limit=1`)
        .then(r => (r.ok ? r.json() : null))
        .then(b => setContactTotal(b ? b.total ?? null : null))
        .catch(() => setContactTotal(null)),
      showPage('leads', at.leads.page),
      showPage('deals', at.deals.page),
      showPage('tickets', at.tickets.page),
    ]);
    setLoading(false);
  }, [showPage]);

  useEffect(() => { fetchAll(); }, [fetchAll]);

  /** After a record is added: say whose it is when the number was already on file. */
  /** Show the officer the record they just saved: its own list, unfiltered, and a word that it was saved. */
  const handleAdded = (filedUnder?: any) => {
    const added = modalType && ({
      contact: ['contacts', 'Citizen saved.'],
      lead: ['leads', 'Inquiry saved.'],
      deal: ['deals', 'Programme record saved.'],
      ticket: ['tickets', 'Case ticket saved.'],
    } as const)[modalType];
    if (added) {
      setTab(added[0]);
      setSearch('');
      toast.success(filedUnder ? `${added[1]} That number is already on file as ${filedUnder.fullName}, so it was added to them.` : added[1]);
    }
    setModalType(null);
    setTicketContact(null);
    fetchAll();
  };

  const filtered = <T extends Record<string, any>>(items: T[]) => {
    const list = Array.isArray(items) ? items : [];
    return list.filter(i =>
      (i?.fullName || i?.title || i?.subject || i?.contact?.fullName || '').toLowerCase().includes(search.toLowerCase()) ||
      (i?.phoneNumber || i?.email || i?.contact?.phoneNumber || '').toLowerCase().includes(search.toLowerCase())
    );
  };

  const exportContactsCsv = async () => {
    try {
      const res = await apiFetch(`${API_URL}/api/crm/export/contacts`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `ACE_Contacts_${new Date().toISOString().split('T')[0]}.csv`;
        a.click();
      } else {
        toast.error(await refusalFrom(res, 'Could not export contacts.'));
      }
    } catch {
      toast.error('Could not reach the server to export contacts.');
    }
  };

  const tabs = [
    { id: 'enrollees' as Tab, label: 'Registration Desk', count: `${registrations.found}${registrations.all ? '' : '+'}`, icon: <ShieldCheck className="w-4 h-4 text-emerald-500" /> },
    { id: 'contacts' as Tab, label: 'All Contacts & Directory', count: contactTotal ?? '–', icon: <Users className="w-4 h-4" /> },
    { id: 'leads' as Tab, label: 'Prospects & Inquiries', count: lists.leads.error ? '–' : lists.leads.total, icon: <TrendingUp className="w-4 h-4" /> },
    { id: 'deals' as Tab, label: 'Service Requests & Programmes', count: lists.deals.error ? '–' : lists.deals.total, icon: <Briefcase className="w-4 h-4" /> },
    { id: 'tickets' as Tab, label: 'Citizen Cases & Tickets', count: lists.tickets.error ? '–' : lists.tickets.total, icon: <TicketCheck className="w-4 h-4" /> },
  ];

  return (
    <div className="space-y-6 max-w-7xl pb-12">
      <RoleNotice path="/crm" />
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
            <Users className="w-6 h-6 text-brand-700 dark:text-brand-300" /> Citizens &amp; Contacts
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">Manage Plateau State citizen profiles, service registrations, inquiries, and grievance reports.</p>
        </div>
        <div className="flex items-center gap-2">
          {tab === 'contacts' && (
            <button
              onClick={exportContactsCsv}
              className="whitespace-nowrap flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white text-sm font-semibold transition-all shadow-sm"
            >
              <Download className="w-4 h-4" /> Export Citizens CSV
            </button>
          )}
          <button
            onClick={() => setModalType(tab === 'contacts' ? 'contact' : tab === 'leads' ? 'lead' : tab === 'deals' ? 'deal' : 'ticket')}
            className="whitespace-nowrap flex items-center gap-2 px-4 py-2.5 rounded-xl text-white font-semibold transition-all text-sm shadow-md"
            style={{ background: 'linear-gradient(135deg, #3b6102, #4d7d02)' }}
          >
            <Plus className="w-4 h-4" />
            Add {tab === 'contacts' ? 'Citizen' : tab === 'leads' ? 'Inquiry' : tab === 'deals' ? 'Programme Record' : 'Case Ticket'}
          </button>
        </div>
      </div>

      {/* Tabs & Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
        <div className="flex flex-wrap gap-1 p-1 rounded-xl bg-slate-200/70 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/50 w-fit max-w-full">
          {tabs.map(t => (
            <button
              key={t.id}
              onClick={() => { setTab(t.id); setSearch(''); }}
              className={`whitespace-nowrap flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-bold transition-all ${
                tab === t.id
                  ? 'bg-brand-600 text-white shadow-md shadow-brand-600/20'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-white/50 dark:hover:bg-slate-700/50'
              }`}
            >
              {t.icon}
              {t.label}
              <span className={`text-xs px-1.5 py-0.5 rounded-full font-extrabold ${
                tab === t.id ? 'bg-slate-200 dark:bg-slate-700 text-slate-900 dark:text-white' : 'bg-slate-300 dark:bg-slate-700 text-slate-700 dark:text-slate-300'
              }`}>{t.count}</span>
            </button>
          ))}
        </div>

        {tab === 'deals' && (
          <div className="flex items-center gap-1 p-1 rounded-xl bg-slate-200/70 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/50">
            <button
              onClick={() => setViewMode('table')}
              className={`whitespace-nowrap flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                viewMode === 'table' ? 'bg-brand-600 text-white shadow-sm' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <List className="w-3.5 h-3.5" /> Table
            </button>
            <button
              onClick={() => setViewMode('kanban')}
              className={`whitespace-nowrap flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                viewMode === 'kanban' ? 'bg-brand-600 text-white shadow-sm' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <LayoutGrid className="w-3.5 h-3.5" /> Kanban Board
            </button>
          </div>
        )}
      </div>

      {/* Search Bar */}
      <div className="relative max-w-md">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500 dark:text-slate-400" />
        <input
          type="text"
          placeholder={`Search ${tab}...`}
          value={search}
          onChange={e => setSearch(e.target.value)}
          className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 text-sm shadow-sm font-medium"
        />
      </div>

      {/* Content Area */}
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden bg-white dark:bg-slate-900/80 shadow-sm">
        {tab === 'enrollees' ? (
          <EnrolleesDeskTable
            searchQuery={search}
            onSelectContact={(c) => setSelectedContact(c)}
            onApprove={(id) => handleApproveEnrollee(id)}
            onViewCard={(id) => handleFetchDigitalCard(id)}
            refreshKey={refreshKey}
            onCount={setRegistrations}
          />
        ) : tab === 'contacts' ? (
          <ContactsTable
            searchQuery={search}
            onAdd={() => setModalType('contact')}
            onSelectContact={(c) => setSelectedContact(c)}
            onDelete={(id) => handleDeleteContact(id)}
            refreshKey={refreshKey}
          />
        ) : lists[tab].error ? (
          <SharedEmptyState
            icon={AlertCircle}
            title="Could not load this list"
            description={lists[tab].error!}
            actions={[{ label: 'Try again', primary: true, onClick: fetchAll }]}
          />
        ) : tab === 'leads' ? (
          <LeadsTable
            data={filtered(lists.leads.rows)}
            loading={loading}
            onAdd={() => setModalType('lead')}
            onRefresh={fetchAll}
            onDelete={(id) => handleDelete('leads', id)}
          />
        ) : tab === 'deals' ? (
          viewMode === 'kanban' ? (
            <DealsKanban data={filtered(lists.deals.rows)} loading={loading} onAdd={() => setModalType('deal')} onRefresh={fetchAll} onDelete={(id) => handleDelete('deals', id)} onQuote={(id) => handleFetchQuotation(id)} />
          ) : (
            <DealsTable onePage={lists.deals.totalPages > 1} data={filtered(lists.deals.rows)} loading={loading} onAdd={() => setModalType('deal')} onDelete={(id) => handleDelete('deals', id)} onQuote={(id) => handleFetchQuotation(id)} />
          )
        ) : (
          <TicketsTable data={filtered(lists.tickets.rows)} loading={loading} onAdd={() => setModalType('ticket')} onRefresh={fetchAll} onDelete={(id) => handleDelete('tickets', id)} />
        )}
        {tab !== 'enrollees' && tab !== 'contacts' && lists[tab].totalPages > 1 && (
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-t border-slate-200 dark:border-slate-800">
            <span className="text-sm text-slate-500 dark:text-slate-400">
              {lists[tab].total} in all, newest first.{search && ' Search looks only at the page shown.'}
            </span>
            <div className="flex gap-2">
              <button onClick={() => showPage(tab, lists[tab].page - 1)} disabled={lists[tab].page <= 1} className="px-3 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-800 dark:text-slate-200 text-sm font-semibold">Previous</button>
              <span className="text-sm text-slate-600 dark:text-slate-400 flex items-center font-medium">Page {lists[tab].page} of {lists[tab].totalPages}</span>
              <button onClick={() => showPage(tab, lists[tab].page + 1)} disabled={lists[tab].page >= lists[tab].totalPages} className="px-3 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-800 dark:text-slate-200 text-sm font-semibold">Next</button>
            </div>
          </div>
        )}
      </div>

      {/* Modals */}
      {modalType === 'contact' && (
        <AddContactModal onClose={() => setModalType(null)} onAdded={() => handleAdded()} />
      )}
      {modalType === 'lead' && (
        <AddLeadModal onClose={() => setModalType(null)} onAdded={handleAdded} />
      )}
      {modalType === 'deal' && (
        <AddDealModal onClose={() => setModalType(null)} onAdded={handleAdded} />
      )}
      {modalType === 'ticket' && (
        <AddTicketModal contact={ticketContact} onClose={() => { setModalType(null); setTicketContact(null); }} onAdded={handleAdded} />
      )}

      {/* Contact Details Drawer */}
      {selectedContact && (
        <ContactDetailModal
          contact={selectedContact}
          onClose={() => setSelectedContact(null)}
          onErased={() => { setSelectedContact(null); fetchAll(); }}
          onOpenTicket={() => { setTicketContact(selectedContact); setSelectedContact(null); setModalType('ticket'); }}
        />
      )}
      
      {/* Digital ID Card Preview Modal */}
      {cardHtml && (
        <ModalWrapper title="Digital Identity Card" onClose={() => setCardHtml(null)}>
          <div className="space-y-4 py-2">
            <div className="rounded-2xl overflow-hidden border border-slate-700 bg-slate-950 p-2 shadow-2xl flex justify-center">
              <iframe
                srcDoc={cardHtml}
                // The card carries what a citizen typed. An empty sandbox shows it
                // without running anything, away from this page's session.
                sandbox=""
                title="Digital Identity Card"
                className="w-full h-[520px] rounded-xl border-0"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => printCard(cardHtml)}
                className="px-4 py-2 rounded-xl text-white font-bold text-xs shadow-md bg-brand-600 hover:bg-brand-700 transition-all"
              >
                Print / Download Card
              </button>
              <button
                onClick={() => setCardHtml(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-bold text-xs"
              >
                Close
              </button>
            </div>
          </div>
        </ModalWrapper>
      )}

      {/* Real Quotation Preview Modal */}
      {quoteData && (
        <ModalWrapper title={`Quotation Preview — ${quoteData.quotationNumber}`} onClose={() => setQuoteData(null)}>
          <div className="space-y-4 text-xs text-slate-700 dark:text-slate-300 py-2">
            <div className="p-4 rounded-xl bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 shadow-sm flex justify-between items-start">
              <div>
                <p className="font-bold text-slate-900 dark:text-white text-base">{quoteData.organizationName}</p>
                <p className="text-slate-600 dark:text-slate-400">{quoteData.organizationPhone}</p>
              </div>
              <div className="text-right">
                <p className="font-mono text-purple-700 dark:text-purple-400 font-bold">{quoteData.quotationNumber}</p>
                <p className="text-slate-500 dark:text-slate-400">Valid Until: {quoteData.validUntil}</p>
              </div>
            </div>

            <div className="p-3 rounded-lg bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800">
              <p className="text-slate-500 dark:text-slate-400 font-semibold uppercase text-[10px] tracking-wider mb-1">Prepared For</p>
              <p className="font-bold text-slate-900 dark:text-white text-sm">{quoteData.customerName}</p>
              <p className="text-slate-600 dark:text-slate-400">{quoteData.customerPhone}</p>
            </div>

            <div className="table-responsive"><table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 uppercase text-[10px]">
                  <th className="py-2">Description</th>
                  <th className="py-2 text-right">Qty</th>
                  <th className="py-2 text-right">Unit Price</th>
                  <th className="py-2 text-right">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.04]">
                {(quoteData.items || []).map((item: any, idx: number) => (
                  <tr key={idx}>
                    <td className="py-2 font-medium text-slate-900 dark:text-white">{item.description}</td>
                    <td className="py-2 text-right">{item.quantity}</td>
                    <td className="py-2 text-right">₦{(item.unitPrice || 0).toLocaleString()}</td>
                    <td className="py-2 text-right font-bold text-emerald-700 dark:text-emerald-400">₦{(item.totalPrice || 0).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>

            <div className="border-t border-slate-200 dark:border-slate-800 pt-3 flex justify-between items-center text-sm font-bold">
              <span>Grand Total</span>
              <span className="text-emerald-700 dark:text-emerald-400 text-lg">₦{(quoteData.grandTotal || 0).toLocaleString()}</span>
            </div>

            <div className="flex gap-2 pt-2">
              <button
                onClick={() => window.print()}
                className="flex-1 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-semibold text-xs transition-all shadow-lg shadow-purple-500/20"
              >
                Print / Download PDF
              </button>
              <button
                onClick={() => setQuoteData(null)}
                className="px-4 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white font-semibold text-xs transition-all"
              >
                Close
              </button>
            </div>
          </div>
        </ModalWrapper>
      )}
    </div>
  );
}

// ─────────────────────────── Contacts Table ────────────────────────────
function ContactsTable({ searchQuery, refreshKey, onAdd, onSelectContact, onDelete }: { searchQuery: string; refreshKey: number; onAdd: () => void; onSelectContact: (c: any) => void; onDelete: (id: string) => void }) {
  const [data, setData] = useState<any[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  // Starts true. With it false, the 300ms debounce plus a ~1s round trip rendered the
  // "no contacts yet" empty state first — telling a populated account it was empty.
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    const fetchContacts = async () => {
      setLoading(true);
      try {
        const url = searchQuery
          ? `${API_URL}/api/crm/contacts/search?q=${encodeURIComponent(searchQuery)}&page=${page}`
          : `${API_URL}/api/crm/contacts?page=${page}`;
        const res = await apiFetch(url);
        if (!res.ok) throw new Error(await reasonFrom(res, `The server answered ${res.status}.`));
        const json = await res.json();
        if (active) {
          if (Array.isArray(json)) {
            setData(json);
            setTotal(json.length);
            setTotalPages(1);
          } else if (json.data) {
            setData(json.data);
            setTotal(json.total || json.data.length);
            setTotalPages(json.totalPages || 1);
          } else {
            setData([]);
          }
          setError(null);
        }
      } catch (e: any) {
        // Previously swallowed: a failed request looked identical to an empty account.
        if (active) setError(e?.message || 'Could not load contacts.');
      }
      if (active) setLoading(false);
    };
    const timer = setTimeout(fetchContacts, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [searchQuery, page, refreshKey, attempt]);

  // A new query starts from the first page; otherwise searching from page 3 shows
  // "no results" for a term that matches plenty.
  useEffect(() => { setPage(1); }, [searchQuery]);

  // The page owns the search box. This table used to render a second one, so the
  // contacts tab showed two search inputs, only one of which reached the server.
  return (
    <div className="p-4">
      {loading ? (
        <TableSkeleton rows={6} columns={6} />
      ) : error ? (
        <SharedEmptyState
          icon={Users}
          title="Could not load contacts"
          description={error}
          actions={[{ label: 'Try again', primary: true, onClick: () => setAttempt((n) => n + 1) }]}
        />
      ) : data.length === 0 ? (
        searchQuery ? (
          <SharedEmptyState
            icon={Search}
            title={`No contacts match "${searchQuery}"`}
            description="Try a partial name, a phone number, or an email address."
          />
        ) : (
          <SharedEmptyState
            icon={Users}
            title="No contacts yet"
            description="Contacts are created automatically when someone messages you on WhatsApp or calls your number. You can also add them yourself or import a list."
            actions={[
              { label: 'Add a contact', primary: true, icon: Plus, onClick: onAdd },
              { label: 'Connect WhatsApp', href: '/settings' },
              { label: 'Set up a number', href: '/telephony' },
            ]}
          />
        )
      ) : (
        <>
          <div className="table-responsive"><table className="w-full text-sm text-left">
            <thead className="bg-slate-100 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 font-bold">
              <tr>
                <th className="px-5 py-3.5">Name</th>
                <th className="px-5 py-3.5">Phone Number</th>
                <th className="px-5 py-3.5">Email</th>
                <th className="px-5 py-3.5">Tags</th>
                <th className="px-5 py-3.5">Created</th>
                <th className="px-5 py-3.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/40">
              {data.map((c) => (
                <tr key={c.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors group cursor-pointer" onClick={() => onSelectContact(c)}>
                  <td className="px-5 py-4">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-full bg-indigo-100 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-400 font-extrabold text-xs flex items-center justify-center flex-shrink-0">
                        {(c.fullName || 'U')[0].toUpperCase()}
                      </div>
                      <span className="font-bold text-slate-900 dark:text-slate-100 group-hover:text-indigo-600 dark:group-hover:text-indigo-600 dark:text-indigo-400 transition-colors">{c.fullName}</span>
                    </div>
                  </td>
                  <td className="px-5 py-4 text-slate-700 dark:text-slate-300 font-mono text-xs font-medium">{c.phoneNumber || '—'}</td>
                  <td className="px-5 py-4 text-slate-600 dark:text-slate-400 text-xs font-medium">{c.email || '—'}</td>
                  <td className="px-5 py-4">
                    <div className="flex gap-1 flex-wrap">
                      {/* No invented default. The detail panel was fixed for
                          exactly this and the TABLE was missed, so a citizen
                          with no tags was still shown one here — "customer",
                          rendered identically to a tag an officer assigned. */}
                      {(c.tags ?? []).length > 0 ? (
                        (c.tags as string[]).map((t: string) => (
                          <Badge key={t} text={t} color="bg-indigo-50 dark:bg-indigo-500/10 text-indigo-700 dark:text-indigo-400 border-indigo-200 dark:border-indigo-500/20" />
                        ))
                      ) : (
                        <span className="text-xs text-slate-400 dark:text-slate-500">—</span>
                      )}
                    </div>
                  </td>
                  <td className="px-5 py-4 text-slate-500 dark:text-slate-400 text-xs">{c.createdAt ? lagosDate(c.createdAt) : '—'}</td>
                  <td className="px-5 py-4 text-right space-x-2">
                    <button
                      onClick={(e) => { e.stopPropagation(); onSelectContact(c); }}
                      className="px-3 py-1 rounded-lg bg-indigo-50 dark:bg-indigo-500/10 text-indigo-700 dark:text-indigo-400 hover:bg-indigo-100 dark:hover:bg-indigo-100 dark:bg-indigo-500/20 text-xs font-bold transition-all"
                    >
                      View Profile
                    </button>
                    <button aria-label="Delete" onClick={(e) => { e.stopPropagation(); onDelete(c.id); }} className="p-1.5 rounded-lg bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-100 dark:bg-red-500/20 transition-all">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
          {totalPages > 1 && (
            <div className="flex items-center justify-between p-4 border-t border-slate-200 dark:border-slate-800">
              <span className="text-sm text-slate-500 dark:text-slate-400">{total} total contacts</span>
              <div className="flex gap-2">
                <button onClick={() => setPage(p => Math.max(1, p-1))} disabled={page === 1} className="px-3 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-800 dark:text-slate-200 text-sm font-semibold">Previous</button>
                <span className="text-sm text-slate-600 dark:text-slate-400 flex items-center font-medium">Page {page} of {totalPages}</span>
                <button onClick={() => setPage(p => Math.min(totalPages, p+1))} disabled={page === totalPages} className="px-3 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-800 dark:text-slate-200 text-sm font-semibold">Next</button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Change a record's state, and say so when the server refuses.
 *
 * All three of these — a lead's status, a deal's stage, a ticket's status —
 * fired the request, ignored the response, and re-read the list. The DISPLAY
 * stayed honest (the refreshed row shows what the server actually holds, not
 * what was clicked), but the operator got no explanation: the dropdown simply
 * snapped back. A VIEWER has no write access here, so for them every one of
 * these was a control that silently did nothing.
 *
 * Returns the server's own message on failure, or null on success.
 */
async function patchState(url: string, body: Record<string, unknown>): Promise<string | null> {
  const token = localStorage.getItem('ace_token');
  try {
    const res = await apiFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    if (res.ok) return null;
    const payload = await res.json().catch(() => null);
    return (
      (Array.isArray(payload?.message) ? payload.message.join(' ') : payload?.message) ||
      `That change was refused (HTTP ${res.status}).`
    );
  } catch {
    return 'Could not reach the server to make that change.';
  }
}

/** A refusal, shown where the operator clicked. */
function ChangeError({ message, onDismiss }: { message: string | null; onDismiss: () => void }) {
  if (!message) return null;
  return (
    <div className="mx-5 mb-3 p-3 rounded-xl bg-red-500/[0.06] border border-red-200 dark:border-red-500/20 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-3">
      <span>{message}</span>
      <button onClick={onDismiss} aria-label="Dismiss" className="font-bold hover:underline shrink-0">
        Dismiss
      </button>
    </div>
  );
}

// ─────────────────────────── Leads Table ────────────────────────────
function LeadsTable({ data, loading, onAdd, onRefresh, onDelete }: { data: any[]; loading: boolean; onAdd: () => void; onRefresh: () => void; onDelete: (id: string) => void }) {
  const [changeError, setChangeError] = useState<string | null>(null);
  const updateStatus = async (id: string, status: string) => {
    setChangeError(await patchState(`${API_URL}/api/crm/leads/${id}/status`, { status }));
    onRefresh();
  };

  if (loading) return <div className="p-4"><TableSkeleton rows={5} columns={5} /></div>;
  if (data.length === 0) return (
    <SharedEmptyState
      icon={Target}
      title="No leads yet"
      description="A lead is created when the AI qualifies a customer in conversation, or you can add one yourself."
      actions={[
        { label: 'Add a lead', primary: true, icon: Plus, onClick: onAdd },
        { label: 'Automate this', href: '/workflows' },
      ]}
      hint="Tip: a workflow on the “Message received” trigger can create leads automatically."
    />
  );
  return (
    <>
      <ChangeError message={changeError} onDismiss={() => setChangeError(null)} />
    <div className="table-responsive"><table className="w-full text-sm text-left">
      <thead className="bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 shadow-sm border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400">
        <tr>
          <th className="px-5 py-3.5 font-medium">Lead Name</th>
          <th className="px-5 py-3.5 font-medium">Phone Number</th>
          <th className="px-5 py-3.5 font-medium">Notes / Context</th>
          <th className="px-5 py-3.5 font-medium">Status</th>
          <th className="px-5 py-3.5 font-medium">Created</th>
          <th className="px-5 py-3.5 font-medium text-right">Actions</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-white/[0.04]">
        {data.map((l) => (
          <tr key={l.id} className="hover:bg-white dark:bg-slate-900/80 transition-colors">
            <td className="px-5 py-4">
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-full bg-purple-500/15 text-purple-700 dark:text-purple-400 font-bold text-xs flex items-center justify-center flex-shrink-0">
                  {(l.contact?.fullName || 'U')[0].toUpperCase()}
                </div>
                <div>
                  <p className="font-semibold text-slate-800 dark:text-slate-200">{l.contact?.fullName || 'Anonymous Prospect'}</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">{l.contact?.email || ''}</p>
                </div>
              </div>
            </td>
            <td className="px-5 py-4 text-slate-600 dark:text-slate-400 font-mono text-xs">{l.contact?.phoneNumber || '—'}</td>
            <td className="px-5 py-4 text-xs text-slate-600 dark:text-slate-400 truncate max-w-xs">{l.notes || 'Captured via AI conversation'}</td>
            <td className="px-5 py-4">
              <select
                value={l.status}
                onChange={e => updateStatus(l.id, e.target.value)}
                className={`text-xs font-bold rounded-full px-3 py-1 border cursor-pointer outline-none bg-white dark:bg-slate-900 ${statusColor(l.status)}`}
              >
                {LEAD_STATUSES.map(s => (
                  <option key={s} value={s} className="bg-slate-50 dark:bg-slate-50 dark:bg-slate-900/90 border border-slate-200 dark:border-slate-800 shadow-sm text-slate-900 dark:text-white">{s}</option>
                ))}
              </select>
            </td>
            <td className="px-5 py-4 text-slate-500 dark:text-slate-400 text-xs">{l.createdAt ? lagosDate(l.createdAt) : '—'}</td>
            <td className="px-5 py-4 text-right">
              <button aria-label="Delete" onClick={() => onDelete(l.id)} className="p-1.5 rounded-lg bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-400 hover:bg-red-100 dark:bg-red-500/20 transition-all">
                <Trash2 className="w-4 h-4" />
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table></div>
    </>
  );
}

// ─────────────────────────── Deals Table ────────────────────────────
function DealsTable({ onePage, data, loading, onAdd, onDelete, onQuote }: { /** More deals exist than are shown, so the sums are this page's. */ onePage: boolean; data: any[]; loading: boolean; onAdd: () => void; onDelete: (id: string) => void; onQuote: (id: string) => void }) {
  const safeData = Array.isArray(data) ? data : [];
  if (loading) return <div className="p-4"><TableSkeleton rows={5} columns={5} /></div>;
  if (safeData.length === 0) return (
    <SharedEmptyState
      icon={DollarSign}
      title="Nothing in the pipeline"
      description="Add a deal to start tracking value through discovery, proposal and close."
      actions={[{ label: 'Add a deal', primary: true, icon: Plus, onClick: onAdd }]}
    />
  );

  const totalValue = safeData.reduce((sum, d) => sum + (d.amount || 0), 0);
  const wonValue = safeData.filter(d => d.stage === 'CLOSED_WON').reduce((sum, d) => sum + (d.amount || 0), 0);

  return (
    <div>
      <div className="grid grid-cols-3 gap-4 p-5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/80">
        <div className="text-center">
          <p className="text-2xl font-extrabold text-slate-900 dark:text-white">₦{totalValue.toLocaleString()}</p>
          <p className="text-xs text-slate-500 dark:text-slate-400">Pipeline Total Value{onePage && ' (this page)'}</p>
        </div>
        <div className="text-center">
          <p className="text-2xl font-extrabold text-emerald-700 dark:text-emerald-400">₦{wonValue.toLocaleString()}</p>
          <p className="text-xs text-slate-500 dark:text-slate-400">Closed Won Revenue{onePage && ' (this page)'}</p>
        </div>
        <div className="text-center">
          <p className="text-2xl font-extrabold text-slate-900 dark:text-white">{safeData.length}</p>
          <p className="text-xs text-slate-500 dark:text-slate-400">{onePage ? 'Deals on this page' : 'Active Deals'}</p>
        </div>
      </div>
      <div className="table-responsive"><table className="w-full text-sm text-left">
        <thead className="bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 shadow-sm border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400">
          <tr>
            <th className="px-5 py-3.5 font-medium">Deal Title</th>
            <th className="px-5 py-3.5 font-medium">Contact</th>
            <th className="px-5 py-3.5 font-medium">Amount</th>
            <th className="px-5 py-3.5 font-medium">Stage</th>
            <th className="px-5 py-3.5 font-medium">Created</th>
            <th className="px-5 py-3.5 font-medium text-right">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-white/[0.04]">
          {safeData.map((d) => (
            <tr key={d.id} className="hover:bg-white dark:bg-slate-900/80 transition-colors">
              <td className="px-5 py-4 font-semibold text-slate-800 dark:text-slate-200">{d.title || 'Untitled Deal'}</td>
              <td className="px-5 py-4 text-slate-600 dark:text-slate-400 text-xs">{d.contact?.fullName || '—'}</td>
              <td className="px-5 py-4 font-bold text-emerald-700 dark:text-emerald-400">₦{(d.amount || 0).toLocaleString()}</td>
              <td className="px-5 py-4"><Badge text={d.stage || '—'} color={statusColor(d.stage)} /></td>
              <td className="px-5 py-4 text-slate-500 dark:text-slate-400 text-xs">{d.createdAt ? lagosDate(d.createdAt) : '—'}</td>
              <td className="px-5 py-4 text-right space-x-2">
                <button onClick={() => onQuote(d.id)} className="px-2 py-1.5 rounded-lg bg-purple-50 dark:bg-purple-500/10 text-purple-700 dark:text-purple-400 hover:bg-purple-100 dark:bg-purple-500/20 text-xs font-semibold transition-all">Generate Quotation</button>
                <button aria-label="Delete" onClick={() => onDelete(d.id)} className="p-1.5 rounded-lg bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-400 hover:bg-red-100 dark:bg-red-500/20 transition-all"><Trash2 className="w-4 h-4" /></button>
              </td>
            </tr>
          ))}
        </tbody>
      </table></div>
    </div>
  );
}

// ─────────────────────────── Deals Kanban Board ────────────────────────────
function DealsKanban({ data, loading, onAdd, onRefresh, onDelete, onQuote }: { data: any[]; loading: boolean; onAdd: () => void; onRefresh: () => void; onDelete: (id: string) => void; onQuote: (id: string) => void }) {
  const safeData = Array.isArray(data) ? data : [];
  const [changeError, setChangeError] = useState<string | null>(null);
  const updateStage = async (id: string, stage: string) => {
    setChangeError(await patchState(`${API_URL}/api/crm/deals/${id}/stage`, { stage }));
    onRefresh();
  };

  return (
    <div className="p-5 overflow-x-auto">
      <ChangeError message={changeError} onDismiss={() => setChangeError(null)} />
      <div className="flex gap-4 min-w-[1100px]">
        {DEAL_STAGES.map((stage) => {
          const stageDeals = safeData.filter(d => d.stage === stage);
          const stageTotal = stageDeals.reduce((sum, d) => sum + (d.amount || 0), 0);
          return (
            <div key={stage} className="w-72 flex-shrink-0 bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 flex flex-col gap-3">
              <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
                <span className="font-bold text-xs text-slate-800 dark:text-slate-200 uppercase tracking-wider">{stage.replace('_', ' ')}</span>
                <span className="text-xs px-2 py-0.5 rounded-full bg-white/[0.06] text-slate-600 dark:text-slate-400 font-bold">{stageDeals.length}</span>
              </div>
              <p className="text-xs font-bold text-emerald-700 dark:text-emerald-400">₦{stageTotal.toLocaleString()}</p>
              <div className="space-y-2.5 flex-1 min-h-[300px]">
                {stageDeals.map((deal) => (
                  <div key={deal.id} className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-2 hover:border-blue-200 dark:border-blue-500/30 transition-all">
                    <div className="flex items-center justify-between">
                      <p className="font-semibold text-sm text-slate-900 dark:text-white">{deal.title}</p>
                      <button aria-label="Delete" onClick={() => onDelete(deal.id)} className="text-slate-500 dark:text-slate-400 hover:text-red-600 dark:text-red-400"><Trash2 className="w-3.5 h-3.5" /></button>
                    </div>
                    <p className="text-xs text-slate-600 dark:text-slate-400">{deal.contact?.fullName || 'No contact'}</p>
                    <p className="text-sm font-bold text-emerald-700 dark:text-emerald-400">₦{(deal.amount || 0).toLocaleString()}</p>
                    <button onClick={() => onQuote(deal.id)} className="w-full mt-1 py-1 text-[10px] rounded bg-purple-50 dark:bg-purple-500/10 text-purple-700 dark:text-purple-400 font-bold border border-purple-200 dark:border-purple-500/20 hover:bg-purple-100 dark:bg-purple-500/20">Generate Quotation</button>
                    <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between">
                      <span className="text-[10px] text-slate-500 dark:text-slate-400">{lagosDate(deal.createdAt)}</span>
                      <select
                        value={deal.stage}
                        onChange={e => updateStage(deal.id, e.target.value)}
                        className="bg-white dark:bg-slate-900 text-[10px] text-slate-700 dark:text-slate-300 rounded px-1.5 py-0.5 border border-slate-200 dark:border-slate-800 outline-none"
                      >
                        {DEAL_STAGES.map(s => (
                          <option key={s} value={s}>{s.replace('_', ' ')}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─────────────────────────── Tickets Table ────────────────────────────
function TicketsTable({ data, loading, onAdd, onRefresh, onDelete }: { data: any[]; loading: boolean; onAdd: () => void; onRefresh: () => void; onDelete: (id: string) => void }) {
  const [changeError, setChangeError] = useState<string | null>(null);
  const updateStatus = async (id: string, status: string) => {
    setChangeError(await patchState(`${API_URL}/api/crm/tickets/${id}/status`, { status }));
    onRefresh();
  };

  const priorityColor: Record<string, string> = {
    LOW: 'bg-slate-100 dark:bg-slate-500/10 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-500/20',
    MEDIUM: 'bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-500/20',
    HIGH: 'bg-orange-50 dark:bg-orange-500/10 text-orange-600 dark:text-orange-400 border-orange-200 dark:border-orange-500/20',
    URGENT: 'bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-400 border-red-200 dark:border-red-500/20',
  };

  if (loading) return <div className="p-4"><TableSkeleton rows={5} columns={5} /></div>;
  if (data.length === 0) return (
    <SharedEmptyState
      icon={TicketCheck}
      title="No open tickets"
      description="Tickets appear here when a customer reports a problem, or when a workflow opens one for you."
      actions={[
        { label: 'Open a ticket', primary: true, icon: Plus, onClick: onAdd },
        { label: 'Automate this', href: '/workflows' },
      ]}
    />
  );
  return (
    <>
      <ChangeError message={changeError} onDismiss={() => setChangeError(null)} />
    <div className="table-responsive"><table className="w-full text-sm text-left">
      <thead className="bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 shadow-sm border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400">
        <tr>
          <th className="px-5 py-3.5 font-medium">Subject</th>
          <th className="px-5 py-3.5 font-medium">Contact</th>
          <th className="px-5 py-3.5 font-medium">Priority</th>
          <th className="px-5 py-3.5 font-medium">Status</th>
          <th className="px-5 py-3.5 font-medium">Created</th>
          <th className="px-5 py-3.5 font-medium text-right">Actions</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-white/[0.04]">
        {data.map((t) => (
          <tr key={t.id} className="hover:bg-white dark:bg-slate-900/80 transition-colors">
            <td className="px-5 py-4">
              <p className="font-semibold text-slate-800 dark:text-slate-200 truncate max-w-[250px]">{t.subject || 'No subject'}</p>
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate max-w-[250px]">{t.description?.slice(0, 60)}...</p>
            </td>
            <td className="px-5 py-4 text-slate-600 dark:text-slate-400 text-xs">{t.contact?.fullName || '—'}</td>
            <td className="px-5 py-4"><Badge text={t.priority || 'MEDIUM'} color={priorityColor[t.priority] || priorityColor.MEDIUM} /></td>
            <td className="px-5 py-4">
              <select
                value={t.status}
                onChange={e => updateStatus(t.id, e.target.value)}
                className={`text-xs font-bold rounded-full px-3 py-1 border cursor-pointer outline-none bg-white dark:bg-slate-900 ${statusColor(t.status)}`}
              >
                {TICKET_STATUSES.map(s => <option key={s} value={s} className="bg-slate-50 dark:bg-slate-50 dark:bg-slate-900/90 border border-slate-200 dark:border-slate-800 shadow-sm text-slate-900 dark:text-white">{s}</option>)}
              </select>
            </td>
            <td className="px-5 py-4 text-slate-500 dark:text-slate-400 text-xs">{t.createdAt ? lagosDate(t.createdAt) : '—'}</td>
            <td className="px-5 py-4 text-right">
              <button aria-label="Delete" onClick={() => onDelete(t.id)} className="p-1.5 rounded-lg bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-400 hover:bg-red-100 dark:bg-red-500/20 transition-all"><Trash2 className="w-4 h-4" /></button>
            </td>
          </tr>
        ))}
      </tbody>
    </table></div>
    </>
  );
}

function ModalWrapper({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm">
      <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-2xl space-y-4">
        <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
          <h2 className="text-lg font-bold text-slate-900 dark:text-white">{title}</h2>
          <button aria-label="Close" onClick={onClose} className="text-slate-500 dark:text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 transition-colors">
            <X className="w-5 h-5" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5 block">{label}</span>
      {children}
    </label>
  );
}

const inputCls = "w-full px-4 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/40 transition-all placeholder-slate-400 font-medium";
const selectCls = `${inputCls} appearance-none cursor-pointer bg-white dark:bg-slate-800`;

// All 36 Nigerian states + FCT, for the contact location picker.
const NIGERIAN_STATES = [
  'Abia', 'Adamawa', 'Akwa Ibom', 'Anambra', 'Bauchi', 'Bayelsa', 'Benue', 'Borno',
  'Cross River', 'Delta', 'Ebonyi', 'Edo', 'Ekiti', 'Enugu', 'FCT (Abuja)', 'Gombe',
  'Imo', 'Jigawa', 'Kaduna', 'Kano', 'Katsina', 'Kebbi', 'Kogi', 'Kwara', 'Lagos',
  'Nasarawa', 'Niger', 'Ogun', 'Ondo', 'Osun', 'Oyo', 'Plateau', 'Rivers', 'Sokoto',
  'Taraba', 'Yobe', 'Zamfara',
];

/** POST, returning the record or throwing the server's own reason. */
async function create(path: string, body: Record<string, unknown>): Promise<any> {
  const res = await apiFetch(`${API_URL}/api/crm/${path}`, { method: 'POST', body: JSON.stringify(body) });
  if (!res.ok) throw new Error(await reasonFrom(res, `The server refused it (HTTP ${res.status}).`));
  return res.json();
}

/**
 * The citizen a new record is for: created, or found when the number is already
 * on file. A number belongs to one citizen, so the API refuses a second contact
 * for it, which used to end the form there, and every retry after it.
 */
async function contactFor(fullName: string, phoneNumber: string, tag: string): Promise<{ contact: any; onFile: boolean }> {
  const res = await apiFetch(`${API_URL}/api/crm/contacts`, { method: 'POST', body: JSON.stringify({ fullName, phoneNumber, tags: [tag] }) });
  if (res.ok) return { contact: await res.json(), onFile: false };
  const reason = await reasonFrom(res, 'The contact could not be created.');
  if (res.status === 409) {
    // Stored as +234…, typed as 080…: the last ten digits are the same in both.
    const last10 = (n: string) => n.replace(/\D/g, '').slice(-10);
    const found = await apiFetch(`${API_URL}/api/crm/contacts/search?q=${encodeURIComponent(last10(phoneNumber))}`);
    const body = found.ok ? await found.json() : [];
    const contact = (Array.isArray(body) ? body : body?.data ?? []).find((c: any) => last10(c.phoneNumber ?? '') === last10(phoneNumber));
    if (contact) return { contact, onFile: true };
  }
  throw new Error(reason);
}

/**
 * Print a card without letting it run anything.
 *
 * The frame must share this page's origin for this page to be able to print it,
 * so scripts are what it is refused: there is no `allow-scripts`, and a script or
 * an `onerror` in a citizen's own words does nothing.
 */
function printCard(html: string) {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin allow-modals');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:800px;height:1000px;border:0';
  frame.onload = () => {
    frame.contentWindow?.addEventListener('afterprint', () => frame.remove());
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
  };
  frame.srcdoc = html;
  document.body.appendChild(frame);
}

function AddContactModal({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [fullName, setFullName] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [email, setEmail] = useState('');
  const [address, setAddress] = useState('');
  const [city, setCity] = useState('');
  const [state, setState] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      await api.crm.addContact({
        fullName,
        phoneNumber,
        email,
        tags: ['customer'],
        ...(address ? { address } : {}),
        ...(city ? { city } : {}),
        ...(state ? { state } : {}),
      });
      onAdded();
    } catch (err: any) {
      setError(err.message || 'Failed to add contact');
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalWrapper title="Add New Contact" onClose={onClose}>
      {error && <div className="p-3 rounded-lg bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-400 text-sm">{error}</div>}
      <form onSubmit={handleSubmit} className="space-y-4">
        <Field label="Full Name"><input required type="text" value={fullName} onChange={e => setFullName(e.target.value)} className={inputCls} placeholder="e.g. Emeka Okafor" /></Field>
        <Field label="Phone Number"><input required type="tel" value={phoneNumber} onChange={e => setPhoneNumber(e.target.value)} className={inputCls} placeholder="+2348031234567" /></Field>
        <Field label="Email (optional)"><input type="email" value={email} onChange={e => setEmail(e.target.value)} className={inputCls} placeholder="emeka@example.com" /></Field>
        <Field label="Street Address (optional)"><input type="text" value={address} onChange={e => setAddress(e.target.value)} className={inputCls} placeholder="e.g. 14 Adeola Odeku Street" /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="City (optional)"><input type="text" value={city} onChange={e => setCity(e.target.value)} className={inputCls} placeholder="e.g. Victoria Island" /></Field>
          <Field label="State (optional)">
            <select value={state} onChange={e => setState(e.target.value)} className={inputCls}>
              <option value="">Select state…</option>
              {NIGERIAN_STATES.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </Field>
        </div>
        <button disabled={loading} type="submit" className="w-full py-2.5 rounded-xl bg-brand-600 hover:bg-brand-700 text-white font-semibold disabled:opacity-50 transition-all">
          {loading ? 'Saving...' : 'Save Contact'}
        </button>
      </form>
    </ModalWrapper>
  );
}

function AddLeadModal({ onClose, onAdded }: { onClose: () => void; onAdded: (filedUnder?: any) => void }) {
  const [fullName, setFullName] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [notes, setNotes] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const { contact, onFile } = await contactFor(fullName, phoneNumber, 'lead');
      await create('leads', { contactId: contact.id, notes });
      onAdded(onFile ? contact : undefined);
    } catch (err: any) {
      setError(err.message || 'Failed to add lead');
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalWrapper title="Add New Lead" onClose={onClose}>
      {error && <div className="p-3 rounded-lg bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-400 text-sm">{error}</div>}
      <form onSubmit={handleSubmit} className="space-y-4">
        <Field label="Full Name"><input required type="text" value={fullName} onChange={e => setFullName(e.target.value)} className={inputCls} placeholder="e.g. Amaka Osei" /></Field>
        <Field label="Phone Number"><input required type="tel" value={phoneNumber} onChange={e => setPhoneNumber(e.target.value)} className={inputCls} placeholder="+2348031234567" /></Field>
        <Field label="Notes / Context"><textarea rows={2} value={notes} onChange={e => setNotes(e.target.value)} className={inputCls} placeholder="How did they find you? What service are they inquiring about?" /></Field>
        <button disabled={loading} type="submit" className="w-full py-2.5 rounded-xl bg-brand-600 hover:bg-brand-700 text-white font-semibold disabled:opacity-50 transition-all">
          {loading ? 'Saving...' : 'Save Lead'}
        </button>
      </form>
    </ModalWrapper>
  );
}

function AddDealModal({ onClose, onAdded }: { onClose: () => void; onAdded: (filedUnder?: any) => void }) {
  const [title, setTitle] = useState('');
  const [amount, setAmount] = useState('');
  const [contactFullName, setContactFullName] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [stage, setStage] = useState<string>(DealStage.DISCOVERY);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const { contact, onFile } = await contactFor(contactFullName, contactPhone, 'deal');
      await create('deals', { title, amount: parseFloat(amount) || 0, stage, contactId: contact.id });
      onAdded(onFile ? contact : undefined);
    } catch (err: any) {
      setError(err.message || 'Failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalWrapper title="Add New Deal" onClose={onClose}>
      {error && <div className="p-3 rounded-lg bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-400 text-sm">{error}</div>}
      <form onSubmit={handleSubmit} className="space-y-4">
        <Field label="Deal Title"><input required type="text" value={title} onChange={e => setTitle(e.target.value)} className={inputCls} placeholder="e.g. Premium Service Contract" /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Contact Name"><input required type="text" value={contactFullName} onChange={e => setContactFullName(e.target.value)} className={inputCls} placeholder="Full name" /></Field>
          <Field label="Contact Phone"><input required type="tel" value={contactPhone} onChange={e => setContactPhone(e.target.value)} className={inputCls} placeholder="+234..." /></Field>
        </div>
        <Field label="Deal Amount (₦)"><input type="number" value={amount} onChange={e => setAmount(e.target.value)} className={inputCls} placeholder="e.g. 150000" /></Field>
        <Field label="Stage">
          <select value={stage} onChange={e => setStage(e.target.value)} className={selectCls}>
            {DEAL_STAGES.map(s => <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>)}
          </select>
        </Field>
        <button disabled={loading} type="submit" className="w-full py-2.5 rounded-xl bg-brand-600 hover:bg-brand-700 text-white font-semibold disabled:opacity-50 transition-all">
          {loading ? 'Saving...' : 'Create Deal'}
        </button>
      </form>
    </ModalWrapper>
  );
}

function AddTicketModal({ contact: onProfile, onClose, onAdded }: { /** Opened from this citizen's profile. */ contact?: any; onClose: () => void; onAdded: (filedUnder?: any) => void }) {
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState('MEDIUM');
  const [contactFullName, setContactFullName] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const { contact, onFile } = onProfile ? { contact: onProfile, onFile: false } : await contactFor(contactFullName, contactPhone, 'support');
      await create('tickets', { contactId: contact.id, subject, description, priority });
      onAdded(onFile ? contact : undefined);
    } catch (err: any) {
      setError(err.message || 'Failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalWrapper title="New Support Ticket" onClose={onClose}>
      {error && <div className="p-3 rounded-lg bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-400 text-sm">{error}</div>}
      <form onSubmit={handleSubmit} className="space-y-4">
        {onProfile ? (
          <p className="text-sm text-slate-700 dark:text-slate-300">
            For <strong>{onProfile.fullName}</strong>{onProfile.phoneNumber ? `, ${onProfile.phoneNumber}` : ''}
          </p>
        ) : (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Customer Name"><input required type="text" value={contactFullName} onChange={e => setContactFullName(e.target.value)} className={inputCls} placeholder="Full name" /></Field>
          <Field label="Phone"><input required type="tel" value={contactPhone} onChange={e => setContactPhone(e.target.value)} className={inputCls} placeholder="+234..." /></Field>
        </div>
        )}
        <Field label="Subject"><input required type="text" value={subject} onChange={e => setSubject(e.target.value)} className={inputCls} placeholder="Brief issue summary" /></Field>
        <Field label="Description">
          <textarea rows={3} value={description} onChange={e => setDescription(e.target.value)} className={inputCls} placeholder="Describe the issue in detail..." />
        </Field>
        <Field label="Priority">
          <select value={priority} onChange={e => setPriority(e.target.value)} className={selectCls}>
            {['LOW', 'MEDIUM', 'HIGH', 'URGENT'].map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </Field>
        <button disabled={loading} type="submit" className="w-full py-2.5 rounded-xl bg-brand-600 hover:bg-brand-700 text-white font-semibold disabled:opacity-50 transition-all">
          {loading ? 'Saving...' : 'Create Ticket'}
        </button>
      </form>
    </ModalWrapper>
  );
}

/**
 * The language the AI replies to this customer in.
 *
 * Normally set by the assistant itself, from the customer's own messages. This
 * control exists for the case the assistant cannot cover: a customer who tells
 * an officer on the phone "always write to me in Hausa" — until now there was
 * nowhere to put that, and the request died with the call.
 *
 * "Not yet known" is a real, selectable state, not a placeholder: clearing the
 * field hands the choice back to detection, which is different from asserting
 * that a customer speaks English.
 */
function PreferredLanguageControl({ contact }: { contact: any }) {
  const OPTIONS: Array<{ value: string; label: string }> = [
    { value: '', label: 'Not yet known' },
    { value: 'en', label: 'English' },
    { value: 'pcm', label: 'Nigerian Pidgin' },
    { value: 'ha', label: 'Hausa' },
    { value: 'ig', label: 'Igbo' },
    { value: 'yo', label: 'Yoruba' },
  ];
  const [value, setValue] = useState<string>(contact.preferredLanguage ?? '');
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

  const save = async (next: string) => {
    const previous = value;
    setValue(next);
    setStatus('saving');
    try {
      const res = await apiFetch(`${API_URL}/api/crm/contacts/${contact.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${localStorage.getItem('ace_token')}`,
        },
        body: JSON.stringify({ preferredLanguage: next }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setStatus('saved');
    } catch {
      // Put the control back to what is actually stored. A selector left
      // showing a value the server rejected is a lie about the customer's
      // record, and this one decides what language they get written to in.
      setValue(previous);
      setStatus('error');
    }
  };

  return (
    <div className="pt-3 mt-1 border-t border-slate-200/60 dark:border-slate-700/60">
      <div className="flex items-center justify-between gap-3">
        <label className="text-xs font-bold text-slate-600 dark:text-slate-400 uppercase tracking-wider whitespace-nowrap">
          AI replies in
        </label>
        <select
          value={value}
          onChange={(e) => save(e.target.value)}
          disabled={status === 'saving'}
          className="flex-1 max-w-[190px] px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white disabled:opacity-50"
        >
          {OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      </div>
      <p className="text-[11px] mt-1.5 text-slate-500 dark:text-slate-400">
        {status === 'saving' && 'Saving…'}
        {status === 'saved' && 'Saved — the assistant will use this language.'}
        {status === 'error' && <span className="text-red-500">Could not save. The stored language is unchanged.</span>}
        {status === 'idle' && 'Usually set automatically from the customer’s own messages.'}
      </p>
    </div>
  );
}

/**
 * One citizen, and what has happened to them.
 *
 * `GET /api/crm/contacts/:id/timeline` is assembled by `CrmTimelineService` out
 * of this citizen's conversations, bookings, tickets, leads and deals — the
 * answer to "what has this agency already done for them", which is the first
 * thing an officer picking up a call needs. It had no screen at all, so the
 * endpoint existed and the officer did not have the answer.
 */
/**
 * A citizen's data rights (PRD §18): export everything held, or erase the
 * personal content. Both are OWNER/ADMIN at the API; this bar surfaces the
 * refusal for anyone else rather than hiding it.
 */
function DataRightsBar({ contact, onDone }: { contact: any; onDone: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const exportData = async () => {
    setBusy(true);
    try {
      const res = await apiFetch(`${API_URL}/api/crm/contacts/${contact.id}/export`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.message || `Export failed (${res.status})`);
      const blob = new Blob([JSON.stringify(body, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `citizen-data-${contact.id}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      toast.success('Exported. The export is recorded in the activity log.');
    } catch (e: any) {
      toast.error(e?.message || 'Export failed');
    } finally {
      setBusy(false);
    }
  };

  const erase = async () => {
    const reason = window.prompt(
      `Erase ${contact.fullName}'s personal data? Their name, number, messages, transcripts and case details are removed for good; ` +
        'the fact that conversations and cases existed is kept.\n\nRecord the reason (e.g. "Citizen request by phone, 11 Nov"):',
    );
    if (!reason) return;
    const confirm = window.prompt('Type ERASE to confirm. This cannot be undone.');
    if (confirm !== 'ERASE') { toast.error('Not erased.'); return; }
    setBusy(true);
    try {
      const res = await apiFetch(`${API_URL}/api/crm/contacts/${contact.id}/erase`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm, reason }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.message || `Erase failed (${res.status})`);
      toast.success(`Erased: ${body.messages} message(s), ${body.calls} call(s), ${body.cases} case(s).`);
      onDone();
    } catch (e: any) {
      toast.error(e?.message || 'Erase failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="px-6 py-2 border-b border-slate-200 dark:border-slate-800 flex flex-wrap gap-2 justify-end">
      <button onClick={exportData} disabled={busy} className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 disabled:opacity-50">
        Export data
      </button>
      <button onClick={erase} disabled={busy} className="px-3 py-1.5 rounded-lg border border-red-200 dark:border-red-500/30 text-xs font-bold text-red-700 dark:text-red-400 disabled:opacity-50">
        Erase personal data
      </button>
    </div>
  );
}

function ContactDetailModal({ contact, onClose, onErased, onOpenTicket }: { contact: any; onClose: () => void; onErased: () => void; onOpenTicket: () => void }) {
  const [activeTab, setActiveTab] = useState<'overview' | 'history' | 'activity' | 'onboarding'>('overview');

  const [timeline, setTimeline] = useState<any[] | null>(null);
  const [healthScore, setHealthScore] = useState<number | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);

  // Loaded when the tab is opened, not on mount: the drawer opens on every row
  // click and most of those are looking at the overview.
  //
  // `loadingHistory` is not a dependency: setting it re-ran this effect, whose
  // cleanup then discarded the answer to the request it had just made.
  useEffect(() => {
    if (activeTab !== 'history' || timeline !== null) return;
    let cancelled = false;
    (async () => {
      setLoadingHistory(true);
      setHistoryError(null);
      try {
        const token = localStorage.getItem('ace_token');
        const res = await apiFetch(`${API_URL}/api/crm/contacts/${contact.id}/timeline`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(
            (Array.isArray(body?.message) ? body.message.join(' ') : body?.message) ||
            'Could not load this citizen\u2019s history.'
          );
        }
        if (cancelled) return;
        setTimeline(Array.isArray(body?.timeline) ? body.timeline : []);
        setHealthScore(typeof body?.healthScore === 'number' ? body.healthScore : null);
      } catch (err: any) {
        if (!cancelled) setHistoryError(err?.message || 'Could not load this citizen\u2019s history.');
      } finally {
        if (!cancelled) setLoadingHistory(false);
      }
    })();
    return () => { cancelled = true; };
  }, [activeTab, contact.id, timeline]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-end bg-slate-900/60 backdrop-blur-sm transition-opacity">
      <div className="w-full max-w-lg h-full bg-white dark:bg-[#0f172a] border-l border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col overflow-hidden animate-slide-left">
        {/* Top Header Bar */}
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50/80 dark:bg-slate-900/50">
          <div className="flex items-center gap-2">
            <Users className="w-4 h-4 text-indigo-700 dark:text-indigo-400" />
            <h2 className="text-sm font-extrabold text-slate-900 dark:text-white uppercase tracking-wider">Customer Profile 360°</h2>
          </div>
          <button aria-label="Close" 
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <DataRightsBar contact={contact} onDone={onErased} />

        {/* Hero Card Banner */}
        <div className="p-6 bg-gradient-to-br from-indigo-500/10 via-purple-500/10 to-transparent border-b border-slate-200 dark:border-slate-800 space-y-4">
          <div className="flex items-start justify-between">
            <div className="flex items-center gap-4">
              <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-indigo-500 to-purple-600 text-white font-extrabold text-2xl flex items-center justify-center shadow-lg shadow-indigo-500/25 flex-shrink-0">
                {(contact.fullName || 'U')[0].toUpperCase()}
              </div>
              <div>
                <h3 className="text-xl font-extrabold text-slate-900 dark:text-white tracking-tight">{contact.fullName}</h3>
                <p className="text-xs font-mono font-bold text-indigo-700 dark:text-indigo-400 flex items-center gap-1.5 mt-0.5">
                  <Phone className="w-3.5 h-3.5" /> {contact.phoneNumber || 'No phone number'}
                </p>
                <p className="text-xs text-slate-600 dark:text-slate-400 flex items-center gap-1.5 mt-0.5 font-medium">
                  <Mail className="w-3.5 h-3.5" /> {contact.email || 'No email registered'}
                </p>
                {(contact.address || contact.city || contact.state) && (
                  <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5 font-medium">
                    📍 {[contact.address, contact.city, contact.state].filter(Boolean).join(', ')}
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Quick Action Bar */}
          <div className="grid grid-cols-3 gap-2 pt-2">
            <a
              href={`tel:${contact.phoneNumber}`}
              className="flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl bg-brand-600 hover:bg-brand-700 text-white text-xs font-bold shadow-sm transition-all"
            >
              <Phone className="w-3.5 h-3.5" /> Call
            </a>
            <a
              href={`https://wa.me/${(contact.phoneNumber || '').replace(/[^0-9]/g, '')}`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold shadow-sm transition-all"
            >
              <Mail className="w-3.5 h-3.5" /> WhatsApp
            </a>
            <button
              onClick={onOpenTicket}
              className="whitespace-nowrap flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-bold border border-slate-200 dark:border-slate-700 transition-all"
            >
              <TicketCheck className="w-3.5 h-3.5" /> Ticket
            </button>
          </div>

          <PreferredLanguageControl contact={contact} />
        </div>

        {/* Tab Navigation */}
        <div className="flex border-b border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/30 px-6">
          <button
            onClick={() => setActiveTab('overview')}
            className={`py-3 px-4 text-xs font-bold border-b-2 transition-all ${
              activeTab === 'overview'
                ? 'border-indigo-600 text-indigo-700 dark:text-indigo-400'
                : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            Overview
          </button>
          <button
            onClick={() => setActiveTab('history')}
            className={`py-3 px-4 text-xs font-bold border-b-2 transition-all ${
              activeTab === 'history'
                ? 'border-indigo-600 text-indigo-700 dark:text-indigo-400'
                : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            History
          </button>
          <button
            onClick={() => setActiveTab('activity')}
            className={`py-3 px-4 text-xs font-bold border-b-2 transition-all ${
              activeTab === 'activity'
                ? 'border-indigo-600 text-indigo-700 dark:text-indigo-400'
                : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            Tags & Segments
          </button>
          <button
            onClick={() => setActiveTab('onboarding')}
            className={`py-3 px-4 text-xs font-bold border-b-2 transition-all ${
              activeTab === 'onboarding'
                ? 'border-indigo-600 text-indigo-700 dark:text-indigo-400'
                : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            Onboarding
          </button>
        </div>

        {/* Tab Content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-4">
          {activeTab === 'overview' && (
            <div className="space-y-4">
              <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 space-y-3">
                <h4 className="text-xs font-extrabold text-slate-900 dark:text-white uppercase tracking-wider">Account Metadata</h4>
                <div className="flex justify-between items-center text-xs">
                  <span className="text-slate-500 dark:text-slate-400 font-medium">System Contact ID</span>
                  <span className="font-mono text-slate-900 dark:text-slate-200 font-bold">{contact.id?.slice(0, 16)}...</span>
                </div>
                <div className="flex justify-between items-center text-xs">
                  <span className="text-slate-500 dark:text-slate-400 font-medium">First Interaction</span>
                  <span className="text-slate-900 dark:text-slate-200 font-bold">{contact.createdAt ? lagosDateTime(contact.createdAt) : '—'}</span>
                </div>
                <div className="flex justify-between items-center text-xs">
                  <span className="text-slate-500 dark:text-slate-400 font-medium">Primary Channel</span>
                  <span className="px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 font-bold text-[10px] border border-emerald-200 dark:border-emerald-500/20">WhatsApp / Voice</span>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'onboarding' && (
            <SelfieRequestPanel contactId={contact.id} contactName={contact.fullName} />
          )}

          {activeTab === 'history' && (
            <div className="space-y-3">
              {healthScore !== null && (
                <div className="flex items-center justify-between p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800">
                  <span className="text-xs font-bold text-slate-600 dark:text-slate-400 uppercase tracking-wider">Engagement score</span>
                  <span className="text-sm font-extrabold text-indigo-700 dark:text-indigo-300">{healthScore}</span>
                </div>
              )}

              {loadingHistory && (
                <div className="space-y-2">
                  {[1, 2, 3].map(i => <div key={i} className="h-14 rounded-xl bg-slate-100 dark:bg-slate-800/60 animate-pulse" />)}
                </div>
              )}

              {historyError && (
                <div className="p-3 rounded-xl bg-red-500/[0.06] border border-red-200 dark:border-red-500/20 text-xs text-red-700 dark:text-red-300">
                  {historyError}
                </div>
              )}

              {!loadingHistory && !historyError && timeline?.length === 0 && (
                <p className="text-xs text-slate-500 dark:text-slate-400 py-6 text-center">
                  Nothing recorded for this citizen yet — no conversations, bookings or tickets.
                </p>
              )}

              {!loadingHistory && !historyError && (timeline?.length ?? 0) > 0 && (
                <ol className="space-y-2">
                  {timeline!.map((e: any) => (
                    <li
                      key={e.id}
                      className="p-3 rounded-xl bg-white dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <span className="text-xs font-extrabold text-slate-800 dark:text-slate-100">{e.title}</span>
                        <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400 shrink-0">
                          {e.timestamp ? lagosDateTime(e.timestamp) : ''}
                        </span>
                      </div>
                      {e.description && (
                        <p className="text-xs text-slate-600 dark:text-slate-400">{e.description}</p>
                      )}
                      {e.type && (
                        <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 uppercase tracking-wide">
                          {String(e.type).replace(/_/g, ' ')}
                        </span>
                      )}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}

          {activeTab === 'activity' && (
            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 space-y-3">
              <h4 className="text-xs font-extrabold text-slate-900 dark:text-white uppercase tracking-wider">Assigned Customer Tags</h4>
              <div className="flex gap-2 flex-wrap">
                {/* No invented defaults. This read `contact.tags || ['customer',
                    'active-lead']`, so a citizen with no tags was shown two
                    they had never been given — a fabricated fact about a
                    person, in the record an officer trusts. */}
                {(contact.tags ?? []).length > 0 ? (
                  (contact.tags as string[]).map((t: string) => (
                    <span key={t} className="px-3 py-1 rounded-full text-xs font-extrabold bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-500/30">
                      #{t}
                    </span>
                  ))
                ) : (
                  <span className="text-xs text-slate-500 dark:text-slate-400">No tags assigned.</span>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────── Registration Desk Table ────────────────────────────
function EnrolleesDeskTable({
  searchQuery,
  onSelectContact,
  onApprove,
  onViewCard,
  refreshKey,
  onCount,
}: {
  searchQuery: string;
  onSelectContact: (c: any) => void;
  onApprove: (id: string) => void;
  onViewCard: (id: string) => void;
  refreshKey: number;
  onCount: (count: { found: number; all: boolean }) => void;
}) {
  const [data, setData] = useState<any[]>([]);
  // How far through the citizen list this has read. Registrations are picked out
  // of it here, because the API has no list of registrations alone.
  const [read, setRead] = useState({ page: 0, citizens: 0, total: 0 });
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const readPage = useCallback(async (page: number) => {
    const res = await apiFetch(`${API_URL}/api/crm/contacts?limit=200&page=${page}`);
    if (!res.ok) throw new Error(await reasonFrom(res, `The server answered ${res.status}.`));
    const json = await res.json();
    const citizens: any[] = Array.isArray(json) ? json : json.data || [];
    const registered = citizens.filter((c: any) => {
      const tags = c.tags || [];
      const meta = c.metadata || {};
      return (
        tags.includes('enrollment-pending') ||
        tags.includes('enrolled-active') ||
        Boolean(meta.planType || meta.lga || meta.policyId)
      );
    });
    return { registered, seen: citizens.length, total: json.total ?? citizens.length };
  }, []);

  const loadEnrollees = useCallback(async () => {
    setLoading(true);
    try {
      const { registered, seen, total } = await readPage(1);
      setData(registered);
      setRead({ page: 1, citizens: seen, total });
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'Could not load registrations');
    } finally {
      setLoading(false);
    }
  }, [readPage]);

  const readOn = async () => {
    setLoadingMore(true);
    try {
      const { registered, seen, total } = await readPage(read.page + 1);
      setData(prev => [...prev, ...registered.filter(c => !prev.some(p => p.id === c.id))]);
      setRead(prev => ({ page: prev.page + 1, citizens: seen ? prev.citizens + seen : total, total }));
    } catch (e: any) {
      setError(e?.message || 'Could not load registrations');
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    loadEnrollees();
  }, [loadEnrollees, refreshKey]);

  const more = read.citizens < read.total;
  useEffect(() => { onCount({ found: data.length, all: !more }); }, [data.length, more, onCount]);

  const filteredEnrollees = data.filter((c) => {
    const q = (searchQuery || '').toLowerCase();
    const meta = c.metadata || {};
    return (
      (c.fullName || '').toLowerCase().includes(q) ||
      (c.phoneNumber || '').includes(q) ||
      (meta.planType || '').toLowerCase().includes(q) ||
      (meta.lga || c.city || '').toLowerCase().includes(q) ||
      (meta.preferredHospital || '').toLowerCase().includes(q) ||
      (meta.nin || '').includes(q)
    );
  });

  return (
    <div className="p-4">
      {loading ? (
        <TableSkeleton rows={6} columns={6} />
      ) : error ? (
        <SharedEmptyState
          icon={ShieldCheck}
          title="Could not load registrations"
          description={error}
          actions={[{ label: 'Try again', primary: true, onClick: loadEnrollees }]}
        />
      ) : filteredEnrollees.length === 0 ? (
        <SharedEmptyState
          icon={ShieldCheck}
          title={searchQuery && data.length > 0 ? `No registrations match "${searchQuery}"` : more ? 'No registrations among the newest citizens' : 'No registrations yet'}
          description="When citizens call or message to register, their profile, photo status and service details appear here for staff verification."
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm text-left">
            <thead className="bg-slate-100 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 font-bold">
              <tr>
                <th className="px-5 py-3.5">Citizen</th>
                <th className="px-5 py-3.5">Plan &amp; LGA</th>
                <th className="px-5 py-3.5">Primary Facility</th>
                <th className="px-5 py-3.5">NIN / Ref</th>
                <th className="px-5 py-3.5">Status</th>
                <th className="px-5 py-3.5 text-right">Verification Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/40">
              {filteredEnrollees.map((c) => {
                const meta = c.metadata || {};
                const isApproved =
                  (c.tags || []).includes('enrolled-active') || meta.enrollmentStatus === 'ENROLLED_ACTIVE';
                const hasSelfie = meta.enrollmentStatus === 'PENDING_REVIEW' || isApproved;

                return (
                  <tr
                    key={c.id}
                    className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors group cursor-pointer"
                    onClick={() => onSelectContact(c)}
                  >
                    <td className="px-5 py-4">
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-xl bg-brand-500/15 text-brand-700 dark:text-brand-300 font-black text-sm flex items-center justify-center flex-shrink-0 border border-brand-500/30">
                          {(c.fullName || 'U')[0].toUpperCase()}
                        </div>
                        <div>
                          <div className="font-bold text-slate-900 dark:text-slate-100 group-hover:text-brand-700 dark:text-brand-300 transition-colors">
                            {c.fullName}
                          </div>
                          <div className="text-xs font-mono text-slate-500 dark:text-slate-400">
                            {c.phoneNumber}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="px-5 py-4">
                      <div className="font-semibold text-slate-800 dark:text-slate-200">
                        {meta.planType || '—'}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        {meta.lga || c.city || '—'}
                      </div>
                    </td>
                    <td className="px-5 py-4 text-xs font-medium text-slate-700 dark:text-slate-300 max-w-[200px] truncate">
                      {meta.preferredHospital || '—'}
                    </td>
                    <td className="px-5 py-4 text-xs font-mono">
                      {meta.nin ? (
                        <span className="text-slate-800 dark:text-slate-200 font-semibold">{meta.nin}</span>
                      ) : (
                        <span className="text-slate-500 dark:text-slate-400">Ref: {c.id.slice(0, 8).toUpperCase()}</span>
                      )}
                    </td>
                    <td className="px-5 py-4">
                      {isApproved ? (
                        <span className="px-2.5 py-1 rounded-full bg-emerald-100 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 font-bold text-xs border border-emerald-300 dark:border-emerald-500/30 flex items-center gap-1 w-fit">
                          <CheckCircle2 className="w-3.5 h-3.5" /> Enrolled Active
                        </span>
                      ) : (
                        <span className="px-2.5 py-1 rounded-full bg-amber-100 dark:bg-amber-500/15 text-amber-700 dark:text-amber-400 font-bold text-xs border border-amber-300 dark:border-amber-500/30 flex items-center gap-1 w-fit">
                          <Clock className="w-3.5 h-3.5" /> Pending Verification
                        </span>
                      )}
                    </td>
                    <td className="px-5 py-4">
                      <div className="flex flex-col items-end gap-1.5">
                      {!isApproved ? (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onApprove(c.id);
                          }}
                          className="whitespace-nowrap px-3 py-1.5 rounded-xl bg-brand-600 hover:bg-brand-700 text-white text-xs font-bold shadow-sm transition-all"
                        >
                          Approve &amp; Issue ID
                        </button>
                      ) : (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onViewCard(c.id);
                          }}
                          className="whitespace-nowrap px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700 text-xs font-bold transition-all inline-flex items-center gap-1"
                        >
                          <ShieldCheck className="w-3.5 h-3.5 text-brand-700 dark:text-brand-300" /> View Digital ID
                        </button>
                      )}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectContact(c);
                        }}
                        className="px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white text-xs font-bold transition-all"
                      >
                        Details
                      </button>
                    </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!loading && !error && more && (
        <div className="flex flex-wrap items-center justify-between gap-3 pt-4 mt-4 border-t border-slate-200 dark:border-slate-800">
          <span className="text-sm text-slate-500 dark:text-slate-400">
            Registrations found among the newest {read.citizens} of {read.total} citizens.
          </span>
          <button onClick={readOn} disabled={loadingMore} className="px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-800 dark:text-slate-200 text-sm font-semibold">
            {loadingMore ? 'Looking…' : 'Look further back'}
          </button>
        </div>
      )}
    </div>
  );
}
