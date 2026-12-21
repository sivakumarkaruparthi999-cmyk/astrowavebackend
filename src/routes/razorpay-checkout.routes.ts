import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import {
  razorpayClient,
  getRazorpayKeyId,
  getRazorpayKeySecret,
  validateRazorpayConfig,
} from '../config/razorpay.js';
import { queryPostgres, queryPostgresSingle, pgPool } from '../config/db.js';
import { WalletService } from '../services/wallet.service.js';
import { authenticate, AuthenticatedRequest } from '../middleware/auth.middleware.js';
import {
  formatWalletCreditDescription,
  isWalletRechargePurpose,
  recordWalletRechargeInvoiceWithClient,
  WALLET_RECHARGE_GST_PERCENT,
} from '../utils/gst.js';
import { resolveWalletRechargePricing } from '../services/recharge-packages.js';
import {
  autoRefundIfCapturedAtGateway,
  ensureGatewayPaymentCapturedIfAuthorized,
  findCapturedPaymentForOrder,
} from '../utils/razorpay-reconcile.js';

const router = Router();

/**
 * POST /api/create-order
 * Create a Razorpay Order via the Orders API with server-side amount validation
 * (min ₹1, max ₹100,000) and bounded exponential backoff retries for transient failures.
 * Strictly requires authenticated user session.
 */
async function handleCreateOrder(req: AuthenticatedRequest, res: Response): Promise<void> {
  // 1. Integration-time fail-fast check: Validate credentials configuration
  const configCheck = validateRazorpayConfig();
  if (!configCheck.valid) {
    console.error(
      `[Razorpay Config] Missing required environment variable(s): ${configCheck.missing.join(', ')}`
    );
    res.status(500).json({ error: 'payment provider misconfigured' });
    return;
  }

  // 2. Authentication check: User must be authenticated to create a payment order
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json({ error: 'Authentication required to create a payment order' });
    return;
  }

  const {
    amount,
    packageId,
    package_id,
    muhuratOrderId,
    muhurat_order_id,
    taxInclusive,
    tax_inclusive,
    currency = 'INR',
    receipt,
    notes,
  } = req.body || {};

  // 3. Validate currency (ISO 4217 3-letter code)
  if (currency && (typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency))) {
    res.status(400).json({ error: 'Invalid currency code. Must be a 3-letter ISO 4217 code (e.g. INR, USD).' });
    return;
  }
  const upperCurrency = (currency || 'INR').toUpperCase();

  // 4. Validate and enforce authoritative amount calculation (single GST / fixed Muhurat price)
  let finalAmountSubunits: number;
  let baseAmountInr: number | null = null;
  let gstAmountInr = 0;
  let resolvedPackageId: string | null = String(packageId || package_id || notes?.package_id || '').trim() || null;
  const resolvedMuhuratOrderId = String(muhuratOrderId || muhurat_order_id || notes?.muhurat_order_id || '').trim() || null;
  const rawTaxInclusive = taxInclusive ?? tax_inclusive ?? notes?.tax_inclusive;
  const isTaxInclusive: boolean | undefined =
    rawTaxInclusive === undefined ? undefined : Boolean(rawTaxInclusive);
  const purpose = String(notes?.purpose || req.body?.purpose || (resolvedMuhuratOrderId ? 'muhurat_booking' : '')).trim();
  const isRecharge = isWalletRechargePurpose(purpose) || Boolean(resolvedPackageId);
  const internalOrderId = notes?.order_id || req.body?.order_id;

  if (purpose === 'muhurat_booking' && resolvedMuhuratOrderId) {
    const mOrder = await queryPostgresSingle<{
      id: string;
      amount: number;
      service_fixed_price: number | null;
      payment_status: string | null;
    }>(
      `SELECT mo.id, mo.amount, mo.payment_status, ms.fixed_price AS service_fixed_price
       FROM muhurat_orders mo
       LEFT JOIN muhurat_services ms ON ms.id = mo.service_id OR ms.slug = mo.event_type
       WHERE mo.id = $1 AND mo.user_id = $2`,
      [resolvedMuhuratOrderId, userId]
    ).catch(() => null);

    if (!mOrder) {
      res.status(404).json({ error: 'Muhurat booking order not found' });
      return;
    }
    if (mOrder.payment_status === 'paid') {
      res.status(400).json({ error: 'This Muhurat booking is already paid' });
      return;
    }
    const fixedPrice = Number(mOrder.service_fixed_price ?? mOrder.amount);
    baseAmountInr = fixedPrice;
    gstAmountInr = 0;
    finalAmountSubunits = Math.round(fixedPrice * 100);
  } else if (internalOrderId) {
    const existingOrder = await queryPostgresSingle<{
      amount: number;
      base_amount: number | null;
      gst_amount: number | null;
      currency: string;
    }>(
      'SELECT amount, base_amount, gst_amount, currency FROM payments WHERE id::text = $1 OR order_id = $1',
      [internalOrderId]
    ).catch(() => null);

    if (existingOrder && existingOrder.amount) {
      finalAmountSubunits = Math.round(Number(existingOrder.amount) * 100);
      baseAmountInr = Number(existingOrder.base_amount ?? existingOrder.amount);
      gstAmountInr = Number(existingOrder.gst_amount ?? 0);
    } else if (isRecharge && resolvedPackageId) {
      const pricing = resolveWalletRechargePricing({ packageId: resolvedPackageId });
      resolvedPackageId = pricing.packageId;
      baseAmountInr = pricing.baseAmount;
      gstAmountInr = pricing.gstAmount;
      finalAmountSubunits = Math.round(pricing.totalAmount * 100);
    } else {
      if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 100 || amount > 10000000) {
        res.status(400).json({
          error: 'amount must be an integer between 100 paise (₹1) and 10000000 paise (₹100,000)',
        });
        return;
      }
      if (isRecharge) {
        const pricing = resolveWalletRechargePricing({ amountInr: amount / 100, taxInclusive: isTaxInclusive });
        resolvedPackageId = pricing.packageId;
        baseAmountInr = pricing.baseAmount;
        gstAmountInr = pricing.gstAmount;
        finalAmountSubunits = Math.round(pricing.totalAmount * 100);
      } else {
        baseAmountInr = amount / 100;
        finalAmountSubunits = amount;
      }
    }
  } else if (isRecharge && resolvedPackageId) {
    const pricing = resolveWalletRechargePricing({ packageId: resolvedPackageId });
    resolvedPackageId = pricing.packageId;
    baseAmountInr = pricing.baseAmount;
    gstAmountInr = pricing.gstAmount;
    finalAmountSubunits = Math.round(pricing.totalAmount * 100);
  } else {
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 100 || amount > 10000000) {
      res.status(400).json({
        error: 'amount must be an integer between 100 paise (₹1) and 10000000 paise (₹100,000)',
      });
      return;
    }
    if (isRecharge) {
      const pricing = resolveWalletRechargePricing({ amountInr: amount / 100, taxInclusive: isTaxInclusive });
      resolvedPackageId = pricing.packageId;
      baseAmountInr = pricing.baseAmount;
      gstAmountInr = pricing.gstAmount;
      finalAmountSubunits = Math.round(pricing.totalAmount * 100);
    } else {
      baseAmountInr = amount / 100;
      finalAmountSubunits = amount;
    }
  }

  // 5. Sanitize receipt (internal reference, max 40 characters)
  const defaultReceipt = `rcpt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  let sanitizedReceipt = (receipt ? String(receipt) : defaultReceipt).trim();
  if (sanitizedReceipt.length > 40) {
    sanitizedReceipt = sanitizedReceipt.substring(0, 40);
  }

  const orderNotes: Record<string, any> = {
    ...(notes && typeof notes === 'object' ? notes : {}),
    user_id: userId,
    order_id: internalOrderId || sanitizedReceipt,
  };

  // 6. Call Razorpay Orders API with bounded exponential backoff (max 2 retries on timeout/5xx)
  let rzpOrder: any = null;
  const maxRetries = 2;
  let attempt = 0;

  while (attempt <= maxRetries) {
    try {
      rzpOrder = await razorpayClient.orders.create({
        amount: finalAmountSubunits,
        currency: upperCurrency,
        receipt: sanitizedReceipt,
        payment_capture: false,
        notes: orderNotes,
      });
      break;
    } catch (err: any) {
      const statusCode = err?.statusCode || err?.status;

      // HTTP 401 Unauthorized: Invalid credentials -> Configuration error, NEVER retry
      if (statusCode === 401) {
        console.error('[Razorpay Config] 401 Unauthorized from Razorpay API. Verify RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.');
        res.status(500).json({ error: 'payment provider misconfigured' });
        return;
      }

      // HTTP 400 Bad Request: Input validation error from Razorpay -> Return 400, NEVER retry
      if (statusCode === 400) {
        const description = err?.error?.description || err?.message || 'Bad request to payment provider';
        res.status(400).json({ error: description });
        return;
      }

      // Check if network timeout or 5xx server error
      const isNetworkOr5xx =
        !statusCode ||
        statusCode >= 500 ||
        err.code === 'ECONNRESET' ||
        err.code === 'ETIMEDOUT' ||
        err.code === 'ESOCKETTIMEDOUT';

      if (isNetworkOr5xx && attempt < maxRetries) {
        attempt++;
        const backoffMs = Math.min(1000, 300 * Math.pow(2, attempt - 1));
        console.warn(`[Razorpay Order] Network/5xx error on attempt ${attempt}. Retrying in ${backoffMs}ms...`);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }

      console.error('[Razorpay Order] Order creation failed after retries:', err?.error?.description || err?.message);
      res.status(503).json({ error: 'Payment gateway temporarily unavailable' });
      return;
    }
  }

  // 7. Response contract validation: ensure order ID is returned
  if (!rzpOrder || !rzpOrder.id) {
    console.error('[Razorpay Integration] Contract mismatch: Orders API response missing id');
    res.status(502).json({ error: 'Invalid response from payment provider' });
    return;
  }

  // 8. Persist order id against internal order in PostgreSQL tied strictly to authenticated user
  try {
    const totalAmountInr = finalAmountSubunits / 100;
    const baseCreditInr = baseAmountInr ?? totalAmountInr;
    const effectivePurpose = purpose || (resolvedMuhuratOrderId ? 'muhurat_booking' : isRecharge ? 'wallet_recharge' : 'checkout');
    const desc =
      isRecharge && gstAmountInr > 0
        ? `Wallet Recharge ₹${baseCreditInr.toFixed(2)} + 18% GST ₹${gstAmountInr.toFixed(2)}`
        : resolvedMuhuratOrderId
        ? `Muhurat Service Booking (${resolvedMuhuratOrderId})`
        : `Standard Checkout Order ${rzpOrder.id}`;

    const insertedPayment = await queryPostgresSingle<{ id: string }>(
      `INSERT INTO payments (
        user_id, order_id, amount, base_amount, gst_amount, purpose, package_id, muhurat_order_id, tax_inclusive, currency, status, gateway, description
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', 'razorpay', $11)
      ON CONFLICT (order_id) DO UPDATE SET updated_at = NOW()
      RETURNING id`,
      [
        userId,
        rzpOrder.id,
        totalAmountInr,
        baseCreditInr,
        gstAmountInr,
        effectivePurpose,
        resolvedPackageId,
        resolvedMuhuratOrderId,
        Boolean(isTaxInclusive),
        upperCurrency,
        desc,
      ]
    );

    if (insertedPayment?.id) {
      await queryPostgres(
        `INSERT INTO payment_attempts (payment_id, attempt_number, gateway, gateway_order_id, status)
         VALUES ($1, 1, 'razorpay', $2, 'initiated')`,
        [insertedPayment.id, rzpOrder.id]
      ).catch(() => {});

      if (resolvedMuhuratOrderId) {
        await queryPostgres(
          `UPDATE muhurat_orders SET payment_id = $1, razorpay_order_id = $2, updated_at = NOW() WHERE id = $3 AND user_id = $4`,
          [insertedPayment.id, rzpOrder.id, resolvedMuhuratOrderId, userId]
        ).catch(() => {});
      }
    }
  } catch (dbErr) {
    console.error('[Payments DB] Critical error persisting order before checkout:', dbErr);
    res.status(500).json({ error: 'Unable to register payment order. Please try again.' });
    return;
  }

  // 9. Return standard response including rotatable key_id and GST breakdown for frontend
  res.status(200).json({
    order_id: rzpOrder.id,
    amount: rzpOrder.amount,
    base_amount: Math.round((baseAmountInr ?? finalAmountSubunits / 100) * 100),
    gst_amount: Math.round(gstAmountInr * 100),
    gst_rate: gstAmountInr > 0 ? WALLET_RECHARGE_GST_PERCENT : 0,
    package_id: resolvedPackageId,
    muhurat_order_id: resolvedMuhuratOrderId,
    currency: rzpOrder.currency,
    key_id: getRazorpayKeyId(),
  });
}

/**
 * POST /api/verify-payment
 * Verify the payment signature server-side using constant-time HMAC-SHA256
 * before marking the internal order paid. Fully idempotent and owner-enforced.
 */
async function handleVerifyPayment(req: AuthenticatedRequest, res: Response): Promise<void> {
  // 1. Integration-time fail-fast check: Validate secret configuration
  const keySecret = getRazorpayKeySecret();
  if (!keySecret) {
    console.error('[Razorpay Config] Missing required environment variable: RAZORPAY_KEY_SECRET');
    res.status(500).json({ error: 'payment provider misconfigured' });
    return;
  }

  // 2. Authentication check: User must be authenticated to verify payment
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json({ error: 'Authentication required to verify payment' });
    return;
  }

  // 3. Validate required fields from browser
  const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body || {};
  if (!razorpay_payment_id || !razorpay_order_id || !razorpay_signature) {
    res.status(400).json({
      error: 'Missing required payment verification fields: razorpay_payment_id, razorpay_order_id, and razorpay_signature are required',
    });
    return;
  }

  // 4. Find existing payment and enforce user ownership (or admin privileges)
  const existingPayment = await queryPostgresSingle<{
    id: string;
    status: string;
    user_id: string;
    order_id: string;
    amount: number;
    base_amount: number | null;
    gst_amount: number | null;
    currency: string;
    payment_id: string;
  }>(
    'SELECT id, status, user_id, order_id, amount, base_amount, gst_amount, currency, payment_id FROM payments WHERE order_id = $1',
    [razorpay_order_id]
  );

  if (!existingPayment) {
    res.status(404).json({ error: 'Order not found' });
    return;
  }

  const isOwner = existingPayment.user_id === userId;
  const isAdmin = ['admin', 'super_admin'].includes(req.user?.role || '');
  if (!isOwner && !isAdmin) {
    res.status(403).json({ error: 'Forbidden: You do not own this order' });
    return;
  }

  // 5. Idempotent check: If already marked paid, return success without duplicate processing
  if (existingPayment.status === 'paid') {
    res.status(200).json({
      status: 'success',
      message: 'Payment already verified',
      order_id: razorpay_order_id,
      payment_id: existingPayment.payment_id || razorpay_payment_id,
    });
    return;
  }

  // 6. Compute expected HMAC-SHA256 signature: order_id + "|" + payment_id
  const payload = `${razorpay_order_id}|${razorpay_payment_id}`;
  const expectedSignature = crypto
    .createHmac('sha256', keySecret)
    .update(payload)
    .digest('hex');

  const expectedBuffer = Buffer.from(expectedSignature, 'utf8');
  const actualBuffer = Buffer.from(String(razorpay_signature), 'utf8');

  // Constant-time comparison
  const signatureMatches =
    expectedBuffer.length === actualBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, actualBuffer);

  if (!signatureMatches) {
    console.warn(`[Razorpay Signature] Signature verification failed for order ${razorpay_order_id}`);
    const refundCheck = await autoRefundIfCapturedAtGateway({
      paymentRow: existingPayment,
      gatewayPaymentId: razorpay_payment_id,
      reason: 'auto_refund_invalid_signature',
      errorCode: 'INVALID_SIGNATURE',
      errorDescription: 'HMAC SHA256 verification failed',
    });
    res.status(400).json({
      error: refundCheck.refunded
        ? 'Payment verification failed. Any debited amount has been automatically refunded to your account.'
        : 'Invalid payment signature',
      refunded: refundCheck.refunded,
      refund_id: refundCheck.refundId || null,
    });
    return;
  }

  // 6b. Verify live payment status at Razorpay and capture authorized payment strictly after signature passes
  const expectedAmountPaise = Math.round(Number(existingPayment.amount) * 100);
  try {
    await ensureGatewayPaymentCapturedIfAuthorized({
      paymentRow: existingPayment,
      gatewayPaymentId: razorpay_payment_id,
      expectedAmountPaise,
      currency: existingPayment.currency || 'INR',
    });
  } catch (gatewayErr: any) {
    res.status(400).json({
      error: gatewayErr?.message || 'Payment gateway verification failed',
    });
    return;
  }

  // 7. SIGNATURE & GATEWAY CAPTURE VERIFIED: Atomically mark paid + credit wallet / confirm Muhurat + invoice
  let settledBalance = 0;
  let invoiceNumber: string | null = null;
  let alreadyPaid = false;

  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');

    const lockedRes = await client.query<{
      id: string;
      status: string;
      user_id: string;
      amount: number;
      base_amount: number | null;
      gst_amount: number | null;
      purpose: string | null;
      muhurat_order_id: string | null;
      currency: string;
      payment_id: string | null;
    }>(
      'SELECT id, status, user_id, amount, base_amount, gst_amount, purpose, muhurat_order_id, currency, payment_id FROM payments WHERE order_id = $1 FOR UPDATE',
      [razorpay_order_id]
    );

    const locked = lockedRes.rows[0];
    if (!locked || locked.status === 'paid') {
      alreadyPaid = true;
      await client.query('COMMIT');
      res.status(200).json({
        status: 'success',
        message: 'Payment already verified',
        order_id: razorpay_order_id,
        payment_id: locked?.payment_id || razorpay_payment_id,
      });
      return;
    }

    await client.query(
      `UPDATE payments
       SET payment_id = $1, signature = $2, status = 'paid', gateway_status = 'captured', updated_at = NOW()
       WHERE id = $3`,
      [razorpay_payment_id, razorpay_signature, locked.id]
    );

    await client.query(
      `UPDATE payment_attempts
       SET status = 'successful', gateway_payment_id = $1, updated_at = NOW()
       WHERE payment_id = $2`,
      [razorpay_payment_id, locked.id]
    );

    const totalPaidAmount = Number(locked.amount);
    const creditAmount = Number(locked.base_amount ?? totalPaidAmount);
    const gstAmount = Number(locked.gst_amount ?? 0);
    const pPurpose = String(locked.purpose || '').trim().toLowerCase();

    if (pPurpose === 'muhurat_booking' && locked.muhurat_order_id) {
      await client.query(
        `UPDATE muhurat_orders
         SET payment_status = 'paid', status = 'confirmed', payment_id = $1,
             razorpay_order_id = $2, razorpay_payment_id = $3, paid_at = NOW(), updated_at = NOW()
         WHERE id = $4`,
        [locked.id, razorpay_order_id, razorpay_payment_id, locked.muhurat_order_id]
      );
      invoiceNumber = await recordWalletRechargeInvoiceWithClient(client, {
        paymentId: locked.id,
        userId: locked.user_id,
        baseAmount: totalPaidAmount,
        gstAmount: 0,
        totalAmount: totalPaidAmount,
        currency: locked.currency || 'INR',
        referenceType: 'muhurat',
      });
      const wRes = await client.query('SELECT balance FROM wallets WHERE user_id = $1', [locked.user_id]);
      settledBalance = wRes.rows[0] ? Number(wRes.rows[0].balance) : 0;
    } else if (locked.user_id) {
      const creditRes = await WalletService.creditWalletWithClient(
        client,
        locked.user_id,
        creditAmount,
        'wallet_recharge',
        locked.id,
        formatWalletCreditDescription(creditAmount, gstAmount, totalPaidAmount, razorpay_payment_id)
      );
      settledBalance = creditRes.balance;

      if (gstAmount > 0 || isWalletRechargePurpose(pPurpose)) {
        invoiceNumber = await recordWalletRechargeInvoiceWithClient(client, {
          paymentId: locked.id,
          userId: locked.user_id,
          baseAmount: creditAmount,
          gstAmount,
          totalAmount: totalPaidAmount,
          currency: locked.currency || 'INR',
          referenceType: 'recharge',
        });
      }
    }

    await client.query('COMMIT');
  } catch (dbErr) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[Payments DB] Error settling wallet after payment capture:', dbErr);
    res.status(500).json({
      error: 'Unable to credit wallet right now. Please tap Retry or contact support if amount was debited.',
    });
    return;
  } finally {
    client.release();
  }

  if (alreadyPaid) return;

  const verifiedCreditAmount = Number(existingPayment.base_amount ?? existingPayment.amount);
  const verifiedGstAmount = Number(existingPayment.gst_amount ?? 0);

  res.status(200).json({
    status: 'success',
    message: 'Payment verified successfully',
    payment_record_id: existingPayment.id,
    order_id: razorpay_order_id,
    payment_id: razorpay_payment_id,
    invoice_number: invoiceNumber,
    wallet_credited: verifiedCreditAmount,
    gst_amount: verifiedGstAmount,
    total_amount: Number(existingPayment.amount),
    wallet_balance: settledBalance,
  });
}

/**
 * GET /api/order-status/:order_id
 * Fallback to query payment status. Strictly requires authentication,
 * enforces ownership check, and returns a sanitized response stripped of customer PII.
 */
async function handleOrderStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const { order_id } = req.params;
  if (!order_id) {
    res.status(400).json({ error: 'order_id parameter is required' });
    return;
  }

  try {
    const existingPayment = await queryPostgresSingle<{
      order_id: string;
      status: string;
      amount: number;
      currency: string;
      user_id: string;
    }>('SELECT order_id, status, amount, currency, user_id FROM payments WHERE order_id = $1', [
      order_id,
    ]);

    if (!existingPayment) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }

    const isOwner = existingPayment.user_id === userId;
    const isAdmin = ['admin', 'super_admin'].includes(req.user?.role || '');
    if (!isOwner && !isAdmin) {
      res.status(403).json({ error: 'Access denied: You do not have permission to view this order' });
      return;
    }

    // Sanitized response: only return public order state, never customer PII or raw Razorpay dumps
    res.status(200).json({
      order_id: existingPayment.order_id,
      status: existingPayment.status,
      amount: existingPayment.amount,
      currency: existingPayment.currency,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch order status' });
  }
}

/**
 * POST /api/report-payment-failure
 * Called when Checkout emits payment.failed or verification rejects.
 * Automatically refunds any payment that was captured by Razorpay despite the failure.
 */
async function handleReportPaymentFailure(req: AuthenticatedRequest, res: Response): Promise<void> {
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const { razorpay_order_id, razorpay_payment_id, error_code, error_description } = req.body || {};
  if (!razorpay_order_id) {
    res.status(400).json({ error: 'razorpay_order_id is required' });
    return;
  }

  try {
    const existingPayment = await queryPostgresSingle<{
      id: string;
      user_id: string;
      order_id: string;
      amount: number;
      currency: string;
      status: string;
      payment_id: string | null;
    }>(
      'SELECT id, user_id, order_id, amount, currency, status, payment_id FROM payments WHERE order_id = $1',
      [razorpay_order_id]
    );

    if (!existingPayment) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }

    if (existingPayment.user_id !== userId && !['admin', 'super_admin'].includes(req.user?.role || '')) {
      res.status(403).json({ error: 'Forbidden: You do not own this order' });
      return;
    }

    if (existingPayment.status === 'paid') {
      res.status(200).json({ status: 'paid', refunded: false, message: 'Payment was already settled cleanly' });
      return;
    }

    const result = await autoRefundIfCapturedAtGateway({
      paymentRow: existingPayment,
      gatewayPaymentId: razorpay_payment_id || existingPayment.payment_id || null,
      reason: error_description || 'auto_refund_failed_checkout_payment',
      errorCode: error_code || 'PAYMENT_FAILED',
      errorDescription: error_description || 'Checkout reported payment failure',
    });

    res.status(200).json({
      status: result.refunded ? 'refunded' : 'failed',
      refunded: result.refunded,
      voided_authorization: result.voidedAuthorization,
      refund_id: result.refundId || null,
      message: result.refunded
        ? 'Payment failed, but your bank account was debited. An automatic refund has been initiated.'
        : error_description || 'Payment failed and was not captured.',
    });
  } catch (err: any) {
    console.error('[Report Payment Failure] Error:', err);
    res.status(500).json({ error: 'Failed to process payment failure reconciliation' });
  }
}

/**
 * POST /api/reconcile-payment
 * Reconciles an order after modal dismissal or network interruption during verify-payment:
 * - If Razorpay shows a valid captured payment for a pending order, credits wallet cleanly.
 * - If only authorized (abandoned checkout), leaves uncaptured and marks failed so hold is released.
 */
async function handleReconcilePayment(req: AuthenticatedRequest, res: Response): Promise<void> {
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const { razorpay_order_id } = req.body || {};
  if (!razorpay_order_id) {
    res.status(400).json({ error: 'razorpay_order_id is required' });
    return;
  }

  try {
    const existingPayment = await queryPostgresSingle<{
      id: string;
      user_id: string;
      order_id: string;
      amount: number;
      base_amount: number | null;
      gst_amount: number | null;
      currency: string;
      status: string;
      payment_id: string | null;
    }>(
      'SELECT id, user_id, order_id, amount, base_amount, gst_amount, currency, status, payment_id FROM payments WHERE order_id = $1',
      [razorpay_order_id]
    );

    if (!existingPayment) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }

    if (existingPayment.user_id !== userId && !['admin', 'super_admin'].includes(req.user?.role || '')) {
      res.status(403).json({ error: 'Forbidden: You do not own this order' });
      return;
    }

    if (existingPayment.status === 'paid') {
      res.status(200).json({
        status: 'paid',
        settled: true,
        order_id: existingPayment.order_id,
        payment_id: existingPayment.payment_id,
      });
      return;
    }

    if (existingPayment.status === 'failed' || existingPayment.status === 'refunded') {
      const refundCheck = await autoRefundIfCapturedAtGateway({
        paymentRow: existingPayment,
        reason: 'auto_refund_failed_order_reconcile',
      });
      res.status(200).json({
        status: refundCheck.refunded ? 'refunded' : existingPayment.status,
        settled: false,
        refunded: refundCheck.refunded,
        refund_id: refundCheck.refundId || null,
      });
      return;
    }

    const captured = await findCapturedPaymentForOrder(existingPayment.order_id);
    if (captured) {
      const recClient = await pgPool.connect();
      try {
        await recClient.query('BEGIN');
        const lockedRec = await recClient.query<{
          id: string;
          status: string;
          user_id: string;
          amount: number;
          base_amount: number | null;
          gst_amount: number | null;
          purpose: string | null;
          muhurat_order_id: string | null;
          currency: string;
        }>(
          'SELECT id, status, user_id, amount, base_amount, gst_amount, purpose, muhurat_order_id, currency FROM payments WHERE id = $1 FOR UPDATE',
          [existingPayment.id]
        );
        const recRow = lockedRec.rows[0];
        if (recRow && recRow.status === 'pending') {
          await recClient.query(
            `UPDATE payments
             SET payment_id = $1, status = 'paid', gateway_status = 'captured', updated_at = NOW()
             WHERE id = $2`,
            [captured.id, recRow.id]
          );
          const totalPaidAmount = Number(recRow.amount);
          const creditAmount = Number(recRow.base_amount ?? totalPaidAmount);
          const gstAmount = Number(recRow.gst_amount ?? 0);
          const pPurpose = String(recRow.purpose || '').trim().toLowerCase();

          if (pPurpose === 'muhurat_booking' && recRow.muhurat_order_id) {
            await recClient.query(
              `UPDATE muhurat_orders
               SET payment_status = 'paid', status = 'confirmed', payment_id = $1,
                   razorpay_order_id = $2, razorpay_payment_id = $3, paid_at = NOW(), updated_at = NOW()
               WHERE id = $4`,
              [recRow.id, existingPayment.order_id, captured.id, recRow.muhurat_order_id]
            );
            await recordWalletRechargeInvoiceWithClient(recClient, {
              paymentId: recRow.id,
              userId: recRow.user_id,
              baseAmount: totalPaidAmount,
              gstAmount: 0,
              totalAmount: totalPaidAmount,
              currency: recRow.currency || 'INR',
              referenceType: 'muhurat',
            });
          } else {
            await WalletService.creditWalletWithClient(
              recClient,
              recRow.user_id,
              creditAmount,
              'wallet_recharge',
              recRow.id,
              formatWalletCreditDescription(creditAmount, gstAmount, totalPaidAmount, captured.id)
            );
            if (gstAmount > 0 || isWalletRechargePurpose(pPurpose)) {
              await recordWalletRechargeInvoiceWithClient(recClient, {
                paymentId: recRow.id,
                userId: recRow.user_id,
                baseAmount: creditAmount,
                gstAmount,
                totalAmount: totalPaidAmount,
                currency: recRow.currency || 'INR',
                referenceType: 'recharge',
              });
            }
          }
        }
        await recClient.query('COMMIT');
      } catch (recErr) {
        await recClient.query('ROLLBACK').catch(() => {});
        throw recErr;
      } finally {
        recClient.release();
      }

      res.status(200).json({
        status: 'paid',
        settled: true,
        order_id: existingPayment.order_id,
        payment_id: captured.id,
      });
      return;
    }

    res.status(200).json({
      status: existingPayment.status,
      settled: false,
      refunded: false,
    });
  } catch (err: any) {
    console.error('[Reconcile Payment] Error:', err);
    res.status(500).json({ error: 'Failed to reconcile payment status' });
  }
}

// Support both /api-prefixed and root-relative paths for flexible mounting
// All endpoints are strictly authenticated
router.post('/create-order', authenticate, handleCreateOrder);
router.post('/api/create-order', authenticate, handleCreateOrder);

router.post('/verify-payment', authenticate, handleVerifyPayment);
router.post('/api/verify-payment', authenticate, handleVerifyPayment);

router.post('/report-payment-failure', authenticate, handleReportPaymentFailure);
router.post('/api/report-payment-failure', authenticate, handleReportPaymentFailure);

router.post('/reconcile-payment', authenticate, handleReconcilePayment);
router.post('/api/reconcile-payment', authenticate, handleReconcilePayment);

router.get('/order-status/:order_id', authenticate, handleOrderStatus);
router.get('/api/order-status/:order_id', authenticate, handleOrderStatus);

export default router;

