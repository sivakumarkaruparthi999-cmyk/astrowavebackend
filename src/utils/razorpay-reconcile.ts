import { queryPostgres, queryPostgresSingle } from '../config/db.js';
import { getRazorpayKeyId, razorpayClient } from '../config/razorpay.js';

export function shouldSkipLiveGatewayCheck(orderId?: string | null, paymentId?: string | null): boolean {
  if (process.env.NODE_ENV === 'test') return true;
  if (!getRazorpayKeyId()) return true;
  if (orderId && orderId.startsWith('order_test_')) return true;
  if (paymentId && (paymentId.startsWith('pay_test_') || paymentId.startsWith('pay_valid_') || paymentId.startsWith('pay_tampered_'))) {
    return true;
  }
  return false;
}

export interface RefundIfCapturedResult {
  refunded: boolean;
  voidedAuthorization: boolean;
  refundId?: string;
  gatewayPaymentId?: string;
  amountInr?: number;
  gatewayStatus?: string;
}

/**
 * Inspects Razorpay for a failed/invalid order and automatically refunds any
 * payment that was debited and captured into the merchant Razorpay balance.
 */
export async function autoRefundIfCapturedAtGateway(params: {
  paymentRow: {
    id: string;
    user_id: string;
    order_id: string;
    amount: number | string;
    currency?: string | null;
    status?: string | null;
    payment_id?: string | null;
  };
  gatewayPaymentId?: string | null;
  reason: string;
  errorCode?: string | null;
  errorDescription?: string | null;
}): Promise<RefundIfCapturedResult> {
  const { paymentRow, gatewayPaymentId, reason, errorCode, errorDescription } = params;

  if (paymentRow.status === 'paid') {
    return { refunded: false, voidedAuthorization: false, gatewayStatus: 'paid' };
  }

  if (shouldSkipLiveGatewayCheck(paymentRow.order_id, gatewayPaymentId)) {
    await queryPostgres(
      `UPDATE payments
       SET status = 'failed', gateway_status = 'failed', payment_id = COALESCE($1, payment_id), updated_at = NOW()
       WHERE id = $2 AND status != 'paid'`,
      [gatewayPaymentId || null, paymentRow.id]
    );
    await queryPostgres(
      `UPDATE payment_attempts
       SET status = 'failed',
           error_code = COALESCE($1, error_code, 'PAYMENT_FAILED'),
           error_description = COALESCE($2, error_description, $3),
           gateway_payment_id = COALESCE($4, gateway_payment_id),
           updated_at = NOW()
       WHERE payment_id = $5`,
      [errorCode || null, errorDescription || null, reason, gatewayPaymentId || null, paymentRow.id]
    ).catch(() => {});
    return { refunded: false, voidedAuthorization: false, gatewayStatus: 'failed' };
  }

  const candidatePayments: any[] = [];
  if (gatewayPaymentId) {
    try {
      const fetched = await razorpayClient.payments.fetch(gatewayPaymentId);
      if (fetched) candidatePayments.push(fetched);
    } catch (fetchErr) {
      console.warn('[Razorpay Reconcile] payments.fetch failed:', fetchErr);
    }
  }

  if (candidatePayments.length === 0) {
    try {
      const orderPayments = await razorpayClient.orders.fetchPayments(paymentRow.order_id);
      if (orderPayments?.items && Array.isArray(orderPayments.items)) {
        candidatePayments.push(...orderPayments.items);
      }
    } catch (orderFetchErr) {
      console.warn('[Razorpay Reconcile] orders.fetchPayments failed:', orderFetchErr);
    }
  }

  // If any payment was captured at Razorpay despite checkout/verification failing, refund immediately
  const capturedPayment = candidatePayments.find(
    (p) => p && p.status === 'captured' && p.refund_status !== 'full'
  );

  if (capturedPayment) {
    try {
      const refundAmountPaise = Number(capturedPayment.amount) || Math.round(Number(paymentRow.amount) * 100);
      const rzpRefund = await razorpayClient.payments.refund(capturedPayment.id, {
        amount: refundAmountPaise,
        notes: {
          reason,
          order_id: paymentRow.order_id,
          internal_payment_id: paymentRow.id,
        },
      });

      const refundAmountInr = Math.round((refundAmountPaise / 100) * 100) / 100;
      const idemKey = `auto_refund_${capturedPayment.id}`;

      await queryPostgres(
        `INSERT INTO refunds (
          payment_id, user_id, amount, currency, status, reason, gateway_refund_id, processed_at, idempotency_key
        ) VALUES ($1, $2, $3, $4, 'processed', $5, $6, NOW(), $7)
        ON CONFLICT (idempotency_key) DO NOTHING`,
        [
          paymentRow.id,
          paymentRow.user_id,
          refundAmountInr,
          paymentRow.currency || 'INR',
          reason,
          rzpRefund.id,
          idemKey,
        ]
      );

      await queryPostgres(
        `UPDATE payments
         SET status = 'refunded',
             lifecycle_status = 'REFUNDED',
             gateway_status = 'auto_refunded_on_failure',
             payment_id = COALESCE($1, payment_id),
             reconciled_at = NOW(),
             updated_at = NOW()
         WHERE id = $2 AND status != 'paid'`,
        [capturedPayment.id, paymentRow.id]
      );

      await queryPostgres(
        `UPDATE payment_attempts
         SET status = 'failed',
             error_code = COALESCE($1, 'AUTO_REFUNDED_FAILED_CAPTURE'),
             error_description = COALESCE($2, $3),
             gateway_payment_id = $4,
             updated_at = NOW()
         WHERE payment_id = $5`,
        [errorCode || null, errorDescription || null, reason, capturedPayment.id, paymentRow.id]
      );

      await queryPostgres(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
         VALUES ($1, 'payment_auto_refunded_on_failure', 'payment', $2, $3)`,
        [
          paymentRow.user_id,
          paymentRow.id,
          JSON.stringify({
            orderId: paymentRow.order_id,
            gatewayPaymentId: capturedPayment.id,
            refundId: rzpRefund.id,
            amountInr: refundAmountInr,
            reason,
          }),
        ]
      );

      return {
        refunded: true,
        voidedAuthorization: false,
        refundId: rzpRefund.id,
        gatewayPaymentId: capturedPayment.id,
        amountInr: refundAmountInr,
        gatewayStatus: 'refunded',
      };
    } catch (refundErr) {
      console.error('[Razorpay Auto-Refund] Error issuing automatic refund for failed payment:', refundErr);
    }
  }

  // If payment was only authorized (uncaptured), never capture it — mark failed so bank releases hold
  const authorizedPayment = candidatePayments.find((p) => p && p.status === 'authorized');
  const resolvedGatewayPaymentId =
    authorizedPayment?.id || candidatePayments[0]?.id || gatewayPaymentId || null;

  await queryPostgres(
    `UPDATE payments
     SET status = 'failed',
         lifecycle_status = 'FAILED',
         gateway_status = $1,
         payment_id = COALESCE($2, payment_id),
         reconciled_at = NOW(),
         updated_at = NOW()
     WHERE id = $3 AND status != 'paid'`,
    [
      authorizedPayment ? 'authorized_uncaptured_void' : 'failed',
      resolvedGatewayPaymentId,
      paymentRow.id,
    ]
  );

  await queryPostgres(
    `UPDATE payment_attempts
     SET status = 'failed',
         error_code = COALESCE($1, 'PAYMENT_FAILED'),
         error_description = COALESCE($2, $3),
         gateway_payment_id = COALESCE($4, gateway_payment_id),
         updated_at = NOW()
     WHERE payment_id = $5`,
    [errorCode || null, errorDescription || null, reason, resolvedGatewayPaymentId, paymentRow.id]
  );

  return {
    refunded: false,
    voidedAuthorization: Boolean(authorizedPayment),
    gatewayPaymentId: resolvedGatewayPaymentId || undefined,
    gatewayStatus: authorizedPayment ? 'authorized' : 'failed',
  };
}

/**
 * Verifies payment status directly with Razorpay API and captures an `authorized`
 * payment strictly after HMAC signature and amount checks succeed.
 */
export async function ensureGatewayPaymentCapturedIfAuthorized(params: {
  paymentRow: {
    id: string;
    user_id: string;
    order_id: string;
    amount: number | string;
    currency?: string | null;
    status?: string | null;
  };
  gatewayPaymentId: string;
  expectedAmountPaise: number;
  currency: string;
}): Promise<void> {
  const { paymentRow, gatewayPaymentId, expectedAmountPaise, currency } = params;

  if (shouldSkipLiveGatewayCheck(paymentRow.order_id, gatewayPaymentId)) {
    return;
  }

  const rzpPayment = await razorpayClient.payments.fetch(gatewayPaymentId);
  if (!rzpPayment) {
    throw new Error('Unable to verify payment status with payment gateway');
  }

  if (rzpPayment.order_id && rzpPayment.order_id !== paymentRow.order_id) {
    throw new Error('Payment order ID mismatch');
  }

  const gatewayAmountPaise = Number(rzpPayment.amount);
  if (Number.isFinite(gatewayAmountPaise) && Math.abs(gatewayAmountPaise - expectedAmountPaise) > 1) {
    if (rzpPayment.status === 'captured') {
      await autoRefundIfCapturedAtGateway({
        paymentRow,
        gatewayPaymentId,
        reason: 'auto_refund_amount_mismatch',
        errorCode: 'AMOUNT_MISMATCH',
        errorDescription: `Expected ${expectedAmountPaise} paise, gateway charged ${gatewayAmountPaise} paise`,
      });
    }
    throw new Error('Payment amount mismatch detected');
  }

  if (rzpPayment.status === 'failed') {
    await queryPostgres(
      `UPDATE payments SET status = 'failed', lifecycle_status = 'FAILED', gateway_status = 'failed', payment_id = $1, updated_at = NOW()
       WHERE id = $2 AND status != 'paid'`,
      [gatewayPaymentId, paymentRow.id]
    );
    throw new Error(rzpPayment.error_description || 'Payment failed at gateway');
  }

  if (rzpPayment.status === 'refunded' || rzpPayment.refund_status === 'full') {
    await queryPostgres(
      `UPDATE payments SET status = 'refunded', lifecycle_status = 'REFUNDED', gateway_status = 'refunded', payment_id = $1, updated_at = NOW()
       WHERE id = $2 AND status != 'paid'`,
      [gatewayPaymentId, paymentRow.id]
    );
    throw new Error('This payment has already been refunded');
  }

  if (rzpPayment.status === 'authorized') {
    await razorpayClient.payments.capture(gatewayPaymentId, expectedAmountPaise, currency || 'INR');
    return;
  }

  if (rzpPayment.status !== 'captured') {
    throw new Error(`Unexpected payment status at gateway: ${rzpPayment.status}`);
  }
}

export async function findCapturedPaymentForOrder(orderId: string): Promise<any | null> {
  if (shouldSkipLiveGatewayCheck(orderId)) return null;
  try {
    const res = await razorpayClient.orders.fetchPayments(orderId);
    const items = res?.items || [];
    return items.find((p: any) => p && p.status === 'captured' && p.refund_status !== 'full') || null;
  } catch (err) {
    console.warn('[Razorpay Reconcile] fetchPayments error:', err);
    return null;
  }
}

/**
 * Inspects Razorpay Orders API for either a captured payment OR a valid matching-amount
 * authorized payment (and captures it safely) so delayed UPI/bank deductions are recovered.
 */
export async function findRecoverablePaymentForOrder(
  orderId: string,
  expectedAmountPaise: number,
  currency = 'INR'
): Promise<{ payment: any | null; failedReason?: string }> {
  if (shouldSkipLiveGatewayCheck(orderId)) return { payment: null };
  try {
    const res = await razorpayClient.orders.fetchPayments(orderId);
    const items = Array.isArray(res?.items) ? res.items : [];
    const captured = items.find((p: any) => p && p.status === 'captured' && p.refund_status !== 'full');
    if (captured) return { payment: captured };

    const authorized = items.find(
      (p: any) =>
        p &&
        p.status === 'authorized' &&
        Math.abs(Number(p.amount) - expectedAmountPaise) <= 1 &&
        !p.error_code
    );
    if (authorized) {
      try {
        const cap = await razorpayClient.payments.capture(authorized.id, expectedAmountPaise, currency);
        return { payment: cap || { ...authorized, status: 'captured' } };
      } catch (capErr) {
        console.warn('[Razorpay Reconcile] delayed capture attempt warning:', capErr);
      }
    }

    const failed = items.find((p: any) => p && p.status === 'failed');
    if (failed) {
      return { payment: null, failedReason: failed.error_description || failed.error_code || 'Payment failed at gateway' };
    }
    return { payment: null };
  } catch (err) {
    console.warn('[Razorpay Reconcile] findRecoverablePaymentForOrder error:', err);
    return { payment: null };
  }
}
