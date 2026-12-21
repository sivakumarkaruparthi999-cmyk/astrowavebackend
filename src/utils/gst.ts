import { queryPostgres } from '../config/db.js';

export const WALLET_RECHARGE_GST_RATE = 0.18;
export const WALLET_RECHARGE_GST_PERCENT = 18;

export function isWalletRechargePurpose(purpose?: string | null): boolean {
  const normalized = String(purpose || '').trim().toLowerCase();
  return normalized === 'wallet_topup' || normalized === 'wallet_recharge';
}

export interface WalletRechargeBreakdown {
  baseAmount: number;
  gstAmount: number;
  totalAmount: number;
  gstRatePercent: number;
}

/**
 * Computes 18% GST on top of the requested wallet recharge base amount.
 */
export function calculateWalletRechargeBreakdown(baseAmountInr: number): WalletRechargeBreakdown {
  const baseAmount = Math.round(baseAmountInr * 100) / 100;
  const gstAmount = Math.round(baseAmount * WALLET_RECHARGE_GST_RATE * 100) / 100;
  const totalAmount = Math.round((baseAmount + gstAmount) * 100) / 100;
  return {
    baseAmount,
    gstAmount,
    totalAmount,
    gstRatePercent: WALLET_RECHARGE_GST_PERCENT,
  };
}

export function formatWalletCreditDescription(
  creditAmount: number,
  gstAmount: number,
  totalAmount: number,
  paymentRef: string
): string {
  if (gstAmount > 0) {
    return `Wallet recharge of ₹${creditAmount.toFixed(2)} (incl. 18% GST ₹${gstAmount.toFixed(2)}, Paid ₹${totalAmount.toFixed(2)}) via Razorpay (${paymentRef})`;
  }
  return `Wallet recharge of ₹${creditAmount.toFixed(2)} via Razorpay (${paymentRef})`;
}

/**
 * Idempotently creates a tax invoice row inside an active database transaction.
 */
export async function recordWalletRechargeInvoiceWithClient(
  client: any,
  params: {
    paymentId: string;
    userId: string;
    baseAmount: number;
    gstAmount: number;
    totalAmount: number;
    currency?: string;
    referenceType?: string;
  }
): Promise<string> {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const idPart = params.paymentId.replace(/-/g, '').slice(0, 10).toUpperCase();
  const invoiceNumber = `INV-RCH-${datePart}-${idPart}`;

  await client.query(
    `INSERT INTO invoices (
      invoice_number, user_id, reference_type, reference_id,
      subtotal, tax_amount, total_amount, currency, status, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'paid', NOW(), NOW())
    ON CONFLICT (invoice_number) DO NOTHING`,
    [
      invoiceNumber,
      params.userId,
      params.referenceType || 'recharge',
      params.paymentId,
      params.baseAmount,
      params.gstAmount,
      params.totalAmount,
      params.currency || 'INR',
    ]
  );
  return invoiceNumber;
}

/**
 * Idempotently creates a tax invoice row for a settled wallet recharge payment.
 */
export async function recordWalletRechargeInvoice(params: {
  paymentId: string;
  userId: string;
  baseAmount: number;
  gstAmount: number;
  totalAmount: number;
  currency?: string;
}): Promise<void> {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const idPart = params.paymentId.replace(/-/g, '').slice(0, 10).toUpperCase();
  const invoiceNumber = `INV-RCH-${datePart}-${idPart}`;

  await queryPostgres(
    `INSERT INTO invoices (
      invoice_number, user_id, reference_type, reference_id,
      subtotal, tax_amount, total_amount, currency, status, created_at, updated_at
    ) VALUES ($1, $2, 'recharge', $3, $4, $5, $6, $7, 'paid', NOW(), NOW())
    ON CONFLICT (invoice_number) DO NOTHING`,
    [
      invoiceNumber,
      params.userId,
      params.paymentId,
      params.baseAmount,
      params.gstAmount,
      params.totalAmount,
      params.currency || 'INR',
    ]
  ).catch((err) => {
    console.warn('[GST Invoice] Non-fatal invoice creation warning:', err);
  });
}
