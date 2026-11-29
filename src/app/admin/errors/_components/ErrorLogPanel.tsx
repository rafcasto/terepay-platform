'use client';

import { useEffect, useState } from 'react';
import { fmtBytes, fmtDateTime } from '@/lib/loan/format';
import {
  SYSTEM_ERROR_AREA_LABELS,
  SYSTEM_ERROR_AREAS,
  type ImpactedCustomer,
  type SystemErrorArea,
  type SystemErrorSource,
  type SystemErrorView,
} from '@/lib/errors/system-error-types';

type Range = '24h' | '7d' | '30d';
type Tab = 'customers' | 'errors';

const RANGE_LABELS: Record<Range, string> = { '24h': 'Last 24 hours', '7d': 'Last 7 days', '30d': 'Last 30 days' };

function SourceBadge({ source }: { source: SystemErrorSource }) {
  return source === 'client' ? (
    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-800">
      Browser
    </span>
  ) : (
    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-700">
      Server
    </span>
  );
}

function AreaBadge({ area }: { area: SystemErrorArea }) {
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-700">
      {SYSTEM_ERROR_AREA_LABELS[area]}
    </span>
  );
}

function CustomerCell({ customer }: { customer: ImpactedCustomer | undefined }) {
  if (!customer) return <span className="text-slate-400">Not signed in</span>;
  if (!customer.known) {
    return (
      <div>
        <p className="text-slate-700">Account removed</p>
        <p className="font-tabular text-xs text-slate-400">{customer.userId}</p>
      </div>
    );
  }
  return (
    <div>
      <p className="font-medium text-[#16263B]">{customer.name ?? '—'}</p>
      <p className="text-xs text-slate-500">{customer.email ?? '—'}</p>
      {customer.customerId && <p className="font-tabular text-xs text-[#B45600]">{customer.customerId}</p>}
    </div>
  );
}

function contextSummary(e: SystemErrorView): string {
  const parts: string[] = [];
  const c = e.context;
  if (typeof c.docType === 'string' && c.docType) parts.push(c.docType.replace(/_/g, ' '));
  if (typeof c.fileSize === 'number') parts.push(fmtBytes(c.fileSize));
  if (typeof c.mimeType === 'string' && c.mimeType) parts.push(c.mimeType);
  if (c.online === false) parts.push('browser offline');
  return parts.join(' · ');
}

export default function ErrorLogPanel() {
  const [range, setRange] = useState<Range>('7d');
  const [area, setArea] = useState<SystemErrorArea | ''>('');
  const [source, setSource] = useState<SystemErrorSource | ''>('');
  const [tab, setTab] = useState<Tab>('customers');
  const [filter, setFilter] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);

  const [errors, setErrors] = useState<SystemErrorView[]>([]);
  const [customers, setCustomers] = useState<ImpactedCustomer[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    setLoadError(null);
    const params = new URLSearchParams({ range });
    if (area) params.set('area', area);
    if (source) params.set('source', source);
    fetch(`/api/admin/errors?${params.toString()}`)
      .then(async (r) => {
        const json = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(json.error?.message ?? `Server error ${r.status}`);
        return json;
      })
      .then((json) => {
        setErrors(json.data?.errors ?? []);
        setCustomers(json.data?.customers ?? []);
        setTruncated(Boolean(json.data?.truncated));
      })
      .catch((err) => setLoadError(err instanceof Error ? err.message : 'Failed to load errors'))
      .finally(() => setLoading(false));
  };

  // eslint-disable-next-line react-hooks/set-state-in-effect -- refetch whenever a filter changes
  useEffect(() => { load(); }, [range, area, source]); // eslint-disable-line react-hooks/exhaustive-deps

  const customerById = new Map(customers.map((c) => [c.userId, c]));
  const q = filter.trim().toLowerCase();

  const matchesCustomer = (c: ImpactedCustomer | undefined) =>
    !q ||
    (c
      ? [c.name ?? '', c.email ?? '', c.customerId ?? '', c.userId].join(' ').toLowerCase().includes(q)
      : false);

  const visibleCustomers = customers.filter((c) => matchesCustomer(c));
  const visibleErrors = errors.filter(
    (e) =>
      !q ||
      matchesCustomer(e.userId ? customerById.get(e.userId) : undefined) ||
      [e.code, e.message, e.applicationId ?? '', e.route ?? ''].join(' ').toLowerCase().includes(q),
  );

  const clientCount = errors.filter((e) => e.source === 'client').length;
  const serverCount = errors.length - clientCount;
  const identifiedCustomers = customers.filter((c) => !c.userId.startsWith('anon:')).length;

  return (
    <div className="space-y-6">
      {/* Filters */}
      <div className="tp-card p-4 flex flex-wrap items-end gap-3">
        <label className="text-xs font-medium text-slate-600">
          Period
          <select
            value={range}
            onChange={(e) => setRange(e.target.value as Range)}
            className="mt-1 block rounded-[10px] border border-slate-200 bg-white px-3 py-2 text-sm text-[#1C2A3A]"
          >
            {(Object.keys(RANGE_LABELS) as Range[]).map((r) => (
              <option key={r} value={r}>{RANGE_LABELS[r]}</option>
            ))}
          </select>
        </label>
        <label className="text-xs font-medium text-slate-600">
          Area
          <select
            value={area}
            onChange={(e) => setArea(e.target.value as SystemErrorArea | '')}
            className="mt-1 block rounded-[10px] border border-slate-200 bg-white px-3 py-2 text-sm text-[#1C2A3A]"
          >
            <option value="">All areas</option>
            {SYSTEM_ERROR_AREAS.map((a) => (
              <option key={a} value={a}>{SYSTEM_ERROR_AREA_LABELS[a]}</option>
            ))}
          </select>
        </label>
        <label className="text-xs font-medium text-slate-600">
          Source
          <select
            value={source}
            onChange={(e) => setSource(e.target.value as SystemErrorSource | '')}
            className="mt-1 block rounded-[10px] border border-slate-200 bg-white px-3 py-2 text-sm text-[#1C2A3A]"
          >
            <option value="">Browser and server</option>
            <option value="client">Browser (network / unreadable response)</option>
            <option value="server">Server (API failure)</option>
          </select>
        </label>
        <label className="text-xs font-medium text-slate-600 flex-1 min-w-[200px]">
          Search
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Name, email, TERE ID, application, error code"
            className="mt-1 block w-full rounded-[10px] border border-slate-200 bg-white px-3 py-2 text-sm text-[#1C2A3A]"
          />
        </label>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          className="rounded-[10px] bg-[#16263B] px-4 py-2 text-sm font-medium text-white hover:bg-[#0F1D2E] disabled:opacity-50 transition-colors"
        >
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {loadError && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">{loadError}</div>
      )}

      {/* Summary */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          { label: 'Errors', value: errors.length },
          { label: 'Customers impacted', value: identifiedCustomers },
          { label: 'Browser-side', value: clientCount, hint: 'Request never got a readable reply' },
          { label: 'Server-side', value: serverCount, hint: 'Our API failed' },
        ].map((stat) => (
          <div key={stat.label} className="tp-card p-5">
            <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">{stat.label}</p>
            <p className="font-tabular text-3xl font-semibold text-[#16263B] mt-1">{stat.value.toLocaleString()}</p>
            {stat.hint && <p className="text-xs text-slate-400 mt-1">{stat.hint}</p>}
          </div>
        ))}
      </div>

      {truncated && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
          Showing the 500 most recent errors in this period — narrow the period or area to see the rest.
        </div>
      )}

      {/* Tabs */}
      <div className="tp-card overflow-hidden">
        <div className="flex border-b border-slate-200">
          {(
            [
              { id: 'customers', label: `Impacted customers (${visibleCustomers.length})` },
              { id: 'errors', label: `All errors (${visibleErrors.length})` },
            ] as { id: Tab; label: string }[]
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`px-5 py-3 text-sm font-medium border-b-2 -mb-px transition-colors ${
                tab === t.id
                  ? 'border-[#F08000] text-[#B45600]'
                  : 'border-transparent text-slate-500 hover:text-[#16263B]'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {loading && errors.length === 0 ? (
          <p className="p-8 text-center text-sm text-slate-400">Loading…</p>
        ) : tab === 'customers' ? (
          visibleCustomers.length === 0 ? (
            <p className="p-8 text-center text-sm text-slate-400">No customers were impacted in this period.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-4 py-3 font-medium">Customer</th>
                    <th className="px-4 py-3 font-medium">Errors</th>
                    <th className="px-4 py-3 font-medium">Areas</th>
                    <th className="px-4 py-3 font-medium">Last error</th>
                    <th className="px-4 py-3 font-medium" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {visibleCustomers.map((c) => (
                    <tr key={c.userId} className="hover:bg-slate-50/60">
                      <td className="px-4 py-3"><CustomerCell customer={c} /></td>
                      <td className="px-4 py-3 font-tabular text-[#16263B]">{c.errorCount}</td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-1">
                          {c.areas.map((a) => <AreaBadge key={a} area={a} />)}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-slate-600 whitespace-nowrap">
                        {c.lastSeen ? fmtDateTime(new Date(c.lastSeen)) : '—'}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            setFilter(c.customerId ?? c.email ?? c.userId);
                            setTab('errors');
                          }}
                          className="text-xs font-medium text-[#B45600] hover:underline"
                        >
                          View errors
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : visibleErrors.length === 0 ? (
          <p className="p-8 text-center text-sm text-slate-400">No errors recorded in this period.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3 font-medium">When</th>
                  <th className="px-4 py-3 font-medium">Source</th>
                  <th className="px-4 py-3 font-medium">Area</th>
                  <th className="px-4 py-3 font-medium">Customer</th>
                  <th className="px-4 py-3 font-medium">What happened</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {visibleErrors.map((e) => {
                  const isOpen = expanded === e.id;
                  const customer = e.userId ? customerById.get(e.userId) : undefined;
                  const summary = contextSummary(e);
                  return (
                    <tr
                      key={e.id}
                      className="hover:bg-slate-50/60 cursor-pointer align-top"
                      onClick={() => setExpanded(isOpen ? null : e.id)}
                    >
                      <td className="px-4 py-3 text-slate-600 whitespace-nowrap">
                        {e.timestamp ? fmtDateTime(new Date(e.timestamp)) : '—'}
                      </td>
                      <td className="px-4 py-3"><SourceBadge source={e.source} /></td>
                      <td className="px-4 py-3"><AreaBadge area={e.area} /></td>
                      <td className="px-4 py-3"><CustomerCell customer={customer} /></td>
                      <td className="px-4 py-3 max-w-xl">
                        <p className="font-tabular text-xs text-[#16263B]">
                          {e.code}
                          {e.httpStatus !== null && <span className="text-slate-400"> · HTTP {e.httpStatus}</span>}
                        </p>
                        <p className={`text-slate-700 mt-0.5 ${isOpen ? '' : 'truncate'}`}>{e.message}</p>
                        {summary && <p className="text-xs text-slate-500 mt-0.5">{summary}</p>}
                        {isOpen && (
                          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs text-slate-600">
                            {e.route && (<><dt className="text-slate-400">Route</dt><dd className="font-tabular">{e.route}</dd></>)}
                            {e.applicationId && (<><dt className="text-slate-400">Application</dt><dd className="font-tabular">{e.applicationId}</dd></>)}
                            {e.userId && (<><dt className="text-slate-400">User ID</dt><dd className="font-tabular">{e.userId}</dd></>)}
                            {Object.entries(e.context).map(([k, v]) => (
                              <span key={k} className="contents">
                                <dt className="text-slate-400">{k}</dt>
                                <dd className="font-tabular break-all">{String(v)}</dd>
                              </span>
                            ))}
                            {e.userAgent && (<><dt className="text-slate-400">Browser</dt><dd className="break-all">{e.userAgent}</dd></>)}
                          </dl>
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
    </div>
  );
}
