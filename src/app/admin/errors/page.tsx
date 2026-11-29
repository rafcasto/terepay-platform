import ErrorLogPanel from './_components/ErrorLogPanel';

export const dynamic = 'force-dynamic';

export default function AdminErrorsPage() {
  return (
    <div className="p-6 max-w-7xl mx-auto">
      <div className="mb-8">
        <h1 className="font-display text-2xl font-semibold text-[#16263B]">Error log</h1>
        <p className="text-sm text-slate-500 mt-1">
          Failures that reached a customer — document uploads that errored on our side, and requests the
          browser could not complete (&ldquo;Network error&rdquo;). Each entry names the customer it hit so
          you can follow up directly. Technical context only: no file names or document contents are stored.
        </p>
      </div>
      <ErrorLogPanel />
    </div>
  );
}
