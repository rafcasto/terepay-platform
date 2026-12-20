import { describe, expect, it } from 'vitest';
import { isSwitchedToManual, loanCollectionMode, SWITCHED_TO_MANUAL } from './collection-mode';
import { normaliseInstalmentStatus } from '@/lib/qippay/setpay-client';
import type { LoanApplication, PaymentConsent, ScheduledPayment } from '@/types/application';

type App = Pick<LoanApplication, 'paymentConsent' | 'scheduledPayments'>;

const consent = (over: Partial<PaymentConsent>): PaymentConsent =>
  ({ provider: 'qippay_setpay', mandateId: 'eco_1', status: 'active', ...over }) as PaymentConsent;

const lodged: ScheduledPayment = {
  installmentNumber: 1,
  dueDate: '2026-12-11',
  amountCents: 15711,
  status: 'pending',
  retryCount: 0,
  qippayPaymentId: 'pmt_1',
  qippayEnduringPaymentId: 'epy_1',
};

describe('loanCollectionMode', () => {
  it('is qippay while the mandate is active', () => {
    const app: App = { paymentConsent: consent({}), scheduledPayments: [] };
    expect(loanCollectionMode(app)).toBe('qippay');
  });

  it('stays qippay when the borrower revoked a mandate with lodged instalments', () => {
    const app: App = {
      paymentConsent: consent({ status: 'cancelled', failureReason: 'revoked_by_customer' }),
      scheduledPayments: [lodged],
    };
    expect(isSwitchedToManual(app)).toBe(false);
    expect(loanCollectionMode(app)).toBe('qippay');
  });

  it('is manual once the lender cancelled the mandate to collect by hand', () => {
    const app: App = {
      paymentConsent: consent({ status: 'cancelled', cancelledReason: SWITCHED_TO_MANUAL }),
      scheduledPayments: [lodged],
    };
    expect(isSwitchedToManual(app)).toBe(true);
    expect(loanCollectionMode(app)).toBe('manual');
  });

  it('is manual with no mandate and nothing lodged', () => {
    expect(loanCollectionMode({ scheduledPayments: [{ ...lodged, qippayPaymentId: undefined }] })).toBe(
      'manual',
    );
  });
});

describe('normaliseInstalmentStatus', () => {
  it('reads the statuses Qippay has sent', () => {
    expect(normaliseInstalmentStatus('success')).toBe('collected');
    expect(normaliseInstalmentStatus('Retry')).toBe('retrying');
    expect(normaliseInstalmentStatus('Failed')).toBe('failed');
    expect(normaliseInstalmentStatus('Scheduled')).toBe('in_flight');
  });

  it('never treats an unknown or empty status as collected', () => {
    expect(normaliseInstalmentStatus('AcceptedSettlementInProcess')).toBe('unknown');
    expect(normaliseInstalmentStatus(undefined)).toBe('unknown');
  });
});
