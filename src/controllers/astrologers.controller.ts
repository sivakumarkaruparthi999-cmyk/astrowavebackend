import { Request, Response } from 'express';
import { queryPostgres, queryPostgresSingle } from '../config/db.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { getSocketServer } from '../websocket/socket.server.js';

export class AstrologersController {
  static async list(req: Request, res: Response): Promise<void> {
    try {
      const { search, specialization, language, isOnline, service, muhurat, is_muhurat_eligible, channel } = req.query;

      let sql = `
        SELECT u.id, p.avatar_url,
                COALESCE(NULLIF(TRIM(ap.display_name), ''), NULLIF(TRIM(p.full_name), ''), 'Astrologer') AS display_name,
                p.full_name AS full_name,
                ap.bio,
                ap.experience_years, ap.hourly_rate, ap.per_minute_rate,
                ap.call_per_minute_rate, ap.is_muhurat_eligible,
                ap.is_chat_enabled, ap.is_call_enabled,
                ap.is_verified, ap.verification_status, ap.is_online, ap.is_busy, ap.availability_state, ap.rating,
                ap.total_reviews, ap.total_consultations, ap.languages, ap.specializations,
                (SELECT c.type FROM consultations c WHERE c.astrologer_id = u.id AND c.state IN ('ACTIVE', 'ACCEPTED') ORDER BY c.created_at DESC LIMIT 1) AS active_consultation_type,
                (SELECT COUNT(*)::int FROM consultations c WHERE c.astrologer_id = u.id AND c.state = 'REQUESTED') AS waiting_users_count
        FROM users u
        JOIN astrologer_profiles ap ON u.id = ap.id
        LEFT JOIN profiles p ON u.id = p.id
        WHERE u.role = 'astrologer'
          AND u.status = 'active'
          AND (
            ap.is_verified = true
            OR LOWER(COALESCE(ap.verification_status::text, '')) IN ('approved', 'verified')
            OR u.is_verified = true
            OR EXISTS (
              SELECT 1 FROM astrologer_applications aa
              WHERE aa.status = 'APPROVED'
                AND (
                  aa.user_id = u.id
                  OR (u.email IS NOT NULL AND aa.email IS NOT NULL AND LOWER(TRIM(aa.email)) = LOWER(TRIM(u.email)))
                  OR (
                    u.phone IS NOT NULL AND aa.phone IS NOT NULL
                    AND LENGTH(REGEXP_REPLACE(u.phone, '\D', '', 'g')) >= 10
                    AND RIGHT(REGEXP_REPLACE(aa.phone, '\D', '', 'g'), 10) = RIGHT(REGEXP_REPLACE(u.phone, '\D', '', 'g'), 10)
                  )
                )
            )
          )
      `;
      const params: any[] = [];

      if (isOnline === 'true') {
        sql += ` AND ap.is_online = true`;
      }

      if (service === 'muhurat' || muhurat === 'true' || is_muhurat_eligible === 'true') {
        sql += ` AND ap.is_muhurat_eligible = true`;
      }

      if (channel === 'chat') {
        sql += ` AND ap.is_chat_enabled = true`;
      } else if (channel === 'call') {
        sql += ` AND ap.is_call_enabled = true`;
      }

      if (search) {
        params.push(`%${search}%`);
        sql += ` AND (ap.display_name ILIKE $${params.length} OR p.full_name ILIKE $${params.length} OR ap.bio ILIKE $${params.length})`;
      }

      if (specialization) {
        params.push(specialization);
        sql += ` AND $${params.length} = ANY(ap.specializations)`;
      }

      if (language) {
        params.push(language);
        sql += ` AND $${params.length} = ANY(ap.languages)`;
      }

      const limit = Math.min(Math.max(1, parseInt(req.query.limit as string, 10) || 200), 500);
      const offset = Math.max(0, parseInt(req.query.offset as string, 10) || 0);
      sql += ` ORDER BY ap.is_online DESC, ap.rating DESC, ap.total_consultations DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
      params.push(limit, offset);

      const astrologers = await queryPostgres(sql, params);
      const formatted = (astrologers || []).map((a: any) => {
        const isBusy = Boolean(a.is_busy || a.active_consultation_type);
        const activeType = a.active_consultation_type || (isBusy ? 'call' : null);
        const availabilityState = isBusy
          ? 'BUSY'
          : a.is_online
          ? 'ONLINE'
          : a.availability_state === 'UNAVAILABLE'
          ? 'UNAVAILABLE'
          : 'OFFLINE';
        return {
          ...a,
          is_verified: true,
          is_busy: isBusy,
          availability_state: availabilityState,
          active_consultation_type: isBusy ? activeType : null,
          waiting_users_count: Number(a.waiting_users_count || 0),
          experience_years: Number(a.experience_years || 0),
          hourly_rate: Number(a.hourly_rate || 0),
          per_minute_rate: Number(a.per_minute_rate || 0),
          call_per_minute_rate: Number(a.call_per_minute_rate || a.per_minute_rate || 25),
          call_rate: Number(a.call_per_minute_rate || a.per_minute_rate || 25),
          chat_rate: Number(a.per_minute_rate || 20),
          is_muhurat_eligible: Boolean(a.is_muhurat_eligible),
          is_chat_enabled: a.is_chat_enabled !== false,
          is_call_enabled: a.is_call_enabled !== false,
          rating: Number(a.rating || 5.0),
          total_reviews: Number(a.total_reviews || 0),
          total_consultations: Number(a.total_consultations || 0),
          languages: Array.isArray(a.languages) ? a.languages : [],
          specializations: Array.isArray(a.specializations) ? a.specializations : [],
        };
      });
      res.status(200).json({ success: true, data: formatted });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async getById(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const astrologer = await queryPostgresSingle(
        `SELECT u.id, p.avatar_url, ap.display_name, ap.bio,
                ap.experience_years, ap.hourly_rate, ap.per_minute_rate,
                ap.call_per_minute_rate, ap.is_muhurat_eligible,
                ap.is_chat_enabled, ap.is_call_enabled,
                ap.is_verified, ap.verification_status, u.is_verified AS user_is_verified,
                ap.is_online, ap.is_busy, ap.availability_state, ap.last_heartbeat_at, ap.active_socket_count, ap.rating,
                ap.total_reviews, ap.total_consultations, ap.languages, ap.specializations,
                (SELECT c.type FROM consultations c WHERE c.astrologer_id = u.id AND c.state IN ('ACTIVE', 'ACCEPTED') ORDER BY c.created_at DESC LIMIT 1) AS active_consultation_type,
                (SELECT COUNT(*)::int FROM consultations c WHERE c.astrologer_id = u.id AND c.state = 'REQUESTED') AS waiting_users_count,
                EXISTS (
                  SELECT 1 FROM astrologer_applications aa
                  WHERE aa.status = 'APPROVED'
                    AND (
                      aa.user_id = u.id
                      OR (u.email IS NOT NULL AND aa.email IS NOT NULL AND LOWER(TRIM(aa.email)) = LOWER(TRIM(u.email)))
                      OR (
                        u.phone IS NOT NULL AND aa.phone IS NOT NULL
                        AND LENGTH(REGEXP_REPLACE(u.phone, '\D', '', 'g')) >= 10
                        AND RIGHT(REGEXP_REPLACE(aa.phone, '\D', '', 'g'), 10) = RIGHT(REGEXP_REPLACE(u.phone, '\D', '', 'g'), 10)
                      )
                    )
                ) AS has_approved_app
         FROM users u
         JOIN astrologer_profiles ap ON u.id = ap.id
         LEFT JOIN profiles p ON u.id = p.id
         WHERE u.id = $1`,
        [id]
      );

      if (!astrologer) {
        res.status(404).json({ success: false, error: 'Astrologer not found' });
        return;
      }

      // If astrologer is unapproved/unverified, forbid public access
      const callerId = (req as AuthenticatedRequest).user?.userId;
      const callerRole = (req as AuthenticatedRequest).user?.role;
      const isSelf = callerId && callerId === astrologer.id;
      const isAdmin = callerRole === 'admin' || callerRole === 'super_admin';
      const isEffectiveVerified = Boolean(
        astrologer.is_verified ||
        ['approved', 'verified'].includes(String(astrologer.verification_status || '').toLowerCase()) ||
        astrologer.user_is_verified ||
        astrologer.has_approved_app
      );

      if (!isEffectiveVerified && !isSelf && !isAdmin) {
        res.status(404).json({ success: false, error: 'Astrologer profile is pending verification and not publicly available' });
        return;
      }

      const reviews = await queryPostgres(
        `SELECT r.id, r.rating, r.comment, r.created_at,
                CASE WHEN r.is_anonymous THEN 'Anonymous' ELSE p.full_name END AS user_name,
                CASE WHEN r.is_anonymous THEN NULL ELSE p.avatar_url END AS user_avatar
         FROM reviews r
         JOIN profiles p ON r.user_id = p.id
         WHERE r.astrologer_id = $1
         ORDER BY r.created_at DESC LIMIT 20`,
        [id]
      );

      const availability = await queryPostgres(
        'SELECT * FROM astrologer_availability WHERE astrologer_id = $1 AND is_active = true ORDER BY day_of_week, start_time',
        [id]
      );

      const isBusy = Boolean(astrologer.is_busy || astrologer.active_consultation_type);
      const activeType = astrologer.active_consultation_type || (isBusy ? 'call' : null);

      res.status(200).json({
        success: true,
        data: {
          ...astrologer,
          is_verified: isEffectiveVerified,
          is_busy: isBusy,
          active_consultation_type: isBusy ? activeType : null,
          waiting_users_count: Number(astrologer.waiting_users_count || 0),
          experience_years: Number(astrologer.experience_years || 0),
          hourly_rate: Number(astrologer.hourly_rate || 0),
          per_minute_rate: Number(astrologer.per_minute_rate || 0),
          call_per_minute_rate: Number(astrologer.call_per_minute_rate || astrologer.per_minute_rate || 25),
          call_rate: Number(astrologer.call_per_minute_rate || astrologer.per_minute_rate || 25),
          chat_rate: Number(astrologer.per_minute_rate || 20),
          is_muhurat_eligible: Boolean(astrologer.is_muhurat_eligible),
          is_chat_enabled: astrologer.is_chat_enabled !== false,
          is_call_enabled: astrologer.is_call_enabled !== false,
          availability_state:
            astrologer.is_busy || astrologer.active_consultation_type
              ? 'BUSY'
              : astrologer.is_online
              ? 'ONLINE'
              : astrologer.availability_state || 'OFFLINE',
          last_heartbeat_at: astrologer.last_heartbeat_at || null,
          active_socket_count: Number(astrologer.active_socket_count || 0),
          rating: Number(astrologer.rating || 5.0),
          total_reviews: Number(astrologer.total_reviews || 0),
          total_consultations: Number(astrologer.total_consultations || 0),
          languages: Array.isArray(astrologer.languages) ? astrologer.languages : [],
          specializations: Array.isArray(astrologer.specializations) ? astrologer.specializations : [],
          reviews: reviews || [],
          availability: availability || [],
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async updateStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const astrologerId = req.user?.userId;
      const {
        isOnline,
        isBusy,
        availabilityState,
        perMinuteRate,
        callPerMinuteRate,
        call_per_minute_rate,
        hourlyRate,
        languages,
        specializations,
        bio,
        isChatEnabled,
        is_chat_enabled,
        isCallEnabled,
        is_call_enabled,
      } = req.body;

      if (perMinuteRate !== undefined) {
        const rate = Number(perMinuteRate);
        if (isNaN(rate) || rate < 1 || rate > 1000) {
          res.status(400).json({ success: false, error: 'perMinuteRate must be a number between ₹1 and ₹1,000' });
          return;
        }
      }

      if (hourlyRate !== undefined) {
        const rate = Number(hourlyRate);
        if (isNaN(rate) || rate < 50 || rate > 60000) {
          res.status(400).json({ success: false, error: 'hourlyRate must be a number between ₹50 and ₹60,000' });
          return;
        }
      }

      if (languages !== undefined && (!Array.isArray(languages) || languages.some((l) => typeof l !== 'string' || !l.trim()))) {
        res.status(400).json({ success: false, error: 'languages must be an array of non-empty strings' });
        return;
      }

      if (specializations !== undefined && (!Array.isArray(specializations) || specializations.some((s) => typeof s !== 'string' || !s.trim()))) {
        res.status(400).json({ success: false, error: 'specializations must be an array of non-empty strings' });
        return;
      }

      let parsedOnline: boolean | null = null;
      if (isOnline !== undefined) {
        if (typeof isOnline === 'string') {
          parsedOnline = isOnline.toLowerCase() === 'true' || isOnline === '1';
        } else {
          parsedOnline = Boolean(isOnline);
        }
      }

      let parsedBusy: boolean | null = null;
      if (isBusy !== undefined) {
        if (typeof isBusy === 'string') {
          parsedBusy = isBusy.toLowerCase() === 'true' || isBusy === '1';
        } else {
          parsedBusy = Boolean(isBusy);
        }
      }

      const normalizedAvailability = typeof availabilityState === 'string'
        ? availabilityState.trim().toUpperCase()
        : null;
      if (normalizedAvailability === 'OFFLINE' || normalizedAvailability === 'UNAVAILABLE') {
        parsedOnline = false;
        parsedBusy = false;
      } else if (normalizedAvailability === 'ONLINE') {
        parsedOnline = true;
        if (parsedBusy === null) parsedBusy = false;
      } else if (normalizedAvailability === 'BUSY') {
        parsedOnline = true;
        parsedBusy = true;
      }

      let parsedChatEnabled: boolean | null = null;
      const chatVal = isChatEnabled !== undefined ? isChatEnabled : is_chat_enabled;
      if (chatVal !== undefined) {
        parsedChatEnabled = typeof chatVal === 'string' ? (chatVal.toLowerCase() === 'true' || chatVal === '1') : Boolean(chatVal);
      }

      let parsedCallEnabled: boolean | null = null;
      const callVal = isCallEnabled !== undefined ? isCallEnabled : is_call_enabled;
      if (callVal !== undefined) {
        parsedCallEnabled = typeof callVal === 'string' ? (callVal.toLowerCase() === 'true' || callVal === '1') : Boolean(callVal);
      }

      const callRateVal = callPerMinuteRate !== undefined ? Number(callPerMinuteRate) : (call_per_minute_rate !== undefined ? Number(call_per_minute_rate) : null);

      if (parsedOnline === false) {
        parsedBusy = false;
      }

      await queryPostgres(
        `INSERT INTO astrologer_profiles (
           id, display_name, is_verified, verification_status, per_minute_rate, call_per_minute_rate, updated_at
         )
         SELECT
           u.id,
           COALESCE(NULLIF(TRIM(p.full_name), ''), 'Astrologer'),
           u.is_verified,
           CASE WHEN u.is_verified THEN 'approved'::verification_status ELSE 'pending'::verification_status END,
           25.00,
           25.00,
           NOW()
         FROM users u
         LEFT JOIN profiles p ON p.id = u.id
         WHERE u.id = $1
         ON CONFLICT (id) DO NOTHING`,
        [astrologerId]
      );

      if (parsedOnline === false) {
        parsedBusy = false;
      }

      await queryPostgres(
        `UPDATE astrologer_profiles
         SET is_online = COALESCE($1, is_online),
             is_busy = COALESCE($2, is_busy),
             availability_state = CASE
               WHEN COALESCE($11, '') IN ('ONLINE', 'OFFLINE', 'BUSY', 'UNAVAILABLE') THEN $11
               WHEN COALESCE($2, is_busy) = true THEN 'BUSY'
               WHEN COALESCE($1, is_online) = true THEN 'ONLINE'
               ELSE 'OFFLINE'
             END,
             last_heartbeat_at = CASE
               WHEN COALESCE($1, is_online) = true THEN NOW()
               ELSE last_heartbeat_at
             END,
             per_minute_rate = COALESCE($3, per_minute_rate),
             hourly_rate = COALESCE($4, hourly_rate),
             languages = COALESCE($5, languages),
             specializations = COALESCE($6, specializations),
             bio = COALESCE($7, bio),
             is_chat_enabled = COALESCE($8, is_chat_enabled),
             is_call_enabled = COALESCE($9, is_call_enabled),
             call_per_minute_rate = COALESCE($10, call_per_minute_rate),
             updated_at = NOW()
         WHERE id = $12`,
        [
          parsedOnline,
          parsedBusy,
          perMinuteRate !== undefined ? Number(perMinuteRate) : null,
          hourlyRate !== undefined ? Number(hourlyRate) : null,
          languages !== undefined ? languages : null,
          specializations !== undefined ? specializations : null,
          bio !== undefined ? bio : null,
          parsedChatEnabled,
          parsedCallEnabled,
          callRateVal,
          normalizedAvailability && ['ONLINE', 'OFFLINE', 'BUSY', 'UNAVAILABLE'].includes(normalizedAvailability)
            ? normalizedAvailability
            : null,
          astrologerId,
        ]
      );

      const io = getSocketServer();
      const updated = await queryPostgresSingle('SELECT * FROM astrologer_profiles WHERE id = $1', [astrologerId]);

      if (io) {
        if (parsedOnline === true) {
          io.emit('astrologer_presence_changed', {
            astrologerId,
            isOnline: true,
            availabilityState: updated?.availability_state || 'ONLINE',
          });
        } else if (parsedOnline === false) {
          io.emit('astrologer_presence_changed', {
            astrologerId,
            isOnline: false,
            availabilityState: updated?.availability_state || 'OFFLINE',
          });
        }

        io.emit('astrologer_status_changed', {
          astrologerId,
          ...(parsedOnline !== null ? { isOnline: parsedOnline } : {}),
          ...(parsedBusy !== null ? { isBusy: parsedBusy } : {}),
          availabilityState: updated?.availability_state || (parsedOnline ? 'ONLINE' : 'OFFLINE'),
          ...(parsedOnline === false ? { activeConsultationType: null } : {}),
          ...(parsedChatEnabled !== null ? { isChatEnabled: parsedChatEnabled } : {}),
          ...(parsedCallEnabled !== null ? { isCallEnabled: parsedCallEnabled } : {}),
        });
      }

      res.status(200).json({
        success: true,
        message: 'Status and channel settings updated',
        data: updated,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async heartbeat(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const astrologerId = req.user?.userId;
      if (!astrologerId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      const io = getSocketServer();
      const liveSockets = io?.sockets?.adapter?.rooms?.get(`user_${astrologerId}`)?.size ?? 0;

      const updated = await queryPostgresSingle(
        `UPDATE astrologer_profiles
         SET last_heartbeat_at = NOW(),
             active_socket_count = GREATEST($1::int, active_socket_count),
             availability_state = CASE
               WHEN is_busy THEN 'BUSY'
               WHEN is_online THEN 'ONLINE'
               ELSE COALESCE(NULLIF(availability_state, ''), 'OFFLINE')
             END,
             updated_at = NOW()
         WHERE id = $2
         RETURNING id, is_online, is_busy, availability_state, last_heartbeat_at, active_socket_count`,
        [liveSockets, astrologerId]
      );

      if (!updated) {
        res.status(404).json({ success: false, error: 'Astrologer profile not found' });
        return;
      }

      res.status(200).json({
        success: true,
        data: updated,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async getEarnings(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const astrologerId = req.user?.userId;
      if (!astrologerId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      const [
        earnings,
        payoutSummary,
        commissionsSummary,
        todaySummary,
        pendingActiveSummary,
        accounts,
        commissions,
        payoutRequests,
        ledger,
      ] = await Promise.all([
        queryPostgresSingle('SELECT * FROM provider_earnings WHERE provider_id = $1', [astrologerId]),
        queryPostgresSingle<{
          processing_total: number;
          completed_total: number;
          failed_total: number;
        }>(
          `SELECT
             COALESCE(SUM(amount) FILTER (WHERE status IN ('REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'PROCESSING')), 0) AS processing_total,
             COALESCE(SUM(amount) FILTER (WHERE status = 'COMPLETED'), 0) AS completed_total,
             COALESCE(SUM(amount) FILTER (WHERE status IN ('FAILED', 'REJECTED')), 0) AS failed_total
           FROM payout_requests
           WHERE provider_id = $1`,
          [astrologerId]
        ),
        queryPostgresSingle<{
          total_net: number;
          muhurat_net: number;
          consultation_net: number;
        }>(
          `SELECT COALESCE(SUM(provider_net_amount), 0) AS total_net,
                  COALESCE(SUM(provider_net_amount) FILTER (WHERE reference_type = 'muhurat'), 0) AS muhurat_net,
                  COALESCE(SUM(provider_net_amount) FILTER (WHERE reference_type = 'consultation'), 0) AS consultation_net
           FROM commissions
           WHERE provider_id = $1`,
          [astrologerId]
        ),
        queryPostgresSingle<{ today_net: number }>(
          `SELECT COALESCE(SUM(provider_net_amount), 0) AS today_net
           FROM commissions
           WHERE provider_id = $1
             AND (created_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date`,
          [astrologerId]
        ),
        queryPostgresSingle<{ active_unsettled: number }>(
          `SELECT COALESCE(SUM(astrologer_earnings), 0) AS active_unsettled
           FROM consultations
           WHERE astrologer_id = $1 AND state = 'ACTIVE'`,
          [astrologerId]
        ),
        queryPostgres(
          `SELECT id, account_type, account_holder_name, bank_name, account_number_masked, account_number_last4,
                  ifsc_code, is_verified, verification_status, failure_reason, is_primary
           FROM payout_accounts
           WHERE provider_id = $1
           ORDER BY is_primary DESC, created_at DESC`,
          [astrologerId]
        ),
        queryPostgres(
          'SELECT * FROM commissions WHERE provider_id = $1 ORDER BY created_at DESC LIMIT 100',
          [astrologerId]
        ),
        queryPostgres(
          `SELECT pr.*,
                  pa.bank_name,
                  pa.account_number_masked,
                  pa.account_number_last4,
                  pa.ifsc_code
           FROM payout_requests pr
           LEFT JOIN payout_accounts pa ON pa.id = pr.payout_account_id
           WHERE pr.provider_id = $1
           ORDER BY pr.created_at DESC
           LIMIT 50`,
          [astrologerId]
        ),
        queryPostgres(
          `SELECT id, transaction_uid, amount, type, balance_after, pending_after,
                  reference_type, reference_id, description, created_at
           FROM provider_wallet_transactions
           WHERE provider_id = $1
           ORDER BY created_at DESC
           LIMIT 100`,
          [astrologerId]
        ),
      ]);

      const totalEarned = Number(earnings?.total_earned ?? commissionsSummary?.total_net ?? 0);
      const availableBalance = Number(earnings?.available_balance ?? 0);
      const processingWithdrawals = Number(
        earnings?.pending_payout_amount ?? payoutSummary?.processing_total ?? 0
      );
      const completedWithdrawals = Number(
        earnings?.withdrawn_amount ?? payoutSummary?.completed_total ?? 0
      );
      const failedWithdrawals = Number(payoutSummary?.failed_total ?? 0);
      const pendingBalance = Number(pendingActiveSummary?.active_unsettled ?? 0);
      const verifiedAccounts = (accounts || []).filter(
        (a: any) => Boolean(a.is_verified && a.verification_status === 'verified')
      );
      const bankStatus =
        !accounts || accounts.length === 0
          ? 'not_connected'
          : verifiedAccounts.length > 0
          ? 'verified'
          : accounts.some((a: any) => a.verification_status === 'verification_pending')
          ? 'verification_pending'
          : 'verification_failed';

      const withdrawableBalance = verifiedAccounts.length > 0 ? availableBalance : 0;
      const minWithdrawalAmount = Number(process.env.MIN_WITHDRAWAL_AMOUNT || 100);

      const normalizedEarnings = {
        total_earned: totalEarned,
        muhurat_earnings: Number(commissionsSummary?.muhurat_net ?? 0),
        consultation_earnings: Number(commissionsSummary?.consultation_net ?? 0),
        available_balance: availableBalance,
        pending_balance: pendingBalance,
        withdrawable_balance: withdrawableBalance,
        pending_payout_amount: processingWithdrawals,
        processing_withdrawals: processingWithdrawals,
        withdrawn_amount: completedWithdrawals,
        completed_withdrawals: completedWithdrawals,
        failed_withdrawals: failedWithdrawals,
        today_earnings: Number(todaySummary?.today_net ?? 0),
        min_withdrawal_amount: minWithdrawalAmount,
        bank_status: bankStatus,
        has_verified_bank: verifiedAccounts.length > 0,
      };

      res.status(200).json({
        success: true,
        data: {
          earnings: normalizedEarnings,
          summary: normalizedEarnings,
          commissions: commissions || [],
          payoutRequests: payoutRequests || [],
          ledger: ledger || [],
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async uploadDocument(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const astrologerId = req.user?.userId;
      const { documentType, documentUrl } = req.body;

      if (!documentType || !documentUrl) {
        res.status(400).json({ success: false, error: 'Document type and URL are required' });
        return;
      }

      const doc = await queryPostgresSingle(
        `INSERT INTO astrologer_documents (astrologer_id, document_type, document_url, verification_status)
         VALUES ($1, $2, $3, 'pending')
         RETURNING *`,
        [astrologerId, documentType, documentUrl]
      );

      res.status(201).json({ success: true, message: 'Document uploaded for verification', data: doc });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }
}

let availabilitySweepTimer: NodeJS.Timeout | null = null;

export async function runAstrologerAvailabilitySweep(
  timeoutSeconds = Number(process.env.ASTROLOGER_OFFLINE_TIMEOUT_SECONDS || 120)
): Promise<string[]> {
  const safeTimeout = Math.max(15, Number.isFinite(timeoutSeconds) ? timeoutSeconds : 120);
  const io = getSocketServer();

  const candidates = await queryPostgres<{ id: string }>(
    `SELECT id
     FROM astrologer_profiles
     WHERE is_online = true
       AND (last_heartbeat_at IS NULL OR last_heartbeat_at < NOW() - ($1 || ' seconds')::interval)
       AND COALESCE(active_socket_count, 0) <= 0
       AND NOT EXISTS (
         SELECT 1 FROM consultations c
         WHERE c.astrologer_id = astrologer_profiles.id AND c.state = 'ACTIVE'
       )`,
    [String(safeTimeout)]
  );

  const markedOfflineIds: string[] = [];
  for (const row of candidates || []) {
    const liveRoomSockets = io?.sockets?.adapter?.rooms?.get(`user_${row.id}`)?.size ?? 0;
    if (liveRoomSockets > 0) {
      await queryPostgres(
        `UPDATE astrologer_profiles SET active_socket_count = $1, last_heartbeat_at = NOW() WHERE id = $2`,
        [liveRoomSockets, row.id]
      );
      continue;
    }

    await queryPostgres(
      `UPDATE astrologer_profiles
       SET is_online = false,
           is_busy = false,
           availability_state = 'OFFLINE',
           active_socket_count = 0,
           updated_at = NOW()
       WHERE id = $1`,
      [row.id]
    );
    markedOfflineIds.push(row.id);

    if (io) {
      io.emit('astrologer_presence_changed', {
        astrologerId: row.id,
        isOnline: false,
        availabilityState: 'OFFLINE',
      });
      io.emit('astrologer_status_changed', {
        astrologerId: row.id,
        isOnline: false,
        isBusy: false,
        availabilityState: 'OFFLINE',
        activeConsultationType: null,
      });
    }
  }

  return markedOfflineIds;
}

export function startAstrologerAvailabilitySweep(): void {
  if (availabilitySweepTimer || process.env.NODE_ENV === 'test') return;
  availabilitySweepTimer = setInterval(() => {
    runAstrologerAvailabilitySweep().catch((err) => {
      console.error('[AvailabilitySweep] Error marking stale astrologers offline:', err);
    });
  }, 30000);
}

export function stopAstrologerAvailabilitySweep(): void {
  if (availabilitySweepTimer) {
    clearInterval(availabilitySweepTimer);
    availabilitySweepTimer = null;
  }
}
