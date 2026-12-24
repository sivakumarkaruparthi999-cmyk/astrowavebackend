import { Response } from 'express';
import crypto from 'crypto';
import { pgPool, queryPostgres, queryPostgresSingle } from '../config/db.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { disconnectUserSockets, getSocketServer } from '../websocket/socket.server.js';
import { StorageService } from '../services/storage.service.js';
import { WalletService } from '../services/wallet.service.js';
import { PaymentsService } from '../services/payments.service.js';
import { getPlatformBillingConfig, updatePlatformBillingConfig } from '../services/platform-config.service.js';
import { computeMuhuratRevenueSplit, MuhuratWorkflowService } from '../services/muhurat-workflow.service.js';
import {
  getLast4Digits,
  maskBankAccountNumber,
  maskSensitiveIdentifier,
} from '../utils/bank-encryption.js';
import { serializeMaskedPayoutAccount } from './payouts.controller.js';

export class AdminController {
  static async getDashboardStats(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      // 1. Auto-settle & cleanup stale consultations left in REQUESTED/ACCEPTED/ACTIVE for > 1 hour
      const staleActive = await queryPostgres<{ id: string; elapsed_secs: number }>(
        `SELECT id,
                GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - astrologer_joined_at)))::int) AS elapsed_secs
         FROM consultations
         WHERE state = 'ACTIVE'
           AND astrologer_joined_at IS NOT NULL
           AND created_at < NOW() - INTERVAL '1 hour'
         LIMIT 25`
      ).catch(() => []);

      for (const sc of staleActive || []) {
        await queryPostgres(
          `SELECT settle_consultation_billing_atomic($1, $2, 75.00, $3)`,
          [sc.id, sc.elapsed_secs || 0, `stale_cleanup_${sc.id}`]
        ).catch(() => {});
      }

      await queryPostgres(`
        UPDATE consultations
        SET state = CASE WHEN state = 'REQUESTED' THEN 'CANCELLED' ELSE 'ENDED' END,
            updated_at = NOW()
        WHERE state IN ('REQUESTED', 'ACCEPTED', 'ACTIVE')
          AND created_at < NOW() - INTERVAL '1 hour'
      `).catch(() => {});

      // 2. Customers metrics (excluding soft-deleted)
      const totalUsers = await queryPostgresSingle(
        "SELECT COUNT(*) AS count FROM users WHERE role = 'customer' AND status != 'deleted'"
      );
      const newUsersThisWeek = await queryPostgresSingle(
        "SELECT COUNT(*) AS count FROM users WHERE role = 'customer' AND status != 'deleted' AND created_at >= NOW() - INTERVAL '7 days'"
      );

      // 3. Astrologers metrics (must be active profile, excluding soft-deleted)
      const activeAstrologers = await queryPostgresSingle(`
        SELECT COUNT(*) AS count
        FROM users u
        JOIN astrologer_profiles ap ON u.id = ap.id
        WHERE u.status != 'deleted' AND ap.is_verified = true
      `);
      const pendingAstrologers = await queryPostgresSingle(`
        SELECT COUNT(*) AS count
        FROM users u
        JOIN astrologer_profiles ap ON u.id = ap.id
        WHERE u.status != 'deleted' AND ap.is_verified = false
      `);
      const totalAstrologers = await queryPostgresSingle(`
        SELECT COUNT(*) AS count
        FROM users u
        JOIN astrologer_profiles ap ON u.id = ap.id
        WHERE u.status != 'deleted'
      `);

      // 4. Truly live consultations (running right now within last 1 hour)
      const activeConsultations = await queryPostgresSingle(
        "SELECT COUNT(*) AS count FROM consultations WHERE state IN ('REQUESTED', 'ACCEPTED', 'ACTIVE') AND created_at >= NOW() - INTERVAL '1 hour'"
      );

      // 5. Financials: gross consultations volume + platform commission
      const consultRevenue = await queryPostgresSingle(`
        SELECT COALESCE(SUM(total_amount), 0) AS gross_revenue,
               COALESCE(SUM(platform_fee), 0) AS platform_commission
        FROM consultations
        WHERE state = 'ENDED'
      `);
      const paymentRevenue = await queryPostgresSingle(
        `SELECT COALESCE(SUM(amount), 0) AS revenue,
                COALESCE(SUM(COALESCE(base_amount, amount)), 0) AS base_revenue,
                COALESCE(SUM(COALESCE(gst_amount, 0)), 0) AS gst_collected
         FROM payments WHERE status = 'paid'`
      );
      const payoutStats = await queryPostgresSingle(
        `SELECT COUNT(*) FILTER (WHERE status IN ('REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'PROCESSING'))::int AS pending_count,
                COALESCE(SUM(amount) FILTER (WHERE status IN ('REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'PROCESSING')), 0) AS pending_amount
         FROM payout_requests`
      ).catch(() => ({ pending_count: 0, pending_amount: 0 }));
      const muhuratStats = await queryPostgresSingle(
        `SELECT COUNT(*) FILTER (WHERE payment_status = 'paid')::int AS paid_count,
                COALESCE(SUM(amount) FILTER (WHERE payment_status = 'paid'), 0) AS paid_amount,
                COALESCE(SUM(CASE WHEN vendor_commission > 0 THEN vendor_commission ELSE ROUND((amount * 0.50)::numeric, 2) END) FILTER (WHERE payment_status = 'paid'), 0) AS vendor_commission_total,
                COALESCE(SUM(CASE WHEN platform_commission > 0 THEN platform_commission ELSE ROUND((amount - ROUND((amount * 0.50)::numeric, 2))::numeric, 2) END) FILTER (WHERE payment_status = 'paid'), 0) AS platform_commission_total
         FROM muhurat_orders`
      ).catch(() => ({ paid_count: 0, paid_amount: 0, vendor_commission_total: 0, platform_commission_total: 0 }));

      const grossRevenue = Math.max(
        Number(consultRevenue?.gross_revenue || 0),
        Number(paymentRevenue?.revenue || 0)
      );
      const muhuratPlatformRevenue = Number(muhuratStats?.platform_commission_total || 0);
      const muhuratVendorCommission = Number(muhuratStats?.vendor_commission_total || 0);
      const platformEarnings = Number(consultRevenue?.platform_commission || 0) + muhuratPlatformRevenue;

      // 6. Real 7-day revenue trend from actual completed consultations
      const revenueTrend = await queryPostgres(`
        SELECT
          TO_CHAR(d.day, 'Dy') AS name,
          TO_CHAR(d.day, 'DD Mon') AS label,
          COALESCE(SUM(c.total_amount), 0)::float AS total,
          COALESCE(SUM(c.platform_fee), 0)::float AS commission
        FROM (
          SELECT generate_series(
            DATE_TRUNC('day', NOW() - INTERVAL '6 days'),
            DATE_TRUNC('day', NOW()),
            INTERVAL '1 day'
          ) AS day
        ) d
        LEFT JOIN consultations c ON DATE_TRUNC('day', c.created_at) = d.day AND c.state = 'ENDED'
        GROUP BY d.day
        ORDER BY d.day ASC
      `).catch(() => []);

      // 7. Recent users
      const recentUsers = await queryPostgres(`
        SELECT u.id, u.email, u.phone, u.role, u.status, u.created_at, p.full_name, p.avatar_url
        FROM users u
        LEFT JOIN profiles p ON u.id = p.id
        WHERE u.status != 'deleted'
        ORDER BY u.created_at DESC
        LIMIT 8
      `);

      // 8. Recent consultations with complete details
      const recentConsultations = await queryPostgres(`
        SELECT c.*, cp.full_name AS customer_name, ap.display_name AS astrologer_name
        FROM consultations c
        LEFT JOIN profiles cp ON c.user_id = cp.id
        LEFT JOIN astrologer_profiles ap ON c.astrologer_id = ap.id
        ORDER BY c.created_at DESC
        LIMIT 8
      `);

      res.status(200).json({
        success: true,
        data: {
          totalUsers: Number(totalUsers?.count || 0),
          newUsersThisWeek: Number(newUsersThisWeek?.count || 0),
          activeAstrologers: Number(activeAstrologers?.count || 0),
          pendingAstrologers: Number(pendingAstrologers?.count || 0),
          totalAstrologers: Number(totalAstrologers?.count || 0),
          activeConsultations: Number(activeConsultations?.count || 0),
          totalRevenue: grossRevenue,
          platformEarnings,
          totalGstCollected: Number(paymentRevenue?.gst_collected || 0),
          totalBaseRecharges: Number(paymentRevenue?.base_revenue || 0),
          pendingWithdrawalsCount: Number(payoutStats?.pending_count || 0),
          pendingWithdrawalsAmount: Number(payoutStats?.pending_amount || 0),
          paidMuhuratCount: Number(muhuratStats?.paid_count || 0),
          paidMuhuratAmount: Number(muhuratStats?.paid_amount || 0),
          muhuratPlatformRevenue,
          muhuratVendorCommission,
          revenueTrend: revenueTrend || [],
          recentUsers: recentUsers || [],
          recentConsultations: recentConsultations || [],
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listUsers(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { role, status, search, limit = 100 } = req.query;
      let sql = `
        SELECT u.id, u.email, u.phone, u.role, u.status, u.is_verified, u.created_at,
               p.full_name, p.avatar_url, p.gender, p.bio,
               w.balance AS wallet_balance
        FROM users u
        LEFT JOIN profiles p ON u.id = p.id
        LEFT JOIN wallets w ON u.id = w.user_id
        WHERE 1=1
      `;
      const params: any[] = [];

      if (role) {
        params.push(role);
        sql += ` AND u.role = $${params.length}`;
      }
      if (status) {
        params.push(status);
        sql += ` AND u.status = $${params.length}`;
      }
      if (search) {
        params.push(`%${search}%`);
        sql += ` AND (p.full_name ILIKE $${params.length} OR u.email ILIKE $${params.length} OR u.phone ILIKE $${params.length})`;
      }

      const safeLimit = Math.min(Math.max(1, parseInt(limit as string, 10) || 50), 100);
      const safeOffset = Math.max(0, parseInt(req.query.offset as string, 10) || 0);

      sql += ` ORDER BY u.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
      params.push(safeLimit, safeOffset);

      const users = await queryPostgres(sql, params);
      res.status(200).json({ success: true, data: users || [] });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async updateUserStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const callerRole = req.user?.role;
      const { id } = req.params;
      const { status, role } = req.body;

      // Check existing user role
      const targetUser = await queryPostgresSingle('SELECT id, role FROM users WHERE id = $1', [id]);
      if (!targetUser) {
        res.status(404).json({ success: false, error: 'User not found' });
        return;
      }

      // Vertical privilege escalation defense: only super_admin can modify super_admin or assign admin/super_admin roles
      if (targetUser.role === 'super_admin' && callerRole !== 'super_admin') {
        res.status(403).json({ success: false, error: 'Only super_admin can modify super_admin accounts' });
        return;
      }

      if (role && (role === 'super_admin' || role === 'admin') && callerRole !== 'super_admin') {
        res.status(403).json({ success: false, error: 'Only super_admin can assign administrative roles' });
        return;
      }

      await queryPostgres(
        `UPDATE users
         SET status = COALESCE($1, status),
             role = COALESCE($2, role),
             updated_at = NOW()
         WHERE id = $3`,
        [status || null, role || null, id]
      );

      // Cascading session invalidation: if user is blocked or suspended, immediately revoke refresh tokens & disconnect active sockets
      if (status === 'blocked' || status === 'suspended') {
        await queryPostgres(
          `UPDATE refresh_tokens
           SET revoked = true, revoked_at = NOW()
           WHERE user_id = $1 AND revoked = false`,
          [id]
        );
        disconnectUserSockets(id);
      }

      const updated = await queryPostgresSingle('SELECT id, email, phone, role, status FROM users WHERE id = $1', [id]);

      // Audit log (sanitized, no sensitive credentials)
      await queryPostgres(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
         VALUES ($1, 'admin_update_user', 'user', $2, $3)`,
        [req.user?.userId, id, JSON.stringify({ status, role, updatedByRole: callerRole })]
      );

      res.status(200).json({ success: true, message: 'User updated successfully', data: updated });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listAstrologers(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const astrologers = await queryPostgres(`
        SELECT u.id, u.email, u.phone, u.status, ap.display_name, ap.bio, ap.experience_years,
               ap.hourly_rate, ap.per_minute_rate, ap.call_per_minute_rate, ap.is_muhurat_eligible,
               ap.is_chat_enabled, ap.is_call_enabled,
               ap.is_verified, ap.verification_status,
               ap.is_online, ap.is_busy, ap.rating, ap.total_reviews, ap.total_consultations,
               ap.languages, ap.specializations, p.avatar_url, ap.created_at,
               app.aadhaar_number, app.pan_number,
               app.documents AS application_documents,
               app.document_names AS application_document_names,
               app.certificates AS application_certificates,
               app.certificate_names AS application_certificate_names,
               app.agreement_accepted, app.agreement_date, app.agreement_place,
               app.agreement_signature, app.agreement_signed_at,
               pa.id AS payout_account_id,
               pa.verification_status AS bank_verification_status,
               pa.is_verified AS bank_is_verified,
               pa.failure_reason AS bank_failure_reason,
               pa.verification_provider AS bank_verification_provider,
               COALESCE(pa.bank_name, app.bank_name) AS bank_name,
               COALESCE(pa.account_holder_name, app.account_holder_name) AS account_holder_name,
               COALESCE(pa.account_number_masked, pa.account_number, app.account_number) AS raw_account_number,
               pa.account_number_last4,
               COALESCE(pa.ifsc_code, app.ifsc_code) AS ifsc_code,
               COALESCE(pa.upi_id, app.upi_id) AS raw_upi_id,
               GREATEST(
                 COALESCE(pe.total_earned, 0),
                 COALESCE((SELECT SUM(c.astrologer_earnings) FROM consultations c WHERE c.astrologer_id = u.id AND c.state = 'ENDED'), 0)
               ) AS total_earnings,
               COALESCE(pe.available_balance, 0) AS available_balance,
               COALESCE(pe.withdrawn_amount, 0) AS withdrawn_amount,
               COALESCE(pe.pending_payout_amount, 0) AS pending_payout_amount,
               COALESCE((SELECT SUM(pr.amount) FROM payout_requests pr WHERE pr.provider_id = u.id AND pr.status IN ('FAILED', 'REJECTED')), 0) AS failed_withdrawals,
               COALESCE((SELECT SUM(c.platform_fee) FROM consultations c WHERE c.astrologer_id = u.id AND c.state = 'ENDED'), 0) AS platform_commission,
               COALESCE((SELECT SUM(c.total_amount) FROM consultations c WHERE c.astrologer_id = u.id AND c.state = 'ENDED'), 0) AS gross_revenue
        FROM users u
        JOIN astrologer_profiles ap ON u.id = ap.id
        LEFT JOIN profiles p ON u.id = p.id
        LEFT JOIN provider_earnings pe ON u.id = pe.provider_id
        LEFT JOIN LATERAL (
          SELECT aadhaar_number, pan_number, documents, document_names, certificates, certificate_names,
                 bank_name, account_holder_name, account_number, ifsc_code, upi_id,
                 agreement_accepted, agreement_date, agreement_place, agreement_signature, agreement_signed_at
          FROM astrologer_applications
          WHERE user_id = u.id
          ORDER BY created_at DESC
          LIMIT 1
        ) app ON true
        LEFT JOIN LATERAL (
          SELECT id, bank_name, account_holder_name, account_number, account_number_masked, account_number_last4,
                 ifsc_code, upi_id, is_verified, verification_status, verification_provider, failure_reason
          FROM payout_accounts
          WHERE provider_id = u.id
          ORDER BY is_primary DESC, created_at DESC
          LIMIT 1
        ) pa ON true
        WHERE u.status != 'deleted'
        ORDER BY ap.is_verified ASC, ap.created_at DESC
      `);

      const sanitized = (astrologers || []).map((row: any) => {
        const maskedAcc =
          maskBankAccountNumber(row.raw_account_number) ||
          (row.account_number_last4 ? `••••${row.account_number_last4}` : null);
        const bankStatus = row.payout_account_id
          ? row.bank_verification_status || (row.bank_is_verified ? 'verified' : 'verification_pending')
          : row.raw_account_number
          ? 'verification_pending'
          : 'not_connected';

        const { raw_account_number, raw_upi_id, aadhaar_number, pan_number, ...rest } = row;
        return {
          ...rest,
          account_number_masked: maskedAcc,
          account_number_last4: row.account_number_last4 || getLast4Digits(raw_account_number),
          upi_id_masked: raw_upi_id ? maskSensitiveIdentifier(raw_upi_id, 6) : null,
          aadhaar_masked: maskSensitiveIdentifier(aadhaar_number, 4),
          pan_masked: maskSensitiveIdentifier(pan_number, 4),
          bank_verification_status: bankStatus,
          bank_is_verified: Boolean(row.bank_is_verified && bankStatus === 'verified'),
        };
      });

      res.status(200).json({ success: true, data: sanitized });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async deleteAstrologer(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      await queryPostgres(
        `UPDATE users SET status = 'deleted', updated_at = NOW() WHERE id = $1`,
        [id]
      );
      await queryPostgres(
        `UPDATE astrologer_profiles SET is_online = false, is_verified = false, verification_status = 'rejected' WHERE id = $1`,
        [id]
      );
      res.status(200).json({ success: true, message: 'Astrologer profile deleted successfully' });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async clearTestAstrologers(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      await queryPostgres(`
        UPDATE users
        SET status = 'deleted', updated_at = NOW()
        WHERE role = 'astrologer' AND (
          phone LIKE '+91980000%' OR 
          phone IN ('+916301524134', '+917799666023') OR
          email LIKE '%@astrowave.it.com' OR
          email LIKE '%@astro.com' OR
          email LIKE '%@astrotalk.com'
        )
      `);
      await queryPostgres(`
        UPDATE astrologer_profiles ap
        SET is_online = false, is_verified = false
        FROM users u
        WHERE ap.id = u.id AND u.status = 'deleted'
      `);
      res.status(200).json({ success: true, message: 'All test astrologer data removed successfully' });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async getAstrologerEarnings(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const earnings = await queryPostgresSingle(
        'SELECT * FROM provider_earnings WHERE provider_id = $1',
        [id]
      );
      const consults = await queryPostgres(
        `SELECT COALESCE(SUM(astrologer_earnings), 0) AS consult_earnings,
                COALESCE(SUM(platform_fee), 0) AS consult_platform_fee,
                COALESCE(SUM(total_amount), 0) AS consult_gross
         FROM consultations
         WHERE astrologer_id = $1 AND state = 'ENDED'`,
        [id]
      );
      const totalEarned = Math.max(
        Number(earnings?.total_earned || 0),
        Number(consults?.[0]?.consult_earnings || 0)
      );

      res.status(200).json({
        success: true,
        data: {
          total_earnings: totalEarned,
          available_balance: Number(earnings?.available_balance ?? 0),
          withdrawn_amount: Number(earnings?.withdrawn_amount ?? 0),
          pending_payout_amount: Number(earnings?.pending_payout_amount ?? 0),
          platform_commission: Number(consults?.[0]?.consult_platform_fee || 0),
          gross_revenue: Number(consults?.[0]?.consult_gross || 0),
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async markPayoutDone(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const adminId = req.user?.userId;
      const { amount, bankReference, notes } = req.body;

      const client = await pgPool.connect();
      try {
        await client.query('BEGIN');

        // Check or create provider_earnings
        const earningsRes = await client.query(
          'SELECT * FROM provider_earnings WHERE provider_id = $1 FOR UPDATE',
          [id]
        );

        let currentEarnings = earningsRes.rows[0];
        if (!currentEarnings) {
          const consultsSum = await client.query(
            "SELECT COALESCE(SUM(astrologer_earnings), 0) AS total FROM consultations WHERE astrologer_id = $1 AND state = 'ENDED'",
            [id]
          );
          const earned = Number(consultsSum.rows[0]?.total || 0);
          const insertRes = await client.query(
            `INSERT INTO provider_earnings (provider_id, total_earned, available_balance, withdrawn_amount, pending_payout_amount)
             VALUES ($1, $2, $2, 0, 0)
             RETURNING *`,
            [id, earned]
          );
          currentEarnings = insertRes.rows[0];
        }

        const currentAvailable = Number(currentEarnings.available_balance || 0);
        const payoutAmount = amount && Number(amount) > 0 ? Number(amount) : currentAvailable;

        if (payoutAmount <= 0) {
          await client.query('ROLLBACK');
          res.status(400).json({ success: false, error: 'No balance available to payout' });
          return;
        }

        const actualDeduct = Math.min(payoutAmount, currentAvailable);

        const updateRes = await client.query(
          `UPDATE provider_earnings
           SET available_balance = GREATEST(0, available_balance - $1),
               withdrawn_amount = withdrawn_amount + $1,
               updated_at = NOW()
           WHERE provider_id = $2
           RETURNING *`,
          [actualDeduct, id]
        );

        const txUid = `WD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        const bankRef = bankReference || `ADMIN_PAYOUT_${Date.now()}`;
        const prRes = await client.query(
          `INSERT INTO payout_requests (
             provider_id, amount, status, admin_notes, bank_reference_id,
             completed_at, processed_by, transaction_uid
           )
           VALUES ($1, $2, 'COMPLETED', $3, $4, NOW(), $5, $6)
           RETURNING id`,
          [id, actualDeduct, notes || 'Admin marked payout as done', bankRef, adminId, txUid]
        );

        await client.query(
          `INSERT INTO provider_wallet_transactions (
             transaction_uid, provider_id, amount, type, balance_after, pending_after,
             reference_type, reference_id, description, created_at
           ) VALUES ($1, $2, $3, 'withdrawal_completed', $4, $5, 'payout_request', $6, $7, NOW())`,
          [
            `WDC-${txUid}`,
            id,
            actualDeduct,
            Number(updateRes.rows[0]?.available_balance || 0),
            Number(updateRes.rows[0]?.pending_payout_amount || 0),
            prRes.rows[0]?.id || null,
            notes || `Admin direct payout (${bankRef})`,
          ]
        );

        // Audit log
        await client.query(
          `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
           VALUES ($1, 'admin_payout_done', 'provider_earnings', $2, $3)`,
          [adminId, id, JSON.stringify({ amount: actualDeduct, bankReference, previousBalance: currentAvailable })]
        );

        await client.query('COMMIT');

        res.status(200).json({
          success: true,
          message: `Payout of ₹${actualDeduct.toFixed(2)} marked as done successfully`,
          data: updateRes.rows[0],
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

  static async verifyAstrologer(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const {
        isVerified,
        status,
        chatRate,
        callRate,
        perMinuteRate,
        isMuhuratEligible,
        isChatEnabled,
        isCallEnabled,
        isOnline,
        avatarUrl,
        profilePhoto,
        removePhoto,
        displayName,
        bio,
        experienceYears,
      } = req.body;

      const hasVerificationChange = isVerified !== undefined || status !== undefined;
      const verifiedBool = hasVerificationChange
        ? isVerified !== undefined
          ? Boolean(isVerified)
          : status === 'approved'
        : null;
      const statusParam = status !== undefined ? status : isVerified !== undefined ? (Boolean(isVerified) ? 'approved' : 'pending') : null;

      // Process uploaded avatar photo if provided, or remove photo if requested
      let resolvedPhoto: string | null | undefined = avatarUrl ?? profilePhoto;
      let finalAvatarUrl: string | null | undefined = undefined;

      if (removePhoto === true) {
        await queryPostgres(
          `INSERT INTO profiles (id, avatar_url, updated_at)
           VALUES ($1, NULL, NOW())
           ON CONFLICT (id) DO UPDATE SET avatar_url = NULL, updated_at = NOW()`,
          [id]
        );
        await queryPostgres(
          `UPDATE astrologer_applications
           SET profile_photo = NULL, updated_at = NOW()
           WHERE user_id = $1`,
          [id]
        );
        finalAvatarUrl = null;
      } else if (resolvedPhoto && typeof resolvedPhoto === 'string') {
        if (resolvedPhoto.startsWith('data:image/')) {
          const extMatch = resolvedPhoto.match(/^data:image\/(\w+);base64,/);
          const ext = extMatch ? `.${extMatch[1] === 'jpeg' ? 'jpg' : extMatch[1]}` : '.jpg';
          const filename = `astro_admin_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`;
          resolvedPhoto = await StorageService.saveBase64File('avatars', filename, resolvedPhoto);
        }
        finalAvatarUrl = resolvedPhoto;

        await queryPostgres(
          `INSERT INTO profiles (id, avatar_url, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (id) DO UPDATE SET avatar_url = EXCLUDED.avatar_url, updated_at = NOW()`,
          [id, resolvedPhoto]
        );
        await queryPostgres(
          `UPDATE astrologer_applications
           SET profile_photo = $1, updated_at = NOW()
           WHERE user_id = $2`,
          [resolvedPhoto, id]
        );
      }

      const chatPrice = chatRate !== undefined && chatRate !== null && chatRate !== '' ? Number(chatRate) : (perMinuteRate !== undefined && perMinuteRate !== null && perMinuteRate !== '' ? Number(perMinuteRate) : null);
      const callPrice = callRate !== undefined && callRate !== null && callRate !== '' ? Number(callRate) : null;
      const muhuratBool = isMuhuratEligible !== undefined ? Boolean(isMuhuratEligible) : null;
      const chatBool = isChatEnabled !== undefined ? Boolean(isChatEnabled) : null;
      const callBool = isCallEnabled !== undefined ? Boolean(isCallEnabled) : null;
      const expNum = experienceYears !== undefined && experienceYears !== null && experienceYears !== '' ? Number(experienceYears) : null;
      const onlineBool =
        isOnline !== undefined
          ? Boolean(isOnline)
          : verifiedBool !== null
          ? verifiedBool
          : null;

      await queryPostgres(
        `UPDATE astrologer_profiles
         SET is_verified = COALESCE($1, is_verified),
             verification_status = COALESCE($2, verification_status),
             per_minute_rate = COALESCE($4, per_minute_rate),
             call_per_minute_rate = COALESCE($5, call_per_minute_rate),
             is_muhurat_eligible = COALESCE($6, is_muhurat_eligible),
             is_chat_enabled = COALESCE($7, is_chat_enabled),
             is_call_enabled = COALESCE($8, is_call_enabled),
             display_name = COALESCE($9, display_name),
             bio = COALESCE($10, bio),
             experience_years = COALESCE($11, experience_years),
             is_online = COALESCE($12, is_online),
             is_busy = CASE WHEN $12 = false THEN false ELSE is_busy END,
             availability_state = CASE
               WHEN $12 = true THEN CASE WHEN is_busy THEN 'BUSY' ELSE 'ONLINE' END
               WHEN $12 = false THEN 'OFFLINE'
               ELSE availability_state
             END,
             last_heartbeat_at = CASE WHEN $12 = true THEN NULL ELSE last_heartbeat_at END,
             active_socket_count = CASE WHEN $12 = false THEN 0 ELSE active_socket_count END,
             updated_at = NOW()
         WHERE id = $3`,
        [verifiedBool, statusParam, id, chatPrice, callPrice, muhuratBool, chatBool, callBool, displayName ?? null, bio ?? null, expNum, onlineBool]
      );

      if (onlineBool !== null) {
        const io = getSocketServer();
        if (io) {
          io.emit('astrologer_presence_changed', {
            astrologerId: id,
            isOnline: onlineBool,
            availabilityState: onlineBool ? 'ONLINE' : 'OFFLINE',
          });
          io.emit('astrologer_status_changed', {
            astrologerId: id,
            isOnline: onlineBool,
            ...(onlineBool === false ? { isBusy: false, activeConsultationType: null } : {}),
            availabilityState: onlineBool ? 'ONLINE' : 'OFFLINE',
          });
        }
      }

      if (displayName) {
        await queryPostgres(
          `INSERT INTO profiles (id, full_name, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (id) DO UPDATE SET full_name = COALESCE(EXCLUDED.full_name, profiles.full_name), updated_at = NOW()`,
          [id, displayName]
        );
        await queryPostgres(
          `UPDATE astrologer_applications SET display_name = $1, updated_at = NOW() WHERE user_id = $2`,
          [displayName, id]
        );
      }

      if (bio !== undefined || expNum !== null) {
        await queryPostgres(
          `UPDATE astrologer_applications
           SET bio = COALESCE($1, bio),
               years_of_experience = COALESCE($2, years_of_experience),
               updated_at = NOW()
           WHERE user_id = $3`,
          [bio ?? null, expNum, id]
        );
      }

      if (verifiedBool !== null) {
        await queryPostgres(
          `UPDATE users
           SET is_verified = $1, updated_at = NOW()
           WHERE id = $2`,
          [verifiedBool, id]
        );
      }

      // Audit log
      await queryPostgres(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
         VALUES ($1, 'admin_verify_astrologer', 'astrologer_profile', $2, $3)`,
        [req.user?.userId, id, JSON.stringify({ isVerified: verifiedBool, status: statusParam, chatPrice, callPrice, isMuhuratEligible: muhuratBool, isChatEnabled: chatBool, isCallEnabled: callBool, isOnline: onlineBool, updatedPhoto: finalAvatarUrl !== undefined, displayName, experienceYears: expNum })]
      );

      const io = getSocketServer();
      if (io && onlineBool !== null) {
        io.emit('astrologer_presence_changed', { astrologerId: id, isOnline: onlineBool });
        io.emit('astrologer_status_changed', { astrologerId: id, isOnline: onlineBool });
      }

      // If approved or verified, send notification to the astrologer
      if (verifiedBool === true) {
        try {
          const notifTitle = 'Profile Verified! 🎉';
          const notifBody = 'Congratulations! Your AstroWave Astrologer profile has been verified by Admin. You are now active and visible to seekers.';
          await queryPostgres(
            `INSERT INTO notifications (user_id, title, body, type, channel, data)
             VALUES ($1, $2, $3, 'astrologer_approved', 'in_app', $4)`,
            [id, notifTitle, notifBody, JSON.stringify({ verifiedAt: new Date().toISOString(), link: '/profile' })]
          );

          if (io) {
            const notifPayload = {
              id: `verif_${id}_${Date.now()}`,
              userId: id,
              title: notifTitle,
              message: notifBody,
              body: notifBody,
              type: 'astrologer_approved',
              link: '/profile',
              verifiedAt: new Date().toISOString(),
            };
            io.to(`user_${id}`).emit('notification', notifPayload);
            io.to(`user_${id}`).emit('astrologer_approved', notifPayload);
            io.emit('astrologer_status_changed', { userId: id, astrologerId: id, status: 'APPROVED', isVerified: true, isOnline: onlineBool ?? true });
          }
        } catch (notifErr) {
          console.warn('[AdminController] Failed to dispatch astrologer verification notification:', notifErr);
        }
      }

      res.status(200).json({
        success: true,
        message: 'Astrologer profile and settings updated',
        data: {
          id,
          ...(onlineBool !== null ? { isOnline: onlineBool } : {}),
          ...(finalAvatarUrl !== undefined ? { avatarUrl: finalAvatarUrl } : {}),
          ...(displayName ? { displayName } : {}),
          ...(bio !== undefined ? { bio } : {}),
          ...(expNum !== null ? { experienceYears: expNum } : {}),
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listAuditLogs(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const logs = await queryPostgres(
        `SELECT a.*, u.email AS user_email, u.role AS user_role
         FROM audit_logs a
         LEFT JOIN users u ON a.user_id = u.id
         ORDER BY a.created_at DESC
         LIMIT 100`
      );
      res.status(200).json({ success: true, data: logs || [] });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async broadcastNotification(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { title, body, targetRole = 'customer' } = req.body;

      if (!title || !body) {
        res.status(400).json({ success: false, error: 'Title and body are required' });
        return;
      }

      await queryPostgres(
        `INSERT INTO notifications (user_id, title, body, type)
         SELECT id, $1, $2, 'admin_broadcast'
         FROM users
         WHERE role::text = $3 OR $3 = 'all'`,
        [title, body, targetRole]
      );

      res.status(200).json({ success: true, message: 'Broadcast notification sent' });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async getAdminNotifications(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      // 1. New & Pending Astrologer Verification Applications (Primary Priority)
      const pendingApplications = await queryPostgres(`
        SELECT a.id, a.application_id, a.full_name, a.display_name, a.phone, a.email, a.status, a.submitted_at
        FROM astrologer_applications a
        WHERE a.status IN ('SUBMITTED', 'UNDER_REVIEW')
        ORDER BY a.submitted_at DESC
        LIMIT 15
      `).catch(() => []);

      const appNotifications = (pendingApplications || []).map((app: any) => ({
        id: `app-${app.id}`,
        title: 'New Astrologer Application',
        message: `${app.display_name} (${app.full_name}, ${app.phone}) applied for astrologer verification [${app.application_id}].`,
        type: 'astrologer_application',
        entityId: app.id,
        link: '/astrologers/verification',
        isRead: app.status === 'UNDER_REVIEW',
        createdAt: app.submitted_at,
      }));

      // 2. Active / Requested Consultations
      const recentConsultations = await queryPostgres(`
        SELECT c.id, c.type, c.state, c.created_at,
               p.full_name AS customer_name,
               ap.display_name AS astrologer_name
        FROM consultations c
        LEFT JOIN profiles p ON c.user_id = p.id
        LEFT JOIN astrologer_profiles ap ON c.astrologer_id = ap.id
        WHERE c.state IN ('REQUESTED', 'ACCEPTED', 'ACTIVE')
        ORDER BY c.created_at DESC
        LIMIT 10
      `).catch(() => []);

      const consultationNotifs = (recentConsultations || []).map((c: any) => ({
        id: `cons-${c.id}`,
        title: `Live Consultation: ${c.type.toUpperCase()}`,
        message: `${c.customer_name || 'Seeker'} connected with ${c.astrologer_name || 'Astrologer'}.`,
        type: 'consultation',
        link: '/consultations',
        isRead: false,
        createdAt: c.created_at,
      }));

      // 3. Customer Enquiries
      const recentEnquiries = await queryPostgres(`
        SELECT id, name, email, subject, message, created_at
        FROM contact_enquiries
        ORDER BY created_at DESC
        LIMIT 5
      `).catch(() => []);

      const enquiryNotifs = (recentEnquiries || []).map((e: any) => ({
        id: `enq-${e.id}`,
        title: 'New Customer Enquiry',
        message: `${e.name}: ${e.subject || (e.message ? e.message.substring(0, 80) : 'General query')}`,
        type: 'enquiry',
        link: '/enquiries',
        isRead: false,
        createdAt: e.created_at,
      }));

      // 4. Notifications table entries
      const systemNotifs = await queryPostgres(`
        SELECT n.id, n.title, n.body, n.type, n.is_read, n.created_at, n.data
        FROM notifications n
        WHERE n.type IN ('admin_broadcast', 'astrologer_application', 'kyc_pending', 'payout_request', 'system_alert')
           OR n.user_id = $1
        ORDER BY n.created_at DESC
        LIMIT 25
      `, [req.user?.userId]).catch(() => []);

      const systemMapped = (systemNotifs || []).map((n: any) => {
        const link = n.data?.link || (n.type === 'astrologer_application' ? '/astrologers/verification' : n.type === 'kyc' ? '/astrologers' : '/dashboard');
        return {
          id: String(n.id),
          title: n.title,
          message: n.body,
          type: n.type,
          link,
          isRead: Boolean(n.is_read),
          createdAt: n.created_at,
        };
      });

      // Combine, deduplicate by ID, and sort by createdAt desc
      const combinedMap = new Map<string, any>();
      [...appNotifications, ...systemMapped, ...consultationNotifs, ...enquiryNotifs].forEach((item) => {
        if (!combinedMap.has(item.id)) {
          combinedMap.set(item.id, item);
        }
      });

      const allNotifications = Array.from(combinedMap.values()).sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );

      res.status(200).json({
        success: true,
        data: allNotifications,
        unreadCount: allNotifications.filter(n => !n.isRead).length,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async creditUserWallet(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { amount, description } = req.body;

      const user = await queryPostgresSingle('SELECT id, email FROM users WHERE id = $1', [id]);
      if (!user) {
        res.status(404).json({ success: false, error: 'User not found' });
        return;
      }

      const creditAmount = Number(amount);
      if (isNaN(creditAmount) || creditAmount <= 0 || creditAmount > 100000) {
        res.status(400).json({ success: false, error: 'Amount must be between ₹1 and ₹1,00,000' });
        return;
      }

      const refId = crypto.randomUUID();
      const note = (description && String(description).trim()) || `Admin wallet credit of ₹${creditAmount.toFixed(2)}`;
      const result = await WalletService.creditWallet(id, creditAmount, 'admin_credit', refId, note);

      await queryPostgres(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
         VALUES ($1, 'admin_credit_wallet', 'wallet', $2, $3)`,
        [req.user?.userId, id, JSON.stringify({ amount: creditAmount, newBalance: result.balance, description: note, targetEmail: user.email })]
      );

      res.status(200).json({
        success: true,
        message: `Added ₹${creditAmount.toFixed(2)} to ${user.email || 'user'} wallet`,
        data: {
          userId: id,
          balance: result.balance,
          transactionId: result.transactionId,
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listRecharges(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string, 10) || 100));
      const offset = Math.max(0, parseInt(req.query.offset as string, 10) || 0);
      const statusFilter = typeof req.query.status === 'string' && req.query.status.trim() && req.query.status !== 'all'
        ? req.query.status.trim()
        : null;
      const purposeFilter = typeof req.query.purpose === 'string' && req.query.purpose.trim() && req.query.purpose !== 'all'
        ? req.query.purpose.trim()
        : null;
      const reconciliationFilter = typeof req.query.filter === 'string' ? req.query.filter.trim() : 'all';

      const params: any[] = [];
      const conditions: string[] = [];
      if (statusFilter) {
        params.push(statusFilter);
        conditions.push(`p.status::text = $${params.length}`);
      }
      if (purposeFilter) {
        params.push(purposeFilter);
        conditions.push(`COALESCE(p.purpose, 'wallet_topup') = $${params.length}`);
      }
      if (reconciliationFilter === 'uncredited_success') {
        conditions.push(`(p.status = 'paid' OR p.lifecycle_status = 'SUCCESS') AND COALESCE(p.wallet_credited, false) = false AND COALESCE(p.purpose, 'wallet_topup') IN ('wallet_recharge', 'wallet_topup')`);
      } else if (reconciliationFilter === 'duplicates') {
        conditions.push(`p.duplicate_of_payment_id IS NOT NULL`);
      } else if (reconciliationFilter === 'failed') {
        conditions.push(`(p.status = 'failed' OR p.lifecycle_status = 'FAILED')`);
      } else if (reconciliationFilter === 'refunded') {
        conditions.push(`(p.status = 'refunded' OR p.lifecycle_status IN ('REFUND_PENDING', 'REFUNDED'))`);
      } else if (reconciliationFilter === 'reconciliation_required') {
        conditions.push(`p.lifecycle_status = 'RECONCILIATION_REQUIRED'`);
      }
      const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      params.push(limit, offset);
      const rows = await queryPostgres(
        `SELECT p.id, p.user_id, p.order_id, p.payment_id, p.amount,
                COALESCE(p.base_amount, p.amount) AS base_amount,
                COALESCE(p.gst_amount, 0) AS gst_amount,
                COALESCE(p.purpose, 'wallet_topup') AS purpose,
                p.package_id, p.muhurat_order_id,
                p.currency, p.status, p.lifecycle_status, p.gateway, p.gateway_status,
                p.wallet_credited, p.wallet_credited_at, p.credited_amount,
                p.duplicate_of_payment_id, p.reconciliation_reason, p.reconciled_at,
                p.description, p.created_at, p.updated_at,
                u.email AS customer_email, u.phone AS customer_phone,
                pr.full_name AS customer_name,
                inv.invoice_number,
                rf.refund_status, rf.gateway_refund_id
         FROM payments p
         LEFT JOIN users u ON u.id = p.user_id
         LEFT JOIN profiles pr ON pr.id = p.user_id
         LEFT JOIN invoices inv ON inv.reference_id = p.id AND inv.reference_type IN ('recharge', 'muhurat')
         LEFT JOIN LATERAL (
           SELECT status AS refund_status, gateway_refund_id
           FROM refunds r
           WHERE r.payment_id = p.id
           ORDER BY r.created_at DESC
           LIMIT 1
         ) rf ON true
         ${whereSql}
         ORDER BY p.created_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      );

      const summary = await queryPostgresSingle(
        `SELECT
           COUNT(*)::int AS total_count,
           COUNT(*) FILTER (WHERE status = 'paid')::int AS paid_count,
           COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
           COUNT(*) FILTER (WHERE status IN ('failed', 'refunded'))::int AS failed_or_refunded_count,
           COUNT(*) FILTER (WHERE (status = 'paid' OR lifecycle_status = 'SUCCESS') AND COALESCE(wallet_credited, false) = false AND COALESCE(purpose, 'wallet_topup') IN ('wallet_recharge', 'wallet_topup'))::int AS uncredited_success_count,
           COUNT(*) FILTER (WHERE duplicate_of_payment_id IS NOT NULL)::int AS duplicate_count,
           COUNT(*) FILTER (WHERE lifecycle_status = 'RECONCILIATION_REQUIRED')::int AS reconciliation_required_count,
           COALESCE(SUM(COALESCE(base_amount, amount)) FILTER (WHERE status = 'paid'), 0) AS total_base_amount,
           COALESCE(SUM(COALESCE(gst_amount, 0)) FILTER (WHERE status = 'paid'), 0) AS total_gst_amount,
           COALESCE(SUM(amount) FILTER (WHERE status = 'paid'), 0) AS total_gross_amount
         FROM payments`
      );

      res.status(200).json({
        success: true,
        data: (rows || []).map((r: any) => ({
          ...r,
          amount: Number(r.amount),
          base_amount: Number(r.base_amount),
          gst_amount: Number(r.gst_amount),
          wallet_credited: Boolean(r.wallet_credited),
        })),
        summary: {
          totalCount: Number(summary?.total_count || 0),
          paidCount: Number(summary?.paid_count || 0),
          pendingCount: Number(summary?.pending_count || 0),
          failedOrRefundedCount: Number(summary?.failed_or_refunded_count || 0),
          uncreditedSuccessCount: Number(summary?.uncredited_success_count || 0),
          duplicateCount: Number(summary?.duplicate_count || 0),
          reconciliationRequiredCount: Number(summary?.reconciliation_required_count || 0),
          totalBaseAmount: Number(summary?.total_base_amount || 0),
          totalGstAmount: Number(summary?.total_gst_amount || 0),
          totalGrossAmount: Number(summary?.total_gross_amount || 0),
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async reconcilePayment(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const result = await PaymentsService.reconcileOrder(id, req.user!.userId, req.user?.role);
      res.status(200).json({
        success: true,
        message: result.message || 'Payment reconciliation completed',
        data: result,
      });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Reconciliation failed' });
    }
  }

  static async refundPayment(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { amount, reason, idempotencyKey } = req.body || {};
      const result = await PaymentsService.processRefund({
        paymentId: id,
        amount: amount !== undefined ? Number(amount) : undefined,
        reason: String(reason || 'Admin initiated refund').trim(),
        processedBy: req.user?.userId,
        idempotencyKey: idempotencyKey || `adm_ref_${id}_${Date.now()}`,
      });
      res.status(200).json({
        success: true,
        message: 'Refund processed successfully',
        data: result,
      });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Refund failed' });
    }
  }

  static async listConsultations(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string, 10) || 100));
      const [rows, failedCalls, missedCalls, vendorAvailability, callbackRequests] = await Promise.all([
        queryPostgres(
          `SELECT c.*,
                  cp.full_name AS customer_name, u.phone AS customer_phone,
                  ap.display_name AS astrologer_name
           FROM consultations c
           LEFT JOIN users u ON u.id = c.user_id
           LEFT JOIN profiles cp ON cp.id = c.user_id
           LEFT JOIN astrologer_profiles ap ON ap.id = c.astrologer_id
           ORDER BY c.created_at DESC
           LIMIT $1`,
          [limit]
        ),
        queryPostgres(
          `SELECT c.*, cp.full_name AS customer_name, u.phone AS customer_phone, ap.display_name AS astrologer_name
           FROM consultations c
           LEFT JOIN users u ON u.id = c.user_id
           LEFT JOIN profiles cp ON cp.id = c.user_id
           LEFT JOIN astrologer_profiles ap ON ap.id = c.astrologer_id
           WHERE c.call_failure_reason IS NOT NULL
           ORDER BY COALESCE(c.missed_at, c.created_at) DESC
           LIMIT 100`
        ).catch(() => []),
        queryPostgres(
          `SELECT c.*, cp.full_name AS customer_name, u.phone AS customer_phone, ap.display_name AS astrologer_name
           FROM consultations c
           LEFT JOIN users u ON u.id = c.user_id
           LEFT JOIN profiles cp ON cp.id = c.user_id
           LEFT JOIN astrologer_profiles ap ON ap.id = c.astrologer_id
           WHERE c.missed_at IS NOT NULL OR c.call_failure_reason = 'NO_ANSWER_TIMEOUT'
           ORDER BY COALESCE(c.missed_at, c.created_at) DESC
           LIMIT 100`
        ).catch(() => []),
        queryPostgres(
          `SELECT u.id, ap.display_name, u.phone, u.email,
                  ap.is_online, ap.is_busy, ap.availability_state,
                  ap.last_heartbeat_at, ap.active_socket_count,
                  ap.is_call_enabled, ap.is_chat_enabled
           FROM users u
           JOIN astrologer_profiles ap ON ap.id = u.id
           WHERE u.role = 'astrologer' AND u.status = 'active'
           ORDER BY ap.is_online DESC, ap.last_heartbeat_at DESC NULLS LAST`
        ).catch(() => []),
        queryPostgres(
          `SELECT cr.*, cr.channel AS consultation_type,
                  cp.full_name AS customer_name, cp.full_name AS profile_name,
                  u.phone AS customer_phone, u.phone AS user_phone,
                  ap.display_name AS astrologer_name
           FROM callback_requests cr
           LEFT JOIN users u ON u.id = cr.user_id
           LEFT JOIN profiles cp ON cp.id = cr.user_id
           LEFT JOIN astrologer_profiles ap ON ap.id = cr.astrologer_id
           ORDER BY cr.created_at DESC
           LIMIT 100`
        ).catch(() => []),
      ]);

      res.status(200).json({
        success: true,
        data: rows || [],
        monitoring: {
          failedCalls: failedCalls || [],
          missedCalls: missedCalls || [],
          vendorAvailability: vendorAvailability || [],
          callbackRequests: callbackRequests || [],
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listMuhuratServices(_req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const rows = await queryPostgres(
        'SELECT * FROM muhurat_services ORDER BY display_order ASC, name ASC'
      );
      res.status(200).json({
        success: true,
        data: (rows || []).map((r: any) => ({ ...r, fixed_price: Number(r.fixed_price) })),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async updateMuhuratService(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { fixedPrice, name, teluguName, description, isActive } = req.body || {};

      const targetSvc = await queryPostgresSingle('SELECT id, slug FROM muhurat_services WHERE id = $1', [id]);
      if (targetSvc?.slug === 'marriage' && isActive === true) {
        res.status(400).json({ success: false, error: 'Marriage Muhurat has been permanently discontinued for new bookings.' });
        return;
      }

      if (fixedPrice !== undefined && (isNaN(Number(fixedPrice)) || Number(fixedPrice) <= 0)) {
        res.status(400).json({ success: false, error: 'fixedPrice must be a positive number' });
        return;
      }

      const updated = await queryPostgresSingle(
        `UPDATE muhurat_services
         SET fixed_price = COALESCE($1, fixed_price),
             name = COALESCE($2, name),
             telugu_name = COALESCE($3, telugu_name),
             description = COALESCE($4, description),
             is_active = COALESCE($5, is_active),
             updated_at = NOW()
         WHERE id = $6
         RETURNING *`,
        [
          fixedPrice !== undefined ? Number(fixedPrice) : null,
          name || null,
          teluguName || null,
          description !== undefined ? description : null,
          typeof isActive === 'boolean' ? isActive : null,
          id,
        ]
      );

      if (!updated) {
        res.status(404).json({ success: false, error: 'Muhurat service not found' });
        return;
      }

      res.status(200).json({ success: true, data: { ...updated, fixed_price: Number(updated.fixed_price) } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listMuhuratBookings(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string, 10) || 100));
      const rows = await queryPostgres(
        `SELECT mo.*,
                ms.name AS service_name,
                ms.telugu_name AS service_telugu_name,
                ms.fixed_price AS service_fixed_price,
                ms.icon AS service_icon,
                COALESCE(mo.customer_name, p.full_name) AS customer_display_name,
                COALESCE(mo.customer_phone, u.phone) AS customer_contact_phone,
                COALESCE(mo.customer_email, u.email) AS customer_contact_email,
                ap.display_name AS astrologer_name,
                c.state AS linked_consultation_state,
                COALESCE(c.included_duration_seconds, 300) AS included_duration_seconds,
                COALESCE(c.consumed_duration_seconds, mo.consultation_duration_seconds, 0) AS consumed_duration_seconds
         FROM muhurat_orders mo
         LEFT JOIN muhurat_services ms ON ms.id = mo.service_id OR ms.slug = mo.event_type
         LEFT JOIN users u ON u.id = mo.user_id
         LEFT JOIN profiles p ON p.id = mo.user_id
         LEFT JOIN astrologer_profiles ap ON ap.id = mo.astrologer_id
         LEFT JOIN consultations c ON c.id = mo.consultation_id
         ORDER BY mo.created_at DESC
         LIMIT $1`,
        [limit]
      );

      res.status(200).json({
        success: true,
        data: (rows || []).map((r: any) => {
          const split = computeMuhuratRevenueSplit(Number(r.amount));
          return {
            ...r,
            amount: Number(r.amount),
            vendor_commission: Number(r.vendor_commission || (r.payment_status === 'paid' ? split.vendorCommission : 0)),
            platform_commission: Number(r.platform_commission || (r.payment_status === 'paid' ? split.platformCommission : 0)),
            included_duration_seconds: Number(r.included_duration_seconds || 300),
            consumed_duration_seconds: Number(r.consumed_duration_seconds || 0),
            telugu_name: r.telugu_name || r.service_telugu_name || null,
          };
        }),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async updateMuhuratBooking(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { status, astrologerId, reportUrl, notes } = req.body || {};

      const existing = await queryPostgresSingle('SELECT * FROM muhurat_orders WHERE id = $1', [id]);
      if (!existing) {
        res.status(404).json({ success: false, error: 'Muhurat booking not found' });
        return;
      }

      const VALID_STATUSES = [
        'PAYMENT_PENDING',
        'CONFIRMED',
        'ASSIGNED',
        'ACCEPTED',
        'REJECTED',
        'IN_PROGRESS',
        'COMPLETED',
        'CANCELLED',
      ];
      let nextStatus = status ? String(status).trim().toUpperCase() : null;
      if (nextStatus && !VALID_STATUSES.includes(nextStatus)) {
        res.status(400).json({ success: false, error: `Invalid Muhurat booking status: ${status}` });
        return;
      }

      const targetAstrologerId =
        astrologerId !== undefined ? (astrologerId ? String(astrologerId).trim() : null) : existing.astrologer_id;
      const isAstroChanging = astrologerId !== undefined && targetAstrologerId !== existing.astrologer_id;

      if (targetAstrologerId && !nextStatus) {
        nextStatus = 'ASSIGNED';
      }

      const nextAssignmentMode = isAstroChanging
        ? targetAstrologerId
          ? existing.astrologer_id
            ? 'ADMIN_REASSIGNED'
            : 'ADMIN_ASSIGNED'
          : 'UNASSIGNED'
        : existing.assignment_mode || (targetAstrologerId ? 'ADMIN_ASSIGNED' : 'UNASSIGNED');

      const updated = await queryPostgresSingle(
        `UPDATE muhurat_orders
         SET status = COALESCE($1::text, status),
             astrologer_id = $2::uuid,
             assignment_mode = $3::text,
             assigned_by = CASE WHEN $4::boolean AND $2::uuid IS NOT NULL THEN $5::uuid ELSE assigned_by END,
             assigned_at = CASE WHEN $4::boolean AND $2::uuid IS NOT NULL THEN NOW() ELSE assigned_at END,
             vendor_rejection_reason = CASE WHEN $4::boolean AND $2::uuid IS NOT NULL THEN NULL ELSE vendor_rejection_reason END,
             report_url = COALESCE($6::text, report_url),
             notes = COALESCE($7::text, notes),
             updated_at = NOW()
         WHERE id = $8::uuid
         RETURNING *`,
        [
          nextStatus,
          targetAstrologerId || null,
          nextAssignmentMode,
          isAstroChanging,
          req.user?.userId || null,
          reportUrl || null,
          notes !== undefined ? notes : null,
          id,
        ]
      );

      await queryPostgres(
        `INSERT INTO muhurat_booking_history (
           order_id, previous_status, new_status, previous_astrologer_id, new_astrologer_id, actor_id, actor_role, notes
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          id,
          existing.status,
          updated.status,
          existing.astrologer_id || null,
          targetAstrologerId || null,
          req.user?.userId || null,
          req.user?.role || 'admin',
          isAstroChanging
            ? targetAstrologerId
              ? `${existing.astrologer_id ? 'Reassigned' : 'Assigned'} by admin`
              : 'Unassigned by admin'
            : `Updated status to ${updated.status}`,
        ]
      ).catch(() => {});

      const io = getSocketServer();
      if (updated.payment_status === 'paid' && targetAstrologerId) {
        await MuhuratWorkflowService.ensureIncludedConsultation(id).catch((err) => {
          console.warn('[Admin.updateMuhuratBooking] ensureIncludedConsultation warning:', err);
        });
      }
      if (String(updated.status).toUpperCase() === 'COMPLETED' && updated.payment_status === 'paid' && targetAstrologerId) {
        await MuhuratWorkflowService.creditMuhuratCommissionAtomic(id).catch((err) => {
          console.warn('[Admin.updateMuhuratBooking] creditMuhuratCommissionAtomic warning:', err);
        });
      }
      if (isAstroChanging && targetAstrologerId && updated.payment_status === 'paid') {
        await queryPostgres(
          `INSERT INTO notifications (user_id, title, body, type, data)
           VALUES ($1, $2, $3, 'muhurat_booking_assigned', $4)`,
          [
            targetAstrologerId,
            'New Muhurat Booking Assigned',
            `Admin assigned a ${updated.event_name || 'Muhurat'} booking (${id.slice(0, 8)}) to you. Open Muhurat Bookings to Accept or Decline.`,
            JSON.stringify({ muhuratOrderId: id, link: '/consultations?tab=muhurat' }),
          ]
        ).catch(() => {});

        if (io) {
          io.to(`user_${targetAstrologerId}`).emit('muhurat_booking_assigned', {
            muhuratOrderId: id,
            serviceName: updated.event_name || 'Muhurat Booking',
            status: updated.status,
          });
        }
      }

      if (io && existing.user_id) {
        io.to(`user_${existing.user_id}`).emit('muhurat_booking_updated', {
          muhuratOrderId: id,
          status: updated.status,
        });
      }

      res.status(200).json({ success: true, data: { ...updated, amount: Number(updated.amount) } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async getMuhuratBookingHistory(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const rows = await queryPostgres(
        `SELECT h.*,
                h.previous_status AS from_status,
                h.new_status AS to_status,
                h.notes AS note,
                h.actor_role AS changed_by_role,
                COALESCE(p.full_name, u.email, 'System') AS changed_by_name,
                ap.display_name AS astrologer_name
         FROM muhurat_booking_history h
         LEFT JOIN users u ON u.id = h.actor_id
         LEFT JOIN profiles p ON p.id = h.actor_id
         LEFT JOIN astrologer_profiles ap ON ap.id = h.new_astrologer_id
         WHERE h.order_id = $1
         ORDER BY h.created_at DESC`,
        [id]
      );
      res.status(200).json({ success: true, data: rows || [] });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listBankAccounts(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const rows = await queryPostgres(
        `SELECT pa.*,
                ap.display_name AS provider_name,
                u.email AS provider_email,
                u.phone AS provider_phone
         FROM payout_accounts pa
         LEFT JOIN users u ON u.id = pa.provider_id
         LEFT JOIN astrologer_profiles ap ON ap.id = pa.provider_id
         ORDER BY pa.updated_at DESC
         LIMIT 200`
      );
      res.status(200).json({
        success: true,
        data: (rows || []).map((r: any) => ({
          ...serializeMaskedPayoutAccount(r),
          provider_name: r.provider_name || r.account_holder_name,
          provider_email: r.provider_email || null,
          provider_phone: r.provider_phone || null,
        })),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async verifyBankAccount(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { status, reason } = req.body || {};
      const normalized = String(status || '').toLowerCase();
      if (!['verified', 'verification_failed', 'verification_pending'].includes(normalized)) {
        res.status(400).json({
          success: false,
          error: 'status must be verified, verification_failed, or verification_pending',
        });
        return;
      }

      const isVerified = normalized === 'verified';
      const updated = await queryPostgresSingle(
        `UPDATE payout_accounts
         SET is_verified = $1::boolean,
             verification_status = $2::varchar,
             verification_provider = COALESCE(verification_provider, 'admin'),
             failure_reason = CASE
               WHEN $2::varchar = 'verification_failed' THEN COALESCE($3::text, 'Verification rejected by admin')
               WHEN $2::varchar = 'verified' THEN NULL
               ELSE failure_reason
             END,
             verified_at = CASE WHEN $1::boolean THEN NOW() ELSE NULL END,
             updated_at = NOW()
         WHERE id = $4::uuid
         RETURNING *`,
        [isVerified, normalized, reason || null, id]
      );

      if (!updated) {
        res.status(404).json({ success: false, error: 'Bank account not found' });
        return;
      }

      await queryPostgres(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
         VALUES ($1, 'admin_verify_bank_account', 'payout_account', $2, $3)`,
        [req.user?.userId, id, JSON.stringify({ status: normalized, reason: reason || null })]
      ).catch(() => {});

      res.status(200).json({
        success: true,
        message: `Bank account marked as ${normalized}`,
        data: serializeMaskedPayoutAccount(updated),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listPayoutRequests(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const statusFilter = typeof req.query.status === 'string' && req.query.status.trim() && req.query.status !== 'all'
        ? req.query.status.trim().toUpperCase()
        : null;

      const params: any[] = [];
      let whereSql = '';
      if (statusFilter) {
        params.push(statusFilter);
        whereSql = 'WHERE pr.status::text = $1';
      }

      const [requests, summary] = await Promise.all([
        queryPostgres(
          `SELECT pr.*,
                  ap.display_name AS provider_name,
                  u.email AS provider_email,
                  u.phone AS provider_phone,
                  pe.total_earned AS provider_total_earned,
                  pe.available_balance AS provider_available_balance,
                  pe.pending_payout_amount AS provider_pending_payout_amount,
                  pe.withdrawn_amount AS provider_withdrawn_amount,
                  pa.bank_name,
                  pa.account_holder_name,
                  pa.account_number_masked,
                  pa.account_number_last4,
                  pa.ifsc_code,
                  pa.verification_status AS bank_verification_status,
                  pa.is_verified AS bank_is_verified
           FROM payout_requests pr
           LEFT JOIN users u ON u.id = pr.provider_id
           LEFT JOIN astrologer_profiles ap ON ap.id = pr.provider_id
           LEFT JOIN provider_earnings pe ON pe.provider_id = pr.provider_id
           LEFT JOIN payout_accounts pa ON pa.id = pr.payout_account_id
           ${whereSql}
           ORDER BY pr.created_at DESC
           LIMIT 200`,
          params
        ),
        queryPostgresSingle(
          `SELECT
             COALESCE(SUM(amount) FILTER (WHERE status IN ('REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'PROCESSING')), 0) AS processing_total,
             COALESCE(SUM(amount) FILTER (WHERE status = 'COMPLETED'), 0) AS completed_total,
             COALESCE(SUM(amount) FILTER (WHERE status IN ('FAILED', 'REJECTED')), 0) AS failed_total,
             COUNT(*) FILTER (WHERE status IN ('REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'PROCESSING'))::int AS pending_count,
             COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed_count,
             COUNT(*) FILTER (WHERE status IN ('FAILED', 'REJECTED'))::int AS failed_count
           FROM payout_requests`
        ),
      ]);

      res.status(200).json({
        success: true,
        data: (requests || []).map((r: any) => ({
          ...r,
          amount: Number(r.amount),
          provider_total_earned: Number(r.provider_total_earned || 0),
          provider_available_balance: Number(r.provider_available_balance || 0),
          provider_pending_payout_amount: Number(r.provider_pending_payout_amount || 0),
          provider_withdrawn_amount: Number(r.provider_withdrawn_amount || 0),
        })),
        summary: {
          processingTotal: Number(summary?.processing_total || 0),
          completedTotal: Number(summary?.completed_total || 0),
          failedTotal: Number(summary?.failed_total || 0),
          pendingCount: Number(summary?.pending_count || 0),
          completedCount: Number(summary?.completed_count || 0),
          failedCount: Number(summary?.failed_count || 0),
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async processPayoutRequest(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const adminId = req.user?.userId;
      const { id } = req.params;
      const { action, notes, bankReference } = req.body || {};

      if (!action) {
        res.status(400).json({
          success: false,
          error: 'action is required (APPROVE, PROCESSING, COMPLETE, FAIL, REJECT)',
        });
        return;
      }

      await queryPostgres(
        'SELECT process_payout_approval($1, $2, $3, $4, $5)',
        [id, adminId, String(action).toUpperCase(), notes || null, bankReference || null]
      );

      const updated = await queryPostgresSingle('SELECT * FROM payout_requests WHERE id = $1', [id]);
      res.status(200).json({
        success: true,
        message: `Withdrawal request updated to ${updated?.status || action}`,
        data: updated,
      });
    } catch (err) {
      res.status(400).json({ success: false, error: (err as Error).message });
    }
  }

  static async getSettings(_req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const config = await getPlatformBillingConfig(true);
      res.status(200).json({ success: true, data: config });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async updateSettings(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const adminId = req.user?.userId;
      const body = req.body || {};
      const updated = await updatePlatformBillingConfig(
        {
          lowBalanceWarningSeconds: body.lowBalanceWarningSeconds,
          rechargeTriggerSeconds: body.rechargeTriggerSeconds,
          paymentGraceSeconds: body.paymentGraceSeconds,
          minConsultationMinutes: body.minConsultationMinutes,
          rechargePackages: body.rechargePackages,
          defaultChatRate: body.defaultChatRate,
          defaultCallRate: body.defaultCallRate,
        },
        adminId
      );

      await queryPostgres(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
         VALUES ($1, 'update_platform_settings', 'platform_settings', 'default', $2)`,
        [adminId, JSON.stringify(updated)]
      ).catch(() => {});

      res.status(200).json({
        success: true,
        message: 'Platform settings saved successfully',
        data: updated,
      });
    } catch (err) {
      res.status(400).json({ success: false, error: (err as Error).message });
    }
  }
}
