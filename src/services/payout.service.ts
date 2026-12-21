import crypto from 'crypto';
import { pgPool, queryPostgres } from '../config/db.js';

export class PayoutService {
  /**
   * Request payout with exclusive row lock and double-entry vendor wallet ledger entry
   */
  static async requestPayout(providerId: string, amount: number, payoutAccountId?: string, idempotencyKey?: string): Promise<any> {
    if (!amount || amount <= 0) {
      throw new Error('Valid payout amount is required');
    }

    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');

      const earningsRes = await client.query(
        'SELECT available_balance, pending_payout_amount FROM provider_earnings WHERE provider_id = $1 FOR UPDATE',
        [providerId]
      );

      const available = earningsRes.rows[0] ? Number(earningsRes.rows[0].available_balance) : 0;
      const pending = earningsRes.rows[0] ? Number(earningsRes.rows[0].pending_payout_amount || 0) : 0;
      if (available < amount) {
        throw new Error(`Insufficient available balance: ₹${available.toFixed(2)} available, ₹${amount} requested`);
      }

      const newAvailable = Math.round((available - amount) * 100) / 100;
      const newPending = Math.round((pending + amount) * 100) / 100;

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
        [providerId, payoutAccountId || null, amount, txUid, idempotencyKey || null]
      );

      const payoutRequest = payoutRes.rows[0];
      await client.query(
        `INSERT INTO provider_wallet_transactions (
           transaction_uid, provider_id, amount, type, balance_after, pending_after,
           reference_type, reference_id, description, created_at
         ) VALUES ($1, $2, $3, 'withdrawal_reserve', $4, $5, 'payout_request', $6, 'Withdrawal requested', NOW())`,
        [`WDRSV-${txUid}`, providerId, amount, newAvailable, newPending, payoutRequest.id]
      );

      await client.query('COMMIT');
      return payoutRequest;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Admin process payout
   */
  static async processPayout(
    payoutRequestId: string,
    adminId: string,
    action: 'APPROVE' | 'PROCESSING' | 'REJECT' | 'FAIL' | 'COMPLETE',
    notes?: string,
    bankReference?: string
  ): Promise<void> {
    await queryPostgres(
      'SELECT process_payout_approval($1, $2, $3, $4, $5)',
      [payoutRequestId, adminId, action, notes || null, bankReference || null]
    );
  }
}
