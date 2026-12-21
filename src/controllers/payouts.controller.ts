import { Response } from 'express';
import crypto from 'crypto';
import { pgPool, queryPostgres, queryPostgresSingle } from '../config/db.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import {
  decryptBankAccountNumber,
  encryptBankAccountNumber,
  getLast4Digits,
  maskBankAccountNumber,
  maskSensitiveIdentifier,
} from '../utils/bank-encryption.js';
import {
  validateBankAccountInputs,
  verifyBankAccountWithRazorpay,
} from '../services/bank-verification.service.js';

export function serializeMaskedPayoutAccount(row: any) {
  if (!row) return null;
  const plain = row.account_number_encrypted
    ? decryptBankAccountNumber(row.account_number_encrypted)
    : row.account_number;
  const maskedAcc =
    maskBankAccountNumber(plain, row.account_number_masked) ||
    (row.account_number_last4 ? `••••${row.account_number_last4}` : null);
  const verificationStatus =
    row.verification_status || (row.is_verified ? 'verified' : 'verification_pending');

  return {
    id: row.id,
    provider_id: row.provider_id,
    account_type: row.account_type,
    account_holder_name: row.account_holder_name,
    bank_name: row.bank_name || null,
    account_number_masked: maskedAcc,
    account_number_last4: row.account_number_last4 || getLast4Digits(plain),
    ifsc_code: row.ifsc_code || null,
    upi_id: row.upi_id ? maskSensitiveIdentifier(row.upi_id, 6) : null,
    is_verified: Boolean(row.is_verified && verificationStatus === 'verified'),
    verification_status: verificationStatus,
    verification_provider: row.verification_provider || null,
    razorpay_fund_account_id: row.razorpay_fund_account_id || null,
    razorpay_validation_id: row.razorpay_validation_id || null,
    failure_reason: row.failure_reason || null,
    verified_at: row.verified_at || null,
    is_primary: Boolean(row.is_primary),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class PayoutsController {
  static async requestPayout(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const providerId = req.user?.userId;
      if (!providerId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      const rawAmount = Number(req.body?.amount);
      const payoutAccountId = req.body?.payoutAccountId || req.body?.accountId || null;
      const idempotencyKey =
        typeof req.body?.idempotencyKey === 'string' && req.body.idempotencyKey.trim()
          ? req.body.idempotencyKey.trim()
          : null;
      const minWithdrawal = Number(process.env.MIN_WITHDRAWAL_AMOUNT || 100);

      if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
        res.status(400).json({ success: false, error: 'Valid payout amount is required' });
        return;
      }
      const amount = Math.round(rawAmount * 100) / 100;
      if (amount < minWithdrawal) {
        res.status(400).json({
          success: false,
          error: `Minimum withdrawal amount is ₹${minWithdrawal}`,
        });
        return;
      }

      if (idempotencyKey) {
        const existingIdem = await queryPostgresSingle(
          'SELECT * FROM payout_requests WHERE provider_id = $1 AND idempotency_key = $2',
          [providerId, idempotencyKey]
        );
        if (existingIdem) {
          res.status(200).json({
            success: true,
            message: 'Payout request already submitted',
            data: existingIdem,
          });
          return;
        }
      }

      const client = await pgPool.connect();
      try {
        await client.query('BEGIN');

        // Verify ownership and verification status of payout account
        let selectedAccountRes;
        if (payoutAccountId) {
          selectedAccountRes = await client.query(
            'SELECT * FROM payout_accounts WHERE id = $1 AND provider_id = $2 FOR UPDATE',
            [payoutAccountId, providerId]
          );
          if (selectedAccountRes.rows.length === 0) {
            await client.query('ROLLBACK');
            res.status(403).json({
              success: false,
              error: 'Unauthorized: Payout account does not exist or does not belong to your profile',
            });
            return;
          }
        } else {
          selectedAccountRes = await client.query(
            `SELECT * FROM payout_accounts
             WHERE provider_id = $1
             ORDER BY is_verified DESC, is_primary DESC, created_at DESC
             LIMIT 1 FOR UPDATE`,
            [providerId]
          );
          if (selectedAccountRes.rows.length === 0) {
            await client.query('ROLLBACK');
            res.status(400).json({
              success: false,
              error: 'No bank account connected. Please connect and verify your bank account before requesting a withdrawal.',
            });
            return;
          }
        }

        const payoutAccount = selectedAccountRes.rows[0];
        const accStatus = payoutAccount.verification_status || (payoutAccount.is_verified ? 'verified' : 'verification_pending');
        if (!payoutAccount.is_verified || accStatus !== 'verified') {
          await client.query('ROLLBACK');
          res.status(400).json({
            success: false,
            error:
              accStatus === 'verification_failed'
                ? 'Selected bank account failed verification. Please retry verification before withdrawing.'
                : 'Selected bank account is still pending verification before withdrawals can be processed.',
          });
          return;
        }

        // Prevent duplicate simultaneous in-flight payout requests of exact same amount within 60s
        const recentDup = await client.query(
          `SELECT id FROM payout_requests
           WHERE provider_id = $1
             AND amount = $2
             AND status IN ('REQUESTED', 'UNDER_REVIEW')
             AND created_at > NOW() - INTERVAL '60 seconds'
           LIMIT 1`,
          [providerId, amount]
        );
        if (recentDup.rows.length > 0) {
          await client.query('ROLLBACK');
          res.status(409).json({
            success: false,
            error: 'A matching withdrawal request was just submitted. Please wait before retrying.',
          });
          return;
        }

        // Exclusive row lock on provider_earnings
        const earningsRes = await client.query(
          'SELECT * FROM provider_earnings WHERE provider_id = $1 FOR UPDATE',
          [providerId]
        );

        const available = earningsRes.rows[0] ? Number(earningsRes.rows[0].available_balance) : 0;
        const currentPending = earningsRes.rows[0] ? Number(earningsRes.rows[0].pending_payout_amount || 0) : 0;
        if (available < amount) {
          await client.query('ROLLBACK');
          res.status(400).json({
            success: false,
            error: `Insufficient withdrawable balance: ₹${available.toFixed(2)} available, ₹${amount.toFixed(2)} requested`,
          });
          return;
        }

        const newAvailable = Math.round((available - amount) * 100) / 100;
        const newPending = Math.round((currentPending + amount) * 100) / 100;

        await client.query(
          `UPDATE provider_earnings
           SET available_balance = $1,
               pending_payout_amount = $2,
               updated_at = NOW()
           WHERE provider_id = $3`,
          [newAvailable, newPending, providerId]
        );

        const txUid = `WD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        const payoutRes = await client.query(
          `INSERT INTO payout_requests (provider_id, payout_account_id, amount, status, transaction_uid, idempotency_key)
           VALUES ($1, $2, $3, 'REQUESTED', $4, $5)
           RETURNING *`,
          [providerId, payoutAccount.id, amount, txUid, idempotencyKey]
        );

        const payoutRow = payoutRes.rows[0];
        await client.query(
          `INSERT INTO provider_wallet_transactions (
             transaction_uid, provider_id, amount, type, balance_after, pending_after,
             reference_type, reference_id, description, created_at
           ) VALUES ($1, $2, $3, 'withdrawal_reserve', $4, $5, 'payout_request', $6, $7, NOW())`,
          [
            `WDRSV-${txUid}`,
            providerId,
            amount,
            newAvailable,
            newPending,
            payoutRow.id,
            `Withdrawal requested (${payoutAccount.account_number_masked || payoutAccount.ifsc_code || 'Bank'})`,
          ]
        );

        await client.query('COMMIT');

        res.status(201).json({
          success: true,
          message: 'Withdrawal request submitted and reserved from available balance',
          data: payoutRow,
        });
      } catch (txErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listAccounts(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const providerId = req.user?.userId;
      const accounts = await queryPostgres(
        'SELECT * FROM payout_accounts WHERE provider_id = $1 ORDER BY is_primary DESC, created_at DESC',
        [providerId]
      );
      const masked = (accounts || []).map(serializeMaskedPayoutAccount);
      const overallStatus =
        masked.length === 0
          ? 'not_connected'
          : masked.some((a: any) => a.verification_status === 'verified')
          ? 'verified'
          : masked.some((a: any) => a.verification_status === 'verification_pending')
          ? 'verification_pending'
          : 'verification_failed';

      res.status(200).json({
        success: true,
        status: overallStatus,
        data: masked,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async addAccount(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const providerId = req.user?.userId;
      if (!providerId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      const {
        accountType = 'bank_account',
        accountHolderName,
        bankName,
        accountNumber,
        ifscCode,
        upiId,
        isPrimary = true,
      } = req.body || {};

      if (!['bank_account', 'upi'].includes(accountType)) {
        res.status(400).json({ success: false, error: 'accountType must be bank_account or upi' });
        return;
      }

      const validation = validateBankAccountInputs({
        accountType,
        accountHolderName,
        accountNumber,
        ifscCode,
        upiId,
      });

      if (!validation.valid) {
        res.status(400).json({ success: false, error: validation.error });
        return;
      }

      const userRow = await queryPostgresSingle<{ email: string | null; phone: string | null }>(
        'SELECT email, phone FROM users WHERE id = $1',
        [providerId]
      );

      // Validate IFSC & verify via official Razorpay APIs (never simulates/fakes verified)
      const rzpVerification = await verifyBankAccountWithRazorpay({
        providerId,
        accountType,
        accountHolderName: String(accountHolderName).trim(),
        accountNumber: validation.normalizedAccount,
        ifscCode: validation.normalizedIfsc,
        bankName: bankName ? String(bankName).trim() : undefined,
        upiId: validation.normalizedUpi,
        email: userRow?.email,
        phone: userRow?.phone,
      });

      const resolvedBankName = rzpVerification.bankName || (bankName ? String(bankName).trim() : null);
      const last4 = validation.normalizedAccount ? getLast4Digits(validation.normalizedAccount) : null;
      const masked = validation.normalizedAccount ? maskBankAccountNumber(validation.normalizedAccount) : null;
      const encrypted = validation.normalizedAccount ? encryptBankAccountNumber(validation.normalizedAccount) : null;

      if (isPrimary) {
        await queryPostgres('UPDATE payout_accounts SET is_primary = false WHERE provider_id = $1', [providerId]);
      }

      const account = await queryPostgresSingle(
        `INSERT INTO payout_accounts (
           provider_id, account_type, account_holder_name, bank_name,
           account_number, account_number_encrypted, account_number_masked, account_number_last4,
           ifsc_code, upi_id, is_primary, is_verified,
           verification_status, verification_provider,
           razorpay_contact_id, razorpay_fund_account_id, razorpay_validation_id,
           failure_reason, verified_at, last_verification_attempt_at
         )
         VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10, $11, $12,
           $13, $14,
           $15, $16, $17,
           $18, CASE WHEN $12::boolean THEN NOW() ELSE NULL END, NOW()
         )
         RETURNING *`,
        [
          providerId,
          accountType,
          String(accountHolderName).trim(),
          resolvedBankName,
          masked, // never store raw plaintext number in legacy account_number when encrypted column is populated
          encrypted,
          masked,
          last4,
          validation.normalizedIfsc || null,
          validation.normalizedUpi || null,
          Boolean(isPrimary),
          rzpVerification.isVerified,
          rzpVerification.status,
          rzpVerification.verificationProvider,
          rzpVerification.razorpayContactId || null,
          rzpVerification.razorpayFundAccountId || null,
          rzpVerification.razorpayValidationId || null,
          rzpVerification.failureReason || null,
        ]
      );

      const serialized = serializeMaskedPayoutAccount(account);
      res.status(201).json({
        success: true,
        message:
          rzpVerification.status === 'verified'
            ? 'Bank account connected and verified via Razorpay'
            : rzpVerification.status === 'verification_failed'
            ? 'Bank account saved, but verification failed. Please review details and retry.'
            : 'Bank account connected and IFSC verified. Account verification is pending.',
        data: serialized,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async retryVerifyAccount(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const providerId = req.user?.userId;
      const { id } = req.params;

      const existing = await queryPostgresSingle(
        'SELECT * FROM payout_accounts WHERE id = $1 AND provider_id = $2',
        [id, providerId]
      );
      if (!existing) {
        res.status(404).json({ success: false, error: 'Payout account not found' });
        return;
      }

      const plainAcc = existing.account_number_encrypted
        ? decryptBankAccountNumber(existing.account_number_encrypted)
        : existing.account_number;
      const userRow = await queryPostgresSingle<{ email: string | null; phone: string | null }>(
        'SELECT email, phone FROM users WHERE id = $1',
        [providerId]
      );

      const rzpVerification = await verifyBankAccountWithRazorpay({
        providerId: providerId!,
        accountType: existing.account_type,
        accountHolderName: existing.account_holder_name,
        accountNumber: plainAcc || undefined,
        ifscCode: existing.ifsc_code || undefined,
        bankName: existing.bank_name || undefined,
        upiId: existing.upi_id || undefined,
        email: userRow?.email,
        phone: userRow?.phone,
        existingContactId: existing.razorpay_contact_id,
        existingFundAccountId: existing.razorpay_fund_account_id,
      });

      const updated = await queryPostgresSingle(
        `UPDATE payout_accounts
         SET bank_name = COALESCE($1, bank_name),
             is_verified = $2,
             verification_status = $3,
             verification_provider = $4,
             razorpay_contact_id = COALESCE($5, razorpay_contact_id),
             razorpay_fund_account_id = COALESCE($6, razorpay_fund_account_id),
             razorpay_validation_id = COALESCE($7, razorpay_validation_id),
             failure_reason = $8,
             verified_at = CASE WHEN $2::boolean THEN COALESCE(verified_at, NOW()) ELSE NULL END,
             last_verification_attempt_at = NOW(),
             updated_at = NOW()
         WHERE id = $9 AND provider_id = $10
         RETURNING *`,
        [
          rzpVerification.bankName || null,
          rzpVerification.isVerified,
          rzpVerification.status,
          rzpVerification.verificationProvider,
          rzpVerification.razorpayContactId || null,
          rzpVerification.razorpayFundAccountId || null,
          rzpVerification.razorpayValidationId || null,
          rzpVerification.failureReason || null,
          id,
          providerId,
        ]
      );

      res.status(200).json({
        success: true,
        message:
          rzpVerification.status === 'verified'
            ? 'Bank account verified successfully'
            : rzpVerification.status === 'verification_failed'
            ? `Verification failed: ${rzpVerification.failureReason}`
            : 'Bank verification re-checked and remains pending verification.',
        data: serializeMaskedPayoutAccount(updated),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async processPayout(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const adminId = req.user?.userId;
      const { payoutRequestId, action, notes, bankReference } = req.body;

      if (!payoutRequestId || !action) {
        res.status(400).json({
          success: false,
          error: 'Payout request ID and action (APPROVE/PROCESSING/COMPLETE/FAIL/REJECT) are required',
        });
        return;
      }

      await queryPostgres(
        'SELECT process_payout_approval($1, $2, $3, $4, $5)',
        [payoutRequestId, adminId, String(action).toUpperCase(), notes || null, bankReference || null]
      );

      const updated = await queryPostgresSingle('SELECT * FROM payout_requests WHERE id = $1', [payoutRequestId]);
      res.status(200).json({ success: true, message: `Payout request updated successfully`, data: updated });
    } catch (err) {
      res.status(400).json({ success: false, error: (err as Error).message });
    }
  }
}
