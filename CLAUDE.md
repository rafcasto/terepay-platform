# TerePay

Lending platform connecting **applicants** (borrowers) with **lenders**. Next.js 16 App Router + Firebase (Auth + Firestore) + TypeScript strict.

Two user roles: `applicant` and `lender`. Two customer models:
- **Online applicants** — Firebase Auth users who self-onboard
- **Offline customers** — created by a lender (friendly IDs like `TERE001`) and later claimed by an online user via 3-way verification (email + DOB + name)

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Next dev server |
| `npm run build` | Production build (also surfaces type errors) |
| `npm run lint` | ESLint |
| `npm run firebase:emulate` | Start Auth + Firestore emulators with `./emulator-data` snapshot. **Run this before `npm run dev`.** |
| `npm run firebase:emulate:clear` | Emulator with fresh state (does not import the snapshot) |
| `npm run firebase:export` | Persist current emulator state back to `./emulator-data` |
| `npm run seed:lender` | Seed a lender into the running emulator |
| `npm run seed:lender:prod` | **Production** seed — handle with care. `:prod` scripts read `.env.local.prod` (via `ENV_FILE`) |
| `npm run seed:admin` / `npm run seed:admin:prod` | Seed an admin (`ADMIN_EMAIL` / `ADMIN_PASSWORD`) into emulator / **production** |
| `npm run reset:counter:prod` | **Production** customer-ID counter reset — handle with care |
| `npm run verify:gdrive` | Sanity-check Google Drive integration |

**No test runner is configured.** No `typecheck` script — type errors surface via `next build` or your editor.

## Workflow

- **Always branch from the `dev` branch.** Before starting any task, check out `dev`, pull latest, then create your working branch off it (`git checkout dev && git pull && git checkout -b <branch>`). Never branch off `main`/`master`.
- **On task completion:** build the project (`npm run build`) to surface type/build errors and confirm it passes, then commit your work and push the branch to create a PR (`gh pr create`). A task isn't done until the build is green and a PR exists.

## Stack

Next.js 16.1.6 · React 19.2.3 · TypeScript 5 (strict) · Tailwind CSS 4 · Firebase 12.10 / firebase-admin 13.7 · Zod 4 + React Hook Form 7 · Twilio (SMS) · Resend (email) · Upstash Ratelimit · `@react-pdf/renderer` · `googleapis` · **Babel React Compiler enabled** (auto-memoization — don't reach for `useMemo` / `useCallback` reflexively).

## Layout

- `src/app/applicant/*` — applicant routes (dashboard, apply, onboarding, profile, applications)
- `src/app/lender/*` — lender routes (dashboard, customers, applications, portfolio, benchmarks)
- `src/app/auth/*` — shared auth pages
- `src/app/api/*` — REST API routes
- `src/lib/firebase/client.ts` — lazy client SDK (proxy pattern, defers init to first browser use)
- `src/lib/firebase/admin.ts` — server-side admin SDK
- `src/lib/auth/middleware.ts` — `withAuth()` server helper
- `src/lib/auth/{onboarding,permissions}.ts` — onboarding gating + role checks
- `src/lib/pdf/affordability-report.tsx` — PDF generation
- `src/middleware.ts` — edge JWT fast-path for `/applicant/*` and `/lender/*`
- `src/hooks/useAuth.ts` — client auth state hydrated from `/api/auth/me`
- `src/types/{user,application,loan,api}.ts` — central types
- `scripts/` — seed + maintenance scripts (uses `tsconfig.scripts.json`)
- `docs/` — see Documentation index below
- `emulator-data/` — **committed** Firebase emulator snapshot. Do not wipe.

Import alias: `@/*` → `./src/*` ([tsconfig.json](tsconfig.json)).

## Conventions

- **Forms:** React Hook Form + Zod schemas. Don't introduce a different validator.
- **Errors:** `AppError` class + `errorResponse()` / `internalError()` helpers. Audit-log security-relevant outcomes via `auditLog()`.
- **Styling:** Tailwind v4, utility-first. Brand accent: `#F5A523` (hover `#E08B00`). No inline `style={}` for colors — use Tailwind arbitrary values (`text-[#F5A523]`).
- **Files:** kebab-case for routes/files, PascalCase for React components.
- **`'use client'`:** Add only when required (event handlers, hooks, browser APIs). Pages and layouts are Server Components by default — keep them that way unless there's a concrete reason not to.

## API route pattern (canonical)

```
export const dynamic = 'force-dynamic';

Zod parse  →  withAuth() (role check)  →  rate limit (Upstash)
         →  reCAPTCHA (where applicable)  →  business logic
         →  auditLog()  →  errorResponse() | NextResponse.json()
```

**Full anatomy — see [docs/CODING_PATTERNS.md](docs/CODING_PATTERNS.md#api-route-anatomy).**

**Never bypass `withAuth()` on state-changing routes.** Client code does not write to Firestore directly — it goes through `/api/*`.

## Auth model

- Session cookie `__session` is set after login and verified by `withAuth()` in API routes
- `src/middleware.ts` does an **edge fast-path** JWT decode (expiry + role only) and routes mismatched roles to their dashboard. Full verification still happens server-side in API routes — the edge check is a UX redirect, not a security boundary
- Roles set via Firebase custom claims (`adminAuth.setCustomUserClaims({ role })`) at signup. **After setting claims, force-refresh the ID token (`user.getIdToken(true)`) before minting the session cookie** — propagation lag is otherwise ~5–15s
- `useAuth()` ([src/hooks/useAuth.ts](src/hooks/useAuth.ts)) hydrates client state from `/api/auth/me`

## Security

TerePay handles financial and PII data for NZ customers. Security is non-negotiable.

**Before every `git push`**, the pre-push hook runs `scripts/security-precheck.sh` automatically (after first running `bash scripts/install-git-hooks.sh` on a fresh clone). You can also run it manually at any time:

```bash
bash scripts/security-precheck.sh
```

The script checks: secrets detection · `withAuth()` coverage · rate limiting coverage · PII in logs · raw error forwarding · TypeScript `any` in API routes · direct client Firestore writes · `Math.random()` usage · audit log coverage · npm audit (critical/high) · ESLint.

**Full audit reference — see [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md).** This covers NZ Privacy Act 2020, CCCFA 2003, and AML/CFT Act 2009 requirements in addition to technical security checks. Read the relevant sections before writing any new API route, auth flow, or data model.

**For agents:** before writing or modifying an API route, read [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md) §1–9. Before touching auth or PII handling, read §1–4 in full.

## Documentation index

Don't duplicate these — point at them.

- [docs/QUICK_START.md](docs/QUICK_START.md) — local setup in ~15 minutes
- [docs/FIREBASE_LOCAL_SETUP.md](docs/FIREBASE_LOCAL_SETUP.md) — emulator install + config
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — env vars, dev vs prod projects, Vercel
- [docs/DATA_STRUCTURE.md](docs/DATA_STRUCTURE.md) — Firestore schema (PII fields marked 🔒)
- [docs/FEATURE_FLAGS.md](docs/FEATURE_FLAGS.md) — flag system (Vercel Edge Config / @vercel/flags)
- [docs/KYC_ONBOARDING_IMPLEMENTATION.md](docs/KYC_ONBOARDING_IMPLEMENTATION.md), [docs/ONBOARDING_UX_REQUIREMENTS.md](docs/ONBOARDING_UX_REQUIREMENTS.md) — onboarding flow + UX
- [docs/PLATFORM_PLAN.md](docs/PLATFORM_PLAN.md), [docs/TerePay_LMS_Requirements.md](docs/TerePay_LMS_Requirements.md) — product/architecture intent
- [docs/CODING_PATTERNS.md](docs/CODING_PATTERNS.md) — **canonical code patterns with annotated examples**
- [docs/MODEL_TRAINING.md](docs/MODEL_TRAINING.md) — admin Model Training page → Upstash Redis queue → Pi worker (key contract, job types)
- [docs/AI_CREDIT_ASSESSMENT.md](docs/AI_CREDIT_ASSESSMENT.md) — lender's Results & Decision step → Upstash Redis `assessment:queue` → Pi worker; every input is sent, missing input = 422, result is advisory
- [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md) — **security checklist — NZ Privacy Act, CCCFA, AML/CFT**
- [docs/QIPPAY_READINESS_RESPONSE.md](docs/QIPPAY_READINESS_RESPONSE.md) — answers to Qippay's merchant-readiness review: SetPay/PayBy journeys, webhook + reconciliation model, duplicate protection, notification playbook, evidence pack
- [docs/QIPPAY_BRANDING.md](docs/QIPPAY_BRANDING.md) — Qippay Merchant Brand Guidelines applied to the payment flows: descriptor, button, bank picker, FAQ. Copy/colours live in `src/lib/qippay/brand.ts`, components in `src/components/qippay/`

`.env.local` is gitignored. See QUICK_START / DEPLOYMENT for the variable list (`NEXT_PUBLIC_FIREBASE_*`, `FIREBASE_ADMIN_*`, `ENCRYPTION_KEY`, `NEXT_PUBLIC_ENVIRONMENT`, Twilio/Resend/Upstash/reCAPTCHA secrets).

## Things that surprise new agents

- **Lazy Firebase client** — [src/lib/firebase/client.ts](src/lib/firebase/client.ts) uses a proxy to defer SDK init until first browser use, avoiding SSR/build-time errors. Don't replace it with eager init.
- **Emulator auto-wiring** — when `NEXT_PUBLIC_ENVIRONMENT=development`, the client connects to Auth at `127.0.0.1:9099` and Firestore at `127.0.0.1:8080`. The admin SDK reads `FIREBASE_AUTH_EMULATOR_HOST` / `FIRESTORE_EMULATOR_HOST` at request time.
- **Session cookies in emulator** — Firebase doesn't support `createSessionCookie` under the emulator. Auth flow falls back to ID tokens locally.
- **PII encryption** — app-layer AES-256-GCM with key versioning (`ENCRYPTION_KEY_V1`, `_V2`, …). Old versions must remain decryptable across rotations until re-encryption finishes.
- **Rate limiting fails open** — if Upstash is unreachable, the limiter returns allow. It's defense-in-depth, not the only line.
- **reCAPTCHA v3 fails open** — server-side verify at `MIN_SCORE = 0.5`; if the secret is unset, requests pass with a warning log.
- **PDF generation** lives at [src/lib/pdf/affordability-report.tsx](src/lib/pdf/affordability-report.tsx) and uses `@react-pdf/renderer`.
- **KYC documents** upload to Google Drive via `googleapis` — not Firebase Storage.
- **AI credit assessment runs off-site too.** The affordability wizard's Results & Decision step queues `assess_application` jobs on `assessment:queue` (`src/lib/assessment/*`); the same Pi worker serves them ahead of training jobs. The route assembles *every* input the agent needs and refuses with `MISSING_INPUTS` (422) otherwise — never let the agent guess. The result is advisory and is linked to the affordability assessment via `creditAssessmentId`. See [docs/AI_CREDIT_ASSESSMENT.md](docs/AI_CREDIT_ASSESSMENT.md).
- **The assessment model is an admin setting.** `/admin/credit-assessment` (`systemConfig/creditAssessment`) stores the Ollama model for AI credit assessments; only models the worker lists in `training:state` can be chosen. The assessment route adds `payload.model` only when a choice exists — otherwise the worker's `OLLAMA_MODEL` applies. The worker must honour `payload.model`; the lender's panel flags it when `result.model` differs. See [docs/AI_CREDIT_ASSESSMENT.md](docs/AI_CREDIT_ASSESSMENT.md).
- **Model training runs off-site.** `/admin/training` and `/lender/training` (per-user `trainingAccess` grant) only queue jobs / RPCs into Upstash Redis (`training:queue`) and reads status back; the Pi worker in the `credit-assessment-agent` repo does the work and pulls data from `GOOGLE_DRIVE_TRAINING_FOLDER_ID`. Never run parsing/training in a Vercel function. See [docs/MODEL_TRAINING.md](docs/MODEL_TRAINING.md).
- **Qippay is behind a feature flag — default OFF.** `qippay_enabled` (`QIPPAY_ENABLED=true` to turn on; see [docs/FEATURE_FLAGS.md §5.2](docs/FEATURE_FLAGS.md)). With it off the platform runs in **manual repayment mode**: accept → `loan_accepted`, the lender disburses with no mandate, `initialiseManualSchedule()` writes `scheduledPayments` from the approved figures, and the lender marks instalments paid from the application page (`ManualPaymentsPanel` → `POST /api/applications/[id]/payments/record`, [src/lib/loan/manual-payments.ts](src/lib/loan/manual-payments.ts)). Every Qippay-only route 404s via `assertQippayEnabled()` ([src/lib/qippay/feature.ts](src/lib/qippay/feature.ts)). Gate any new Qippay-touching code the same way. The bullets below describe the flag-ON behaviour.
- **Collection mode is decided per loan once it is live.** `loanCollectionMode(app)` ([src/lib/loan/collection-mode.ts](src/lib/loan/collection-mode.ts)) returns `qippay` only when the loan has an active SetPay mandate or an instalment already lodged with Qippay (`qippayPaymentId`); everything else is `manual`, even with `qippay_enabled` on. Loans written by hand before the flag went on therefore keep the `ManualPaymentsPanel` / record route, get the manual schedule at disbursement (no mandate → `initialiseManualSchedule()`), are walked by the payment-refresh sweep for reminders/arrears, and never show PayBy payoff to the borrower. The global flag still governs the pre-disbursement flow (accept → consent gate). Never gate manual-loan tooling on the global flag alone.
- **Arrears can be reverted.** `POST /api/applications/[id]/arrears/revert` ([src/lib/loan/revert-arrears.ts](src/lib/loan/revert-arrears.ts)) removes every fee + the interest accrual after a mistaken "Assess arrears now", snapshots them to `arrearsReversals[]` (reason required) and re-syncs the loan record. Sent reminders stay in `reminders[]` so a later real assessment doesn't email twice.
- **Loan references start with `TPN20`.** `generateLoanReference()` ([src/lib/loan/reference.ts](src/lib/loan/reference.ts)) mints `TPN20` + YY + 5-digit yearly sequence (`TPN202600001`) on applicant submit *and* lender on-behalf creation. Older `TP-2026-00001` references are left alone. Change the format only in that file.
- **The per-lender active-application cap is an admin setting.** `/admin/lending` (`systemConfig/lending`, `getLendingSettings()` in [src/lib/admin/lending-settings.ts](src/lib/admin/lending-settings.ts)) stores `maxActiveApplicationsPerLender` (default 10, LMS req F-ASS-004). Only the claim route (`POST /api/applications/[id]/claim`) enforces it, counting `under_assessment` / `waiting_for_docs` / `credit_check`; a lender at the cap gets `LENDER_AT_CAPACITY` (409). Admin reassignment and lender on-behalf creation are not limited by it. Don't reintroduce a hard-coded number.
- **Customer IDs can be changed by a lender.** `POST /api/customers/[id]/change-id` → `renameCustomerId()` ([src/lib/customers/customer-id.ts](src/lib/customers/customer-id.ts)) moves `offlineCustomers/{id}` (the ID is the doc key), repoints `users.customerId` + `loanApplications.offlineCustomerId`, and bumps the counter — one transaction. Anything new that stores a TERE ID must be added to that cascade.
- **A decline is recorded from Results & Decision; only an approve reaches Compliance & Documents.** The affordability wizard's Results & Decision step is the gate: *Approve* continues to the last step (Compliance & Documents — the full evidence checklist, `validateChecklist()`), *Decline* submits the assessment there and then with only the rationale enforced (`record()` in `AffordabilityForm.tsx` skips the checklist when `effectiveRecommendation === 'decline'`). The server never required the checklist booleans to be true, so this is client flow only. Hard declines force the decline path. The step tracker marks the checklist "Not required for a decline".
- **Affordability assessments carry a written rationale.** `recommendationRationale` (required, 10–2000 chars) is captured on the Results & Decision step, stored on the assessment, printed in the report §7 and shown on the lender's application page. It is separate from `decision.rationale` (the final approve/decline).
- **Statement reference = customer ID.** SetPay instalments and PayBy payoffs send the TERE customer ID (`offlineCustomerId` or `users.customerId`) as `statement_reference` via `resolveCustomerStatementReference()` ([src/lib/loan/customer-ref.ts](src/lib/loan/customer-ref.ts)); `statement_code` stays `Inst{n}` / `PAYOFF`. Instalments lodged before this change keep their old reference.
- **Admin data cleanup** (`/admin/cleanup`, `POST /api/admin/cleanup`, [src/lib/admin/cleanup.ts](src/lib/admin/cleanup.ts)) deletes selected borrowers / applications with full cascade (applications, `loans`, `affordabilityAssessments`, `creditAssessments`, profile subcollections, Auth account). Applicant accounts only; live loans need an explicit opt-in; linked offline customers are unlinked, not deleted; Drive KYC files and audit logs are kept. Works in production — unlike env-reset it is not flag-gated, so it is per-record and confirmation-phrased.
- **Uploads are capped at 4 MB because of Vercel, not us.** Vercel rejects request bodies over 4.5 MB at the edge with an HTML 413 that never reaches a route handler (the browser shows "Network error"). `UPLOAD_MAX_BYTES` ([src/lib/uploads/limits.ts](src/lib/uploads/limits.ts)) is the single limit shared by every upload route and the UI; images are downscaled/re-encoded to JPEG in the browser by `prepareFileForUpload()` ([src/lib/uploads/prepare-upload.ts](src/lib/uploads/prepare-upload.ts)) before the POST, so photos of any size get through while PDFs/CSVs must already fit. Any new file upload must call `prepareFileForUpload()` client-side and check `UPLOAD_MAX_BYTES` server-side — never advertise a larger limit. Lifting the cap properly means uploading straight to Drive (resumable session), not raising the number.
- **Customer-impacting failures go to the admin Error Log.** `recordSystemError()` ([src/lib/errors/system-errors.ts](src/lib/errors/system-errors.ts)) writes `systemErrors/{id}` (IDs + technical context only — never file names or profile fields); `/admin/errors` → `GET /api/admin/errors` lists them and joins the impacted customers from `users`. Server side: the KYC and application document upload routes record every unexpected error / 5xx `AppError` in their catch block. Browser side: a fetch that throws or a non-JSON response (Vercel 413 payload-too-large / 504 timeout never reach our routes) is reported fire-and-forget via `reportClientError()` ([src/lib/errors/report-client-error.ts](src/lib/errors/report-client-error.ts)) → `POST /api/client-errors` (any signed-in user, rate-limited). When you add a new customer-facing upload or payment flow, wire both sides the same way.
- **Automatic arrears is behind a feature flag — default OFF.** `arrears_auto_enabled` (`ARREARS_AUTO_ENABLED=true`; [docs/FEATURE_FLAGS.md §5.3](docs/FEATURE_FLAGS.md)). With it off the payment-refresh sweep never runs `assessArrearsForApplication()` (fees + overdue emails); the assigned lender runs it per loan via the **Arrears assessment** card → `POST /api/applications/[id]/arrears/assess`. The **upcoming-payment reminder** is independent of the flag: the sweep sends it 1–3 days before every instalment in both modes via `sendUpcomingReminders()` ([src/lib/loan/upcoming-reminders.ts](src/lib/loan/upcoming-reminders.ts)), de-duped on `reminders[]`. Reminder copy adapts to the collection mode (active SetPay authority → "collected automatically"; otherwise → "pay TerePay by the due date"). The engine is idempotent so the manual trigger is safe in both modes.
- **PayBy early payoffs are reconciled in the background.** Every hourly `/api/cron/payment-refresh` tick runs `runEarlyRepaymentSweep()` ([src/lib/qippay/early-repayment-sweep.ts](src/lib/qippay/early-repayment-sweep.ts)) **before** the once-a-day gate, over every application with `earlyRepayment.status` in `initiated`/`pending`. A payoff the borrower approved at their bank but never confirmed on our return page is settled (loan closed, SetPay consent cancelled) within the hour. Idempotent; no-op while `qippay_enabled` is off.
- **Instalment collections are confirmed hourly, mapped per period, and misses are loud.** Qippay reports collections as counts, never "instalment N paid". `collectedInstalments()` ([src/lib/qippay/collection-mapping.ts](src/lib/qippay/collection-mapping.ts)) places each lodged instalment in the `period_status` fortnight its `scheduled_for` falls in and applies that period's `count_complete` (fallback: in order over the total, skipping missed/failed instalments past the retry window and anything settled outside Qippay) — never "1..count_complete are paid". The hourly, ungated `runDueInstalmentSweep()` ([src/lib/qippay/due-instalment-sweep.ts](src/lib/qippay/due-instalment-sweep.ts)) reconciles loans with a lodged instalment due in the last 7 days, and flags any instalment still uncollected the day after its due date (`collectionMissedOn`, audit `setpay_collection_missed`, admin Error Log area `qippay_collection`); the lender panel shows it as **Not collected**. Qippay's real webhook events are `setpay.status.success` / `setpay.status.failed` (the older `payment.status.*` / `setpay.status.failure` names are still accepted); success re-runs the reconciler, retry/failure land on the earliest *due* instalment. A webhook received while the receiver is off (`systemConfig/qippay.webhookEnabled`, default false) is audited as `qippay_webhook_dropped_disabled` and written to the Error Log.
- **A missed Qippay instalment can be paid outside Qippay.** On a Qippay loan, `POST /api/applications/[id]/payments/record` accepts `mark_paid` only for an instalment past due and uncollected (`isMissedQippayInstalment()`); it is stored with `manualRecord.outsideQippay` and excluded from collected-count mapping. Everything else on a Qippay loan stays 409.
- **A lender can cancel a SetPay mandate and collect the rest by hand.** `POST /api/applications/[id]/consent/cancel` → `switchLoanToManualCollection()` ([src/lib/qippay/switch-to-manual.ts](src/lib/qippay/switch-to-manual.ts)): reconcile once, cancel the consent at Qippay (which also cancels every lodged instalment), read it back, and **only if Qippay reports it cancelled** mark the consent `cancelled` / `cancelledReason: 'switched_to_manual'` and return every unpaid instalment to `pending`. Fails closed (502, nothing changed) otherwise — a loan must never look hand-collected while the bank authority is live. `loanCollectionMode()` then returns `manual` even though the instalments keep their Qippay ids, so the `ManualPaymentsPanel` / record route take over and the Qippay sweeps skip the loan. Also offered on a mandate the borrower revoked. Reason required; assigned lender only; no borrower email is sent — the lender tells them how to pay.
- **Per-instalment Qippay status needs the `epU_`/`epy_` id.** `POST /v1/setpay` returns two ids; `qippayPaymentId` (`pmt_`) is not accepted by `GET /v1/setpay/{id}` or `POST /v1/setpay/cancel` — `qippayEnduringPaymentId` is. `reconcilePaymentStatus()` reads each due, unpaid instalment individually (`getScheduledPayment()`), stores the result as `qippayInstalment` (status, attempt count, last attempt), promotes on `success`, and writes Error Log `COLLECTION_STALLED` when the last attempt has sat in an interim state for over a day. Instalments lodged before the id was stored cannot be checked this way.
- **Consent limit = largest instalment; older consents get a rounding write-off.** New mandates set `frequency_total_amount` to the largest instalment. On consents created before that, a final instalment Qippay rejects with "max_amount exceeded" by ≤ $1.00 is re-lodged at the regular amount (`roundingWriteOff()` in [src/lib/qippay/schedule-installments.ts](src/lib/qippay/schedule-installments.ts)) with `originalAmountCents` / `writtenOffCents` recorded and audited (`setpay_instalment_rounding_written_off`); `deriveLoanSummary()` takes the waived cents off the balance.
- **Consent activation never depends on the applicant's browser.** A SetPay mandate becomes `active` on our side through `reconcileConsent()` ([src/lib/qippay/reconcile-consent.ts](src/lib/qippay/reconcile-consent.ts)), which is run by (1) the `enduring.status.success` / `.cancelled` **webhook**, (2) the hourly, ungated **consent sweep** in `/api/cron/payment-refresh` (`runConsentSweep()`, [src/lib/qippay/consent-sweep.ts](src/lib/qippay/consent-sweep.ts)) over every `awaiting_payment_consent` application whose mandate is still `initiated`/`redirected`, (3) the applicant's return page / CIBA poller, and (4) the lender's application page at render + "Refresh status". Never make the return page or poller the only path again — applicants approve in their banking app and often never come back (and the bank may land them in a browser without our session; the return page now redirects through login instead of 404ing). Unknown provider status strings are **not** treated as "still pending": `normaliseStatus()` is null-safe with a broad vocabulary, falls back to the bank-side `providerStatus.Status` from the `/status` endpoint, and audits `payment_consent_status_unrecognised` when both are unreadable. The lender page surfaces a failed Qippay check instead of swallowing it, and list views show "Bank Authorised — Ready to Disburse" once the mandate is active.
- **A SetPay consent is created outside the Firestore transaction, and a replaced one is cancelled at Qippay.** In `POST /api/applications/[id]/consent/initiate` the order is read → `createMandate()` → transaction that records it only if the application's consent is unchanged. A transaction body re-runs on contention, so never call Qippay from inside one. If another request won the race the fresh consent is cancelled (`retireMandate()`); when a failed/expired/cancelled consent is replaced, the old one is cancelled too and its id kept in `supersededMandateIds[]`. A consent that could not be cancelled and is not dead goes to the Error Log (`qippay_consent` / `ORPHAN_CONSENT`).
- **The consent window opens on the first instalment's due date.** `consentWindow()` ([src/lib/qippay/consent-window.ts](src/lib/qippay/consent-window.ts)) sets `from_date_time` to NZ midnight of instalment 1 and `to_date_time` to the end of the last instalment's fortnight, so Qippay period N holds instalment N at its start and each gets the full period for bank retries. Consents created before this start at creation (instalment N sits in period N+1). Test cadence still starts "now".
- **Every webhook TerePay cannot act on is in the Error Log.** No consent id (`WEBHOOK_NO_CONSENT_ID`, with the payload's field names), a consent matching no loan (`WEBHOOK_UNMATCHED_CONSENT` — linked to the loan when the id is in `supersededMandateIds[]`), an unhandled event type (`WEBHOOK_UNKNOWN_EVENT`) and a handler exception (`WEBHOOK_PROCESSING_ERROR`). The consent-less `payment.status.success` twin Qippay sends beside each `setpay.status.success` is the one deliberate exception.
- **Qippay SetPay consent gate** sits between `loan_accepted` and `disbursed`. The accept route now advances applications to `awaiting_payment_consent`; the applicant must complete a SetPay mandate (status → `active`) before the lender's disburse route will release funds. The SetPay client at [src/lib/qippay/setpay-client.ts](src/lib/qippay/setpay-client.ts) talks to `POST /v1/enduring_initiation` and `GET /v1/enduring_initiation/{epcId}` (Hosted-style: one redirect, no embedded bank picker). `QIPPAY_MODE=live` hits the real API; `QIPPAY_MODE=stub` keeps the integration deterministic for offline dev. Status reconciliation: [src/lib/qippay/reconcile-consent.ts](src/lib/qippay/reconcile-consent.ts).
- **SetPay test cadence (admin, non-production only).** `/admin/setpay-testing` (`systemConfig/setpayTesting`) compresses instalments from fortnightly to N minutes apart (default 4) for consents created while it's on; the minute clock is anchored at disbursement in [src/lib/qippay/schedule-installments.ts](src/lib/qippay/schedule-installments.ts) and instalments carry a `dueAt` ISO datetime sent as `scheduled_for`. The mandate is created as `Daily` with the whole loan as the per-period limit. Hard-locked off when `NEXT_PUBLIC_ENVIRONMENT=production`. "Verify now" on that page runs the same sweep as the payment-refresh cron ([src/lib/qippay/refresh-sweep.ts](src/lib/qippay/refresh-sweep.ts)); the cron bypasses its once-a-day gate while test cadence is on. In stub mode the client reports an instalment collected once its time has passed.

## Don't

- Don't bypass `withAuth()` on mutating API routes
- Don't write to Firestore from the client — go through `/api/*`
- Don't wipe `emulator-data/` (it's a shared seed snapshot — use `firebase:emulate:clear` only if intentional)
- Don't hand-add `useMemo` / `useCallback` reflexively — React Compiler handles it
- Don't commit `.env.local` or any service-account JSON
- Don't bypass git hooks (`--no-verify`) — the pre-push security check exists for a reason
- Don't assume custom claims are present on the token immediately after `setCustomUserClaims` — force a refresh first
- Don't run `seed:lender:prod` / `reset:counter:prod` without explicit confirmation
- Don't use `any` in TypeScript — use `unknown` and narrow, or define the type properly
- Don't add `'use client'` to a file without a concrete reason (event handlers, hooks, browser APIs)
- Don't introduce new UI libraries or form libraries — use what's already in the stack
- Don't store PII fields in Firestore without encrypting them — mark with 🔒 in type definitions
- Don't use inline `style={}` for brand colors — use Tailwind arbitrary values
- Don't use `Math.random()` for any security-sensitive value — use `crypto.randomBytes()` or `randomUUID()`
- Don't return raw Firebase errors, Zod errors, or stack traces to the client — use `errorResponse()` / `internalError()`

---

## Design System

TerePay uses a brand design system defined in [src/app/globals.css](src/app/globals.css). Every agent working on UI **must read this section** before writing any styling or components.

### Token layers

`globals.css` has two layers of tokens — both are live, both must be preserved:

| Layer | Token style | Purpose |
|---|---|---|
| **App tokens** | `--ink`, `--accent`, `--surface`, `--border` | Used by all existing components — do not remove |
| **DS tokens** | `--orange-500`, `--ink-900`, `--surface-card` | Full design system scale — use for all new work |

### Brand identity

TerePay is a New Zealand micro-lending service for migrant communities. The visual language is **clean, trustworthy, institutional** — warm orange identity on a disciplined navy-slate-and-white base. The orange brings human, optimistic energy; the navy keeps it feeling like a regulated financial service, not a payday app.

**Tagline:** *Borrowing power in your hands.*
**Always beside borrowing CTAs:** *All loans are charged interest (see below).*

### Compliance rules — never break

TerePay is a registered NZ financial service provider (CCCFA / Commerce Commission guidelines, Aug 2025):

- **Never** imply a loan is free, guaranteed, instant-with-no-checks, or consequence-free.
- **Always** keep interest + fees visible wherever an amount or borrow/apply CTA appears.
- **Always** state that applications can be declined and keep hardship + dispute-resolution links reachable.
- CTAs must be honest: "Apply now", "Ready to borrow?", "Check what you'll repay" — never "Get free cash" or "Approved instantly".
- No emoji in product UI (user-generated content is the exception).

### Colour system

Use **semantic aliases** in components. Reach for raw scale tokens only in the token layer.

| Token | Value | Use |
|---|---|---|
| `--orange-500` | `#F08000` | BRAND — surfaces and large graphics only, **never body text on white** |
| `--orange-700` | `#B45600` | Accessible orange **text / CTAs** on white (≥ 4.5:1) |
| `--gold-500` | `#F59A1E` | Hero band amber (≈ `--accent`) |
| `--gold-300` | `#FBC78D` | Peach accent (the "Pay" wordmark colour) |
| `--ink-800` | `#16263B` | Dark surfaces, primary "ink" buttons |
| `--ink-900` | `#0F1D2E` | Text on bright orange/gold surfaces |
| `--slate-50` | `#F6F8FB` | Page background |
| `--text-body` | `#1C2A3A` | Body text (≈ 12:1 on white) |
| `--text-muted` | `--slate-500` | Secondary text (≈ 4.9:1) |
| `--text-accent` | `--orange-700` | Accessible orange text |

**Accessibility contract:**
- `--orange-500` on white fails AA — never use as text.
- `--orange-700` is the minimum for orange text/icon on white.
- Ink text on bright-orange/gold surfaces; white text only on `--orange-700`+.

### Typography

New components should use the DS font tokens (via Tailwind `font-display`, `font-brand`, `font-tabular`). Existing components using `font-sans` / `font-mono` continue to get Inter / JetBrains — both font sets are loaded.

| Token | Family | Use |
|---|---|---|
| `--font-serif` / `font-serif` | Lora | Brand wordmark, big editorial moments |
| `--font-display` / `font-display` | Poppins | Marketing headings |
| `--font-brand` | Public Sans | Body & UI for new DS components |
| `--font-tabular` | IBM Plex Mono | Money figures, reference numbers |
| `--font-sans` / `font-sans` | Inter | Existing components (backward compat) |
| `--font-mono` / `font-mono` | JetBrains Mono | Existing components (backward compat) |

Type scale: `--text-caption` (12px min) → `--text-body-sm` (14) → `--text-body-size` (16) → `--text-h4` (18) → `--text-h3` (20) → `--text-h2` (24) → `--text-h1` (32) → display sizes up to 56px.

### Spacing & radii

4px base grid: `--space-1` (4px) … `--space-24` (96px).

| Token | Value | Use |
|---|---|---|
| `--radius-md` | 10px | Inputs, small controls |
| `--radius` / `--radius-card` | 14px | Cards |
| `--radius-xl` | 20px | Large panels |
| `--radius-2xl` | 28px | Hero/feature surfaces |
| `--radius-pill` | 999px | Tags, chips, pills |

### Shadows

Cool navy-tinted, low opacity — cards lift gently, never float dramatically.

| Token | Use |
|---|---|
| `--shadow-md` | Default card shadow |
| `--shadow-lg` | Elevated panels, modals |
| `--shadow-brand` | Rare warm orange glow for brand emphasis |

### Cards

```css
background: var(--surface-card);
border-radius: var(--radius-card);
border: 1px solid var(--border-default);
box-shadow: var(--shadow-md);
```

Use utility class `.tp-card` or replicate these four rules.

### Motion

Quick and confident — 120–200ms, `--ease-standard`. No decorative looping animation in product UI. All motion respects `prefers-reduced-motion` (handled globally in `globals.css`).

| Token | Value |
|---|---|
| `--dur-fast` | 120ms |
| `--dur-base` | 200ms |
| `--ease-standard` | `cubic-bezier(0.2, 0, 0, 1)` |

### Focus

Always visible: `2px solid var(--focus-ring)` with `2px offset`. Never remove focus outlines. Handled globally in `globals.css` via `:focus-visible`.

### Icons

Use **Lucide** icons — line style, 20–24px in UI, stroke `1.75`, `currentColor`. The TerePay chevron mark (`/brand/terepay-mark.png`) is the one brand glyph for logo lockups only. No emoji in product UI.

### Logo assets

Stored in `public/brand/`. Use correct variant per surface:

| File | Use |
|---|---|
| `terepay-logo.png` | Primary lockup (chevron mark + wordmark) |
| `terepay-mark.png` | Compact / favicon / icon |
| `terepay-wordmark.png` | Inline / footer |
| `terepay-logo-white.png` | On dark or orange surfaces |
| `terepay-mark-white.png` | Compact on dark/orange |
| `terepay-wordmark-white.png` | Wordmark on dark/orange |

Keep clear space of at least one chevron-height around the mark. Don't recolour or stretch.

### Design system utility classes

| Class | Purpose |
|---|---|
| `.tp-card` | White card with 14px radius, hairline border, `--shadow-md` |
| `.tp-num` | IBM Plex Mono tabular figures (money amounts) |
| `.tp-eyebrow` | Uppercase Poppins label in `--text-accent` |
| `.tp-wave` | Signature concave/convex section-transition wave divider |

### Surfaces

| Context | Background | Text |
|---|---|---|
| Page | `--surface-page` (`#F6F8FB`) | `--text-body` |
| Card | `--surface-card` (white) | `--text-body` |
| Hero/CTA band | `--surface-hero` (amber) | `--text-on-brand` (ink) |
| Dark section | `--surface-inverse` (navy) | `--text-on-inverse` |
| Brand accent | `--surface-brand` (orange) | `--text-on-brand` (ink) |

### Voice & tone

- **Warm but factual** — reassuring yet always paired with real terms.
- **Second person, active** — "you" for the reader, "we" for TerePay.
- **Plain words, short sentences** — "pay back" not "amortise"; spell out jargon.
- **Transparent, never minimising** — costs and decline risk are stated openly.
- **No emoji in product UI.** Sentence case for body; Title Case for a few marketing display lines only.
- Currency: `$1,067.00` NZD, two decimals, comma thousands. Rates as `0.04%`.

### Tailwind mapping

DS tokens are bridged into Tailwind utilities via `@theme inline` in `globals.css`:

```tsx
className="bg-brand text-brand-text border-border-default rounded-card shadow-md"
className="font-display"   // Poppins headings
className="font-tabular"   // IBM Plex Mono money figures
```

See the `@theme inline` block in `globals.css` for the full token → utility mapping.
