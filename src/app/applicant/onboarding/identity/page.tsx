'use client';

import { useState, useEffect, useRef } from 'react';
import { describeClientError, reportClientError } from '@/lib/errors/report-client-error';
import { prepareFileForUpload, UploadTooLargeError } from '@/lib/uploads/prepare-upload';
import { useRouter } from 'next/navigation';
import { Icons } from '@/components/ui';
import { Spinner } from '../_components/Spinner';
import { SegmentedRadio } from '../_components/SegmentedRadio';
import { obPrimaryBtn, obLabel, obAlert } from '../_components/onboarding-styles';
import { useSiteContent } from '@/lib/content/SiteContentContext';
import type { ContentSectionValues } from '@/types/content';
import { PASSPORT_DOC_TYPES } from '@/lib/validation/schemas';

type ImmigrationStatus = 'student' | 'work_visa' | 'resident' | 'permanent_resident' | 'citizen';
type PrimaryDocType = 'nz_drivers_licence' | 'nz_passport';

interface UploadedDoc {
  docType: string;
  driveFileId: string;
  fileName: string;
  mimeType: string;
}

interface FileSlot {
  docType: string;
  required: boolean;
  file: File | null;
  uploaded: UploadedDoc | null;
  uploading: boolean;
  removing: boolean;
  error: string;
}

// Slot structure is fixed (it drives docType + validation); the label and
// description shown for each slot are editable copy resolved at render time.
const PERMANENT_SLOT_TYPES = ['nz_id_primary', 'proof_of_address'] as const;
const NON_PERMANENT_SLOT_TYPES = ['foreign_passport', 'nz_visa', 'proof_of_address'] as const;

function makeSlots(docTypes: readonly string[]): FileSlot[] {
  return docTypes.map((docType) => ({
    docType,
    required: true,
    file: null,
    uploaded: null,
    uploading: false,
    removing: false,
    error: '',
  }));
}

function describeSlot(
  docType: string,
  primaryDocType: PrimaryDocType,
  c: ContentSectionValues,
): { label: string; description: string } {
  switch (docType) {
    case 'nz_id_primary':
      return primaryDocType === 'nz_drivers_licence'
        ? { label: "NZ Driver's Licence", description: c.nzLicenceDesc }
        : { label: 'NZ Passport', description: c.nzPassportDesc };
    case 'foreign_passport':
      return { label: c.foreignPassportLabel, description: c.foreignPassportDesc };
    case 'nz_visa':
      return { label: c.nzVisaLabel, description: c.nzVisaDesc };
    case 'proof_of_address':
    default:
      return { label: c.proofOfAddressLabel, description: c.proofOfAddressDesc };
  }
}

export default function KycIdentityPage() {
  const router = useRouter();
  const c = useSiteContent('onboarding.identity');
  const [checking, setChecking] = useState(true);
  const [immigrationStatus, setImmigrationStatus] = useState<ImmigrationStatus | null>(null);
  const [slots, setSlots] = useState<FileSlot[]>([]);
  const [primaryDocType, setPrimaryDocType] = useState<PrimaryDocType>('nz_drivers_licence');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  // Expiry date of the passport being provided — required with any passport.
  const [passportExpiry, setPassportExpiry] = useState('');
  const [passportExpiryError, setPassportExpiryError] = useState('');

  /** The document type a slot was (or will be) uploaded as. */
  const effectiveType = (slot: FileSlot) =>
    slot.uploaded?.docType ?? (slot.docType === 'nz_id_primary' ? primaryDocType : slot.docType);
  const needsPassportExpiry = slots.some((s) => PASSPORT_DOC_TYPES.has(effectiveType(s)));

  // Skip this step if already submitted; fetch immigration status and restore any upload draft
  useEffect(() => {
    Promise.all([
      fetch('/api/users/profile').then((r) => r.json()),
      fetch('/api/kyc/draft').then((r) => r.json()).catch(() => ({ data: {} })),
    ])
      .then(([profileData, draftData]) => {
        if (profileData?.data?.profileComplete) {
          router.replace('/applicant/dashboard');
          return;
        }
        const status: ImmigrationStatus =
          profileData?.data?.immigrationStatus ?? profileData?.user?.immigrationStatus ?? 'resident';
        setImmigrationStatus(status);

        const isPermanent = status === 'permanent_resident' || status === 'citizen';
        const builtSlots = makeSlots(isPermanent ? PERMANENT_SLOT_TYPES : NON_PERMANENT_SLOT_TYPES);

        const uploads: Record<string, { driveFileId: string; fileName: string; mimeType: string }> =
          draftData?.data ?? {};

        // For permanent residents, infer the primary doc radio from draft
        if (isPermanent) {
          if (uploads['nz_passport']) setPrimaryDocType('nz_passport');
          else if (uploads['nz_drivers_licence']) setPrimaryDocType('nz_drivers_licence');
        }

        const restoredSlots = builtSlots.map((slot) => {
          if (slot.docType === 'nz_id_primary') {
            const primaryType = uploads['nz_passport']
              ? 'nz_passport'
              : uploads['nz_drivers_licence']
              ? 'nz_drivers_licence'
              : null;
            if (primaryType && uploads[primaryType]) {
              return { ...slot, uploaded: { docType: primaryType, ...uploads[primaryType] } };
            }
          } else if (uploads[slot.docType]) {
            return { ...slot, uploaded: { docType: slot.docType, ...uploads[slot.docType] } };
          }
          return slot;
        });

        setSlots(restoredSlots);
        setChecking(false);
      })
      .catch(() => {
        setImmigrationStatus('resident');
        setSlots(makeSlots(NON_PERMANENT_SLOT_TYPES));
        setChecking(false);
      });
  }, [router]);

  const handleFileChange = async (index: number, file: File | null) => {
    if (!file) return;

    setSlots((prev) =>
      prev.map((s, i) =>
        i === index ? { ...s, file, error: '', uploading: true, uploaded: null } : s,
      ),
    );

    const effectiveDocType =
      slots[index].docType === 'nz_id_primary' ? primaryDocType : slots[index].docType;

    // Shrink large photos in the browser first — anything over Vercel's 4.5 MB
    // body cap is rejected at the edge before our API can even answer.
    let prepared: File;
    try {
      prepared = (await prepareFileForUpload(file)).file;
    } catch (err) {
      const message = err instanceof UploadTooLargeError ? err.message : 'We could not read that file. Try a different photo or PDF.';
      setSlots((prev) => prev.map((s, i) => (i === index ? { ...s, uploading: false, error: message } : s)));
      return;
    }

    try {
      const formData = new FormData();
      formData.append('file', prepared);
      formData.append('docType', effectiveDocType);

      const res = await fetch('/api/kyc/upload', { method: 'POST', body: formData });
      // A non-JSON body means the platform edge answered (payload too large,
      // function timeout) and our API never saw the request — report it so
      // the admin error log shows who was affected.
      const data = await res.json().catch(() => null);

      if (!res.ok || !data) {
        if (!data) {
          reportClientError({
            area: 'kyc_upload',
            code: 'UNREADABLE_RESPONSE',
            message: `Upload response was not readable (HTTP ${res.status})`,
            httpStatus: res.status,
            route: '/api/kyc/upload',
            context: { docType: effectiveDocType, fileSize: prepared.size, mimeType: prepared.type, originalSize: file.size },
          });
        }
        setSlots((prev) =>
          prev.map((s, i) =>
            i === index
              ? { ...s, uploading: false, error: data?.error?.message ?? 'Upload failed. Please try again.' }
              : s,
          ),
        );
        return;
      }

      setSlots((prev) =>
        prev.map((s, i) =>
          i === index
            ? { ...s, uploading: false, uploaded: { docType: effectiveDocType, ...data } }
            : s,
        ),
      );
    } catch (err) {
      reportClientError({
        area: 'kyc_upload',
        code: 'FETCH_FAILED',
        message: describeClientError(err),
        route: '/api/kyc/upload',
        context: { docType: effectiveDocType, fileSize: prepared.size, mimeType: prepared.type, originalSize: file.size },
      });
      setSlots((prev) =>
        prev.map((s, i) =>
          i === index ? { ...s, uploading: false, error: 'Network error. Please try again.' } : s,
        ),
      );
    }
  };

  const handleRemove = async (index: number) => {
    const slot = slots[index];
    if (!slot.uploaded) return;

    setSlots((prev) => prev.map((s, i) => (i === index ? { ...s, removing: true } : s)));

    try {
      await fetch('/api/kyc/upload', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          driveFileId: slot.uploaded.driveFileId,
          docType: slot.uploaded.docType,
        }),
      });
    } catch {
      // If the request fails, still clear the slot — Drive cleanup can be done manually
    }

    setSlots((prev) =>
      prev.map((s, i) =>
        i === index ? { ...s, file: null, uploaded: null, error: '', removing: false } : s,
      ),
    );
  };

  const handleSubmit = async () => {
    setSubmitError('');
    const allUploaded = slots.filter((s) => s.required).every((s) => s.uploaded !== null);
    if (!allUploaded) {
      setSubmitError('Please upload all required documents before continuing.');
      return;
    }
    if (needsPassportExpiry && !passportExpiry) {
      setPassportExpiryError('Enter your passport expiry date.');
      setSubmitError('Please enter your passport expiry date before continuing.');
      return;
    }

    setSubmitting(true);
    try {
      const documents = slots
        .filter((s) => s.uploaded !== null)
        .map((s) => ({
          ...s.uploaded!,
          ...(PASSPORT_DOC_TYPES.has(s.uploaded!.docType) ? { expiryDate: passportExpiry } : {}),
        }));

      const res = await fetch('/api/kyc/documents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ documents }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) {
        if (!data) {
          reportClientError({
            area: 'kyc_submit',
            code: 'UNREADABLE_RESPONSE',
            message: `Submit response was not readable (HTTP ${res.status})`,
            httpStatus: res.status,
            route: '/api/kyc/documents',
          });
        }
        setSubmitError(data?.error?.message ?? 'Failed to submit. Please try again.');
        return;
      }
      router.push('/applicant/dashboard');
    } catch (err) {
      reportClientError({
        area: 'kyc_submit',
        code: 'FETCH_FAILED',
        message: describeClientError(err),
        route: '/api/kyc/documents',
      });
      setSubmitError('Network error. Please check your connection.');
    } finally {
      setSubmitting(false);
    }
  };

  const isPermanent =
    immigrationStatus === 'permanent_resident' || immigrationStatus === 'citizen';

  return (
    <div className="flex items-start justify-center min-h-full py-8 px-4">
      {checking ? (
        <div className="flex justify-center w-full py-16">
          <Spinner size={24} className="text-brand-text" />
        </div>
      ) : (
      <div className="w-full max-w-lg screen-in">
        <div className="mb-7">
          <h2 className="font-display text-2xl font-bold text-ink-strong">{c.title}</h2>
          <p className="text-[var(--text-muted)] mt-1 text-sm">{c.subtitle}</p>
        </div>

        {/* Primary doc selector (permanent resident / citizen only) */}
        {isPermanent && (
          <div className="mb-5">
            <p className={obLabel}>
              {c.primaryDocLabel} <span className="text-danger-text">*</span>
            </p>
            <SegmentedRadio
              name="primaryDoc"
              value={primaryDocType}
              options={[
                { value: 'nz_drivers_licence', label: "NZ Driver's Licence" },
                { value: 'nz_passport', label: 'NZ Passport' },
              ]}
              onChange={(v) => setPrimaryDocType(v as PrimaryDocType)}
            />
          </div>
        )}

        {/* Document upload slots */}
        {slots.length === 0 ? (
          <div className="flex items-center justify-center py-10">
            <Spinner size={24} className="text-brand-text" />
          </div>
        ) : (
          <div className="space-y-4 mb-6">
            {slots.map((slot, index) => (
              <FileUploadSlot
                key={slot.docType}
                slot={slot}
                index={index}
                {...describeSlot(slot.docType, primaryDocType, c)}
                uploadCta={c.uploadCta}
                onFileChange={handleFileChange}
                onRemove={handleRemove}
                passportExpiry={
                  PASSPORT_DOC_TYPES.has(effectiveType(slot))
                    ? {
                        value: passportExpiry,
                        error: passportExpiryError,
                        onChange: (v) => {
                          setPassportExpiry(v);
                          setPassportExpiryError('');
                        },
                      }
                    : undefined
                }
              />
            ))}
          </div>
        )}

        {submitError && <div className={`${obAlert} mb-4`}>{submitError}</div>}

        <button onClick={handleSubmit} disabled={submitting || slots.length === 0} className={obPrimaryBtn}>
          {submitting ? 'Submitting…' : c.submitCta}
        </button>

        <p className="text-xs text-[var(--text-muted)] mt-3 text-center">{c.footnote}</p>
      </div>
      )}
    </div>
  );
}

function FileUploadSlot({
  slot,
  index,
  label,
  description,
  uploadCta,
  onFileChange,
  onRemove,
  passportExpiry,
}: {
  /** Set when this slot is a passport: its expiry date must be given too. */
  passportExpiry?: { value: string; error: string; onChange: (value: string) => void };
  slot: FileSlot;
  index: number;
  label: string;
  description: string;
  uploadCta: string;
  onFileChange: (i: number, f: File | null) => void;
  onRemove: (i: number) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const isDone = slot.uploaded !== null;

  return (
    <div
      className={[
        'rounded-xl border-2 p-4 transition-colors',
        isDone ? 'border-[var(--success-500)]/40 bg-success-soft-ds' : 'border-border-default bg-surface-sunken',
      ].join(' ')}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-ink-strong">
            {label}
            {slot.required && <span className="text-danger-text ml-0.5">*</span>}
          </p>
          <p className="text-xs text-[var(--text-muted)] mt-0.5 leading-relaxed">{description}</p>
        </div>
        {isDone && (
          <span className="shrink-0 inline-flex items-center justify-center h-6 w-6 rounded-full bg-success-soft-ds text-success-text">
            <Icons.Check size={14} strokeWidth={2.5} />
          </span>
        )}
      </div>

      <div className="mt-3">
        {isDone ? (
          <div className="flex items-center justify-between gap-2 rounded-md bg-surface-card border border-[var(--success-500)]/40 px-3 py-2">
            <div className="flex items-center gap-2 min-w-0">
              <Icons.File size={16} className="shrink-0 text-[var(--text-muted)]" />
              <span className="text-xs text-ink-strong truncate">{slot.uploaded!.fileName}</span>
            </div>
            <button
              type="button"
              onClick={() => onRemove(index)}
              disabled={slot.removing}
              className="shrink-0 text-xs text-danger-text hover:underline font-medium disabled:opacity-50 disabled:cursor-not-allowed disabled:no-underline"
            >
              {slot.removing ? 'Removing…' : 'Remove'}
            </button>
          </div>
        ) : slot.uploading ? (
          <div className="flex items-center gap-2 rounded-md bg-surface-card border border-border-default px-3 py-2.5">
            <Spinner size={16} className="text-brand-text" />
            <span className="text-xs text-[var(--text-muted)]">Uploading {slot.file?.name}…</span>
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              className="flex items-center justify-center gap-2 w-full rounded-md border-2 border-dashed border-border-strong hover:border-brand px-4 py-3 text-sm text-[var(--text-muted)] hover:text-brand-text transition-colors"
            >
              <Icons.Upload size={16} className="shrink-0" />
              <span>{uploadCta}</span>
            </button>
            <input
              ref={inputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,application/pdf"
              className="hidden"
              onChange={(e) => onFileChange(index, e.target.files?.[0] ?? null)}
            />
          </>
        )}
        {slot.error && <p className="mt-1 text-xs text-danger-text">{slot.error}</p>}
      </div>

      {passportExpiry && (
        <div className="mt-3">
          <label htmlFor={`passport-expiry-${index}`} className="block text-sm font-semibold text-ink-strong">
            Passport expiry date <span className="text-danger-text">*</span>
          </label>
          <input
            id={`passport-expiry-${index}`}
            type="date"
            value={passportExpiry.value}
            onChange={(e) => passportExpiry.onChange(e.target.value)}
            aria-invalid={Boolean(passportExpiry.error)}
            className="mt-1.5 h-11 w-full max-w-[220px] rounded-xl border border-border-default bg-surface-card px-3 text-sm text-ink-strong focus:border-brand focus:outline-none focus:ring-2 focus:ring-[var(--focus-ring)]"
          />
          <p className="mt-1 text-xs text-[var(--text-muted)]">As printed on the photo page of your passport.</p>
          {passportExpiry.error && <p className="mt-1 text-xs text-danger-text">{passportExpiry.error}</p>}
        </div>
      )}
    </div>
  );
}
