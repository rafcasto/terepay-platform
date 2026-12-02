'use client';

import { useEffect, useState } from 'react';

type LendingSettingsView = {
  maxActiveApplicationsPerLender: number;
  min: number;
  max: number;
  updatedAt: number | null;
  updatedBy: string | null;
};

const fmtTime = (ms: number) =>
  new Date(ms).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland' });

function Spinner({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg className={`${className} animate-spin`} fill="none" viewBox="0 0 24 24" aria-hidden="true">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
    </svg>
  );
}

export default function LendingSettingsPage() {
  const [settings, setSettings] = useState<LendingSettingsView | null>(null);
  const [draft, setDraft] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  useEffect(() => {
    fetch('/api/admin/lending')
      .then(async (r) => {
        const json = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(json.error?.message ?? 'Failed to load the lending settings');
        return json;
      })
      .then((json) => {
        setSettings(json.data);
        setDraft(String(json.data.maxActiveApplicationsPerLender));
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load the lending settings'))
      .finally(() => setLoading(false));
  }, []);

  const parsed = Number(draft);
  const valid =
    settings !== null &&
    draft.trim() !== '' &&
    Number.isInteger(parsed) &&
    parsed >= settings.min &&
    parsed <= settings.max;
  const dirty = settings !== null && parsed !== settings.maxActiveApplicationsPerLender;

  const handleSave = async () => {
    if (!valid) return;
    setSaving(true);
    setError(null);
    setSuccess(false);
    try {
      const res = await fetch('/api/admin/lending', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxActiveApplicationsPerLender: parsed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error?.message ?? 'Failed to save the lending settings');
      setSettings(data.data);
      setDraft(String(data.data.maxActiveApplicationsPerLender));
      setSuccess(true);
      setTimeout(() => setSuccess(false), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="p-6 flex items-center justify-center min-h-64">
        <Spinner className="h-6 w-6 text-[var(--orange-500)]" />
      </div>
    );
  }

  if (!settings) {
    return (
      <div className="p-6 max-w-2xl mx-auto">
        <p className="rounded-lg border border-[var(--border-danger)] bg-[var(--surface-danger-soft)] px-3 py-2 text-sm text-[var(--text-danger)]">
          {error ?? 'Failed to load the lending settings'}
        </p>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-2xl mx-auto">
      <div className="mb-8">
        <h1 className="font-display text-2xl font-semibold text-[var(--ink-800)]">Lender Workload</h1>
        <p className="text-sm text-[var(--text-muted)] mt-1">
          How many applications one lender can have in assessment at the same time. Keeps the queue moving
          and each assessor&apos;s open caseload realistic.
        </p>
      </div>

      <div className="tp-card p-6 mb-4">
        <label className="block text-sm font-semibold text-[var(--ink-800)] mb-1" htmlFor="max-active">
          Maximum active applications per lender
        </label>
        <p className="text-xs text-[var(--text-muted)] mb-3">
          Counts applications in <span className="font-mono">under_assessment</span>,{' '}
          <span className="font-mono">waiting_for_docs</span> and <span className="font-mono">credit_check</span>.
          A lender at the cap cannot claim another application until one is approved or declined. Live loans
          and admin reassignments are not limited.
        </p>
        <div className="flex items-center gap-3">
          <input
            id="max-active"
            type="number"
            inputMode="numeric"
            min={settings.min}
            max={settings.max}
            step={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            disabled={saving}
            aria-invalid={!valid}
            className="w-32 rounded-[var(--radius-md)] border border-[var(--border-default)] bg-white px-3 py-2 font-tabular text-sm text-[var(--text-body)] disabled:opacity-60"
          />
          <span className="text-xs text-[var(--text-muted)]">
            {settings.min}–{settings.max}
          </span>
        </div>
        {!valid && draft.trim() !== '' && (
          <p className="mt-2 text-xs text-[var(--text-danger)]">
            Enter a whole number between {settings.min} and {settings.max}.
          </p>
        )}

        <dl className="mt-5 grid gap-2 rounded-lg bg-[var(--surface-sunken)] px-3 py-3 text-xs text-[var(--text-muted)]">
          <div className="flex flex-wrap justify-between gap-2">
            <dt>Currently saved</dt>
            <dd className="font-tabular text-[var(--text-body)]">{settings.maxActiveApplicationsPerLender}</dd>
          </div>
          {settings.updatedAt !== null && (
            <div className="flex flex-wrap justify-between gap-2">
              <dt>Last changed</dt>
              <dd className="text-[var(--text-body)]">{fmtTime(settings.updatedAt)}</dd>
            </div>
          )}
        </dl>
      </div>

      <p className="mb-4 text-xs text-[var(--text-muted)]">
        The change applies to the next claim. Lenders already above a lowered cap keep their current
        applications and simply cannot claim more until they are back under it.
      </p>

      {error && (
        <p
          role="alert"
          className="mb-4 rounded-lg border border-[var(--border-danger)] bg-[var(--surface-danger-soft)] px-3 py-2 text-sm text-[var(--text-danger)]"
        >
          {error}
        </p>
      )}
      {success && (
        <p
          role="status"
          className="mb-4 rounded-lg bg-[var(--surface-success-soft)] px-3 py-2 text-sm text-[var(--text-success)]"
        >
          Saved. The new cap applies to the next claim.
        </p>
      )}

      <button
        type="button"
        onClick={handleSave}
        disabled={saving || !dirty || !valid}
        className="inline-flex items-center gap-2 rounded-lg bg-[var(--ink-800)] px-5 py-2.5 text-sm font-medium text-white hover:bg-[var(--ink-900)] transition-colors disabled:opacity-60"
      >
        {saving && <Spinner />}
        {saving ? 'Saving...' : 'Save cap'}
      </button>
    </div>
  );
}
