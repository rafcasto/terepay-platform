import { type NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';

export const dynamic = 'force-dynamic';
import { withAuth } from '@/lib/auth/middleware';
import { AppError, errorResponse, internalError } from '@/lib/utils/api-error';
import { auditLog, getClientIp } from '@/lib/utils/audit';
import { FieldValue } from 'firebase-admin/firestore';
import { getLendingSettings } from '@/lib/admin/lending-settings';

type RouteParams = { params: Promise<{ id: string }> };

/** Statuses that count towards a lender's active caseload (F-ASS-004). */
const ACTIVE_STATUSES = ['under_assessment', 'waiting_for_docs', 'credit_check'];

/**
 * POST /api/applications/[id]/claim
 * Lender claims a pending_review application, transitioning it to under_assessment.
 * Refused once the lender holds the configured number of active applications
 * (`systemConfig/lending`, set on /admin/lending).
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const ip = getClientIp(request);
  try {
    const auth = await withAuth(request, ['lender']);
    const { id } = await params;

    const docRef = adminDb.collection('loanApplications').doc(id);
    const { maxActiveApplicationsPerLender: maxActive } = await getLendingSettings();

    await adminDb.runTransaction(async (tx) => {
      const doc = await tx.get(docRef);
      if (!doc.exists) throw new AppError('NOT_FOUND', 404, 'Application not found');

      const data = doc.data()!;
      if (data.status !== 'pending_review') {
        throw new AppError('BAD_REQUEST', 400, `Cannot claim application with status: ${data.status}`);
      }

      // Lender workload cap. A count aggregation — the documents themselves are
      // not needed. (Not transactionally isolated; the cap is a soft workload
      // limit, not an invariant.)
      const active = await adminDb
        .collection('loanApplications')
        .where('assignedLenderId', '==', auth.uid)
        .where('status', 'in', ACTIVE_STATUSES)
        .count()
        .get();
      const activeCount = active.data().count;
      if (activeCount >= maxActive) {
        throw new AppError(
          'LENDER_AT_CAPACITY',
          409,
          `You already have ${activeCount} active application${activeCount === 1 ? '' : 's'} — the limit is ${maxActive}. Complete one before claiming more.`,
        );
      }

      const now = FieldValue.serverTimestamp();
      tx.update(docRef, {
        status: 'under_assessment',
        assignedLenderId: auth.uid,
        'timeline.claimedAt': now,
        'timeline.assessmentStartedAt': now,
        'timeline.updatedAt': now,
      });
    });

    await auditLog({
      userId: auth.uid,
      action: 'application_claimed',
      targetId: id,
      targetType: 'application',
      outcome: 'success',
      ipAddress: ip,
    });

    return NextResponse.json({ status: 'under_assessment' });
  } catch (err) {
    if (err instanceof AppError) return errorResponse(err);
    return internalError();
  }
}
