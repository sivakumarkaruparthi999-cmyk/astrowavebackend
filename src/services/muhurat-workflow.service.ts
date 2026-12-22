import crypto from 'crypto';
import { PoolClient } from 'pg';
import mongoose from 'mongoose';
import { pgPool, queryPostgres, queryPostgresSingle } from '../config/db.js';
import { ChatMessage } from '../models/mongo/ChatMessage.js';
import { inMemoryChatStore } from '../controllers/chat.controller.js';
import { getSocketServer } from '../websocket/socket.server.js';

export const MUHURAT_INCLUDED_DURATION_SECONDS = 300;
export const MUHURAT_BILLING_MODE = 'MUHURAT_INCLUDED_CONSULTATION';

export interface MuhuratSubmissionPayload {
  recommendedDate: string;
  recommendedTime: string;
  tithi: string;
  nakshatra: string;
  suitableTimings: string;
  additionalInstructions?: string;
  astrologerRemarks?: string;
}

export function computeMuhuratRevenueSplit(grossAmount: number): {
  grossAmount: number;
  vendorCommission: number;
  platformCommission: number;
} {
  const safeGross = Math.max(0, Math.round(Number(grossAmount || 0) * 100) / 100);
  const vendorCommission = Math.round(safeGross * 0.5 * 100) / 100;
  const platformCommission = Math.round((safeGross - vendorCommission) * 100) / 100;
  return { grossAmount: safeGross, vendorCommission, platformCommission };
}

function buildStructuredMuhuratChatText(params: {
  eventName: string;
  teluguName?: string | null;
  place?: string | null;
  astrologerName: string;
  details: MuhuratSubmissionPayload;
}): string {
  const { eventName, teluguName, place, astrologerName, details } = params;
  const lines = [
    `🕉️ FINALIZED MUHURAT DETAILS — ${eventName}${teluguName ? ` (${teluguName})` : ''}`,
    `Prepared by: ${astrologerName}`,
    place ? `Ceremony Location: ${place}` : null,
    ``,
    `📅 Recommended Date: ${details.recommendedDate}`,
    `⏰ Recommended Time: ${details.recommendedTime}`,
    `🌙 Tithi: ${details.tithi}`,
    `⭐ Nakshatra: ${details.nakshatra}`,
    `✨ Suitable Timings: ${details.suitableTimings}`,
    details.additionalInstructions?.trim()
      ? `📜 Additional Instructions: ${details.additionalInstructions.trim()}`
      : null,
    details.astrologerRemarks?.trim()
      ? `💬 Astrologer Remarks: ${details.astrologerRemarks.trim()}`
      : null,
  ].filter((l) => l !== null);
  return lines.join('\n');
}

export class MuhuratWorkflowService {
  /**
   * Ensure a paid & assigned Muhurat booking has exactly ONE linked
   * complimentary 5-minute voice consultation (MUHURAT_INCLUDED_CONSULTATION).
   */
  static async ensureIncludedConsultation(
    muhuratOrderId: string,
    clientOverride?: PoolClient
  ): Promise<any | null> {
    const execSingle = async (sql: string, params: any[]) => {
      if (clientOverride) {
        const res = await clientOverride.query(sql, params);
        return res.rows[0] || null;
      }
      return queryPostgresSingle(sql, params);
    };

    const order = await execSingle(
      `SELECT id, user_id, astrologer_id, payment_status, event_name, consultation_id
       FROM muhurat_orders
       WHERE id = $1`,
      [muhuratOrderId]
    );

    if (!order || order.payment_status !== 'paid' || !order.astrologer_id) {
      return null;
    }

    const existing = await execSingle(
      `SELECT * FROM consultations WHERE muhurat_order_id = $1 LIMIT 1`,
      [muhuratOrderId]
    );

    if (existing) {
      let current = existing;
      // Sync assigned astrologer if admin reassigned before included call started
      if (
        current.astrologer_id !== order.astrologer_id &&
        current.state === 'REQUESTED' &&
        Number(current.consumed_duration_seconds || 0) === 0
      ) {
        current =
          (await execSingle(
            `UPDATE consultations
             SET astrologer_id = $1,
                 updated_at = NOW()
             WHERE id = $2
             RETURNING *`,
            [order.astrologer_id, current.id]
          )) || current;
      }

      if (order.consultation_id !== current.id) {
        await execSingle(
          `UPDATE muhurat_orders
           SET consultation_id = $1,
               consultation_status = CASE
                 WHEN consultation_status = 'NOT_STARTED' THEN 'READY'
                 ELSE consultation_status
               END,
               updated_at = NOW()
           WHERE id = $2`,
          [current.id, muhuratOrderId]
        );
      }

      return current;
    }

    const created = await execSingle(
      `INSERT INTO consultations (
         user_id, astrologer_id, type, state, rate_per_minute,
         billing_mode, muhurat_order_id, included_duration_seconds, consumed_duration_seconds
       )
       VALUES ($1, $2, 'call', 'REQUESTED', 0.00, $3, $4, $5, 0)
       ON CONFLICT (muhurat_order_id) WHERE muhurat_order_id IS NOT NULL
       DO UPDATE SET updated_at = NOW()
       RETURNING *`,
      [
        order.user_id,
        order.astrologer_id,
        MUHURAT_BILLING_MODE,
        muhuratOrderId,
        MUHURAT_INCLUDED_DURATION_SECONDS,
      ]
    );

    if (created?.id) {
      await execSingle(
        `UPDATE muhurat_orders
         SET consultation_id = $1,
             consultation_status = CASE
               WHEN consultation_status = 'NOT_STARTED' THEN 'READY'
               ELSE consultation_status
             END,
             updated_at = NOW()
         WHERE id = $2`,
        [created.id, muhuratOrderId]
      );
    }

    return created;
  }

  /**
   * Initiate or reconnect the complimentary 5-minute Muhurat voice call for a customer
   * WITHOUT creating a duplicate 5-minute entitlement or deducting wallet balance.
   */
  static async startOrResumeIncludedCall(muhuratOrderId: string, callerUserId: string) {
    const order = await queryPostgresSingle(
      `SELECT mo.*,
              ap.display_name AS astrologer_name,
              ap.is_online, ap.is_busy, ap.availability_state,
              p.avatar_url AS astrologer_avatar
       FROM muhurat_orders mo
       LEFT JOIN astrologer_profiles ap ON ap.id = mo.astrologer_id
       LEFT JOIN profiles p ON p.id = mo.astrologer_id
       WHERE mo.id = $1`,
      [muhuratOrderId]
    );

    if (!order) {
      throw Object.assign(new Error('Muhurat booking not found'), { statusCode: 404 });
    }
    if (order.user_id !== callerUserId && order.astrologer_id !== callerUserId) {
      throw Object.assign(new Error('Forbidden: Not authorized for this Muhurat booking'), { statusCode: 403 });
    }
    if (order.payment_status !== 'paid') {
      throw Object.assign(new Error('Complete Muhurat payment first before starting the included call'), {
        statusCode: 400,
      });
    }
    if (!order.astrologer_id) {
      throw Object.assign(
        new Error('No astrologer assigned yet. An astrologer will be assigned shortly.'),
        { statusCode: 400 }
      );
    }

    let consultation = await this.ensureIncludedConsultation(muhuratOrderId);
    if (!consultation) {
      throw Object.assign(new Error('Unable to initialize included Muhurat consultation'), { statusCode: 500 });
    }

    const totalIncluded = Number(
      consultation.included_duration_seconds || MUHURAT_INCLUDED_DURATION_SECONDS
    );
    const consumedSeconds = Math.max(
      Number(consultation.consumed_duration_seconds || 0),
      Number(order.consultation_duration_seconds || 0)
    );
    const remainingSeconds = Math.max(0, totalIncluded - consumedSeconds);

    if (remainingSeconds <= 0) {
      throw Object.assign(
        new Error(
          'Your included 5-minute Muhurat consultation has already been completed. For additional time, please book a standard paid consultation.'
        ),
        { statusCode: 400, code: 'INCLUDED_CONSULTATION_EXHAUSTED' }
      );
    }

    // Technical disconnect recovery: reopen the exact same consultation row carrying forward remaining seconds
    if (consultation.state === 'ENDED') {
      consultation = await queryPostgresSingle(
        `UPDATE consultations
         SET state = 'REQUESTED',
             end_time = NULL,
             start_time = NULL,
             astrologer_joined_at = NULL,
             billing_paused_at = NULL,
             recharge_grace_until = NULL,
             pause_reason = NULL,
             consumed_duration_seconds = $1,
             rate_per_minute = 0.00,
             updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [consumedSeconds, consultation.id]
      );

      await queryPostgres(
        `UPDATE muhurat_orders
         SET consultation_status = 'RECONNECTING',
             consultation_duration_seconds = $1,
             updated_at = NOW()
         WHERE id = $2`,
        [consumedSeconds, muhuratOrderId]
      );
    } else if (consultation.state === 'REQUESTED') {
      await queryPostgres(
        `UPDATE muhurat_orders
         SET consultation_status = CASE
               WHEN consultation_status IN ('NOT_STARTED', 'READY') THEN 'RINGING'
               ELSE consultation_status
             END,
             updated_at = NOW()
         WHERE id = $1`,
        [muhuratOrderId]
      );
    }

    // Notify selected astrologer via DB + Socket.IO when customer initiates call
    if (order.user_id === callerUserId) {
      const customerProfile = await queryPostgresSingle(
        `SELECT p.full_name, COALESCE(p.date_of_birth, ukp.birth_date) AS date_of_birth,
                COALESCE(p.time_of_birth, ukp.birth_time) AS time_of_birth,
                COALESCE(p.place_of_birth, ukp.birth_place) AS place_of_birth
         FROM users u
         LEFT JOIN profiles p ON p.id = u.id
         LEFT JOIN LATERAL (
           SELECT birth_date, birth_time, birth_place
           FROM user_kundli_profiles WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1
         ) ukp ON true
         WHERE u.id = $1`,
        [order.user_id]
      );

      const customerName = customerProfile?.full_name || order.customer_name || 'Customer';
      await queryPostgres(
        `INSERT INTO notifications (user_id, title, body, type, data)
         VALUES ($1, $2, $3, 'muhurat_included_call', $4::jsonb)`,
        [
          order.astrologer_id,
          'Complimentary Muhurat Call Requested',
          `${customerName} is calling for their included 5-min ${order.event_name} Muhurat consultation.`,
          JSON.stringify({
            consultationId: consultation.id,
            muhuratOrderId,
            billingMode: MUHURAT_BILLING_MODE,
            remainingSeconds,
          }),
        ]
      ).catch(() => {});

      const io = getSocketServer();
      if (io) {
        const socketPayload = {
          id: consultation.id,
          consultationId: consultation.id,
          userId: order.user_id,
          customerId: order.user_id,
          customerName,
          astrologerId: order.astrologer_id,
          type: 'call',
          status: consultation.state,
          billingMode: MUHURAT_BILLING_MODE,
          muhuratOrderId,
          muhuratEventName: order.event_name,
          includedDurationSeconds: totalIncluded,
          remainingIncludedSeconds: remainingSeconds,
          ratePerMinute: 0,
          createdAt: consultation.created_at || new Date().toISOString(),
        };
        io.to(`user_${order.astrologer_id}`).emit('consultation_requested', socketPayload);
        io.to(`user_${order.astrologer_id}`).emit('incoming_consultation', socketPayload);
        io.to(`user_${order.astrologer_id}`).emit('muhurat_booking_updated', {
          muhuratOrderId,
          consultationId: consultation.id,
          consultationStatus: 'RINGING',
        });
      }
    }

    return {
      consultation,
      muhuratOrderId,
      remainingIncludedSeconds: remainingSeconds,
      includedDurationSeconds: totalIncluded,
      consumedDurationSeconds: consumedSeconds,
      astrologer: {
        id: order.astrologer_id,
        display_name: order.astrologer_name || 'Astrologer',
        avatar_url: order.astrologer_avatar || null,
      },
    };
  }

  /**
   * Idempotently record and credit the 50% Vendor / 50% Platform commission split
   * into `commissions`, `provider_earnings`, `provider_wallet_transactions`, and `muhurat_orders`.
   * Prevents duplicate credits atomically via row lock + DB unique indexes.
   */
  static async creditMuhuratCommissionAtomic(muhuratOrderId: string): Promise<{
    alreadyCredited: boolean;
    grossAmount: number;
    vendorCommission: number;
    platformCommission: number;
    providerId: string | null;
  }> {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');

      const orderRes = await client.query(
        'SELECT * FROM muhurat_orders WHERE id = $1 FOR UPDATE',
        [muhuratOrderId]
      );
      const order = orderRes.rows[0];
      if (!order) {
        throw new Error('Muhurat booking not found');
      }
      if (order.payment_status !== 'paid') {
        throw new Error('Cannot credit Muhurat commission for an unpaid booking');
      }
      if (!order.astrologer_id) {
        throw new Error('Cannot credit Muhurat commission without an assigned astrologer');
      }

      const split = computeMuhuratRevenueSplit(Number(order.amount));

      if (order.commission_credited) {
        await client.query('COMMIT');
        return {
          alreadyCredited: true,
          grossAmount: split.grossAmount,
          vendorCommission: Number(order.vendor_commission || split.vendorCommission),
          platformCommission: Number(order.platform_commission || split.platformCommission),
          providerId: order.astrologer_id,
        };
      }

      const existingCommRes = await client.query(
        `SELECT id, provider_net_amount, platform_fee
         FROM commissions
         WHERE reference_type = 'muhurat' AND reference_id = $1
         LIMIT 1`,
        [muhuratOrderId]
      );

      let didInsertCommission = false;
      if (!existingCommRes.rows[0]) {
        const commInsert = await client.query(
          `INSERT INTO commissions (
             reference_type, reference_id, customer_id, provider_id,
             gross_amount, commission_rate, platform_fee, provider_net_amount, currency, created_at
           ) VALUES ('muhurat', $1, $2, $3, $4, 50.00, $5, $6, 'INR', NOW())
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [
            muhuratOrderId,
            order.user_id,
            order.astrologer_id,
            split.grossAmount,
            split.platformCommission,
            split.vendorCommission,
          ]
        );
        didInsertCommission = Boolean(commInsert.rows[0]);
      }

      if (didInsertCommission && split.vendorCommission > 0) {
        const peRes = await client.query(
          `INSERT INTO provider_earnings (
             provider_id, total_earned, available_balance, withdrawn_amount, pending_payout_amount, currency, updated_at
           ) VALUES ($1, $2, $2, 0.00, 0.00, 'INR', NOW())
           ON CONFLICT (provider_id) DO UPDATE
           SET total_earned = provider_earnings.total_earned + $2,
               available_balance = provider_earnings.available_balance + $2,
               updated_at = NOW()
           RETURNING available_balance, pending_payout_amount`,
          [order.astrologer_id, split.vendorCommission]
        );

        const balAfter = Number(peRes.rows[0]?.available_balance ?? split.vendorCommission);
        const pendAfter = Number(peRes.rows[0]?.pending_payout_amount ?? 0);
        const txUid = `MUH-${muhuratOrderId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;

        await client.query(
          `INSERT INTO provider_wallet_transactions (
             transaction_uid, provider_id, amount, type, balance_after, pending_after,
             reference_type, reference_id, description, created_at
           ) VALUES ($1, $2, $3, 'earning_credit', $4, $5, 'muhurat', $6, $7, NOW())
           ON CONFLICT DO NOTHING`,
          [
            txUid,
            order.astrologer_id,
            split.vendorCommission,
            balAfter,
            pendAfter,
            muhuratOrderId,
            `Muhurat 50% Commission: ${order.event_name || 'Muhurat Booking'} (#${muhuratOrderId.slice(0, 8)})`,
          ]
        );
      }

      await client.query(
        `UPDATE muhurat_orders
         SET vendor_commission = $1,
             platform_commission = $2,
             commission_credited = true,
             commission_credited_at = COALESCE(commission_credited_at, NOW()),
             updated_at = NOW()
         WHERE id = $3`,
        [split.vendorCommission, split.platformCommission, muhuratOrderId]
      );

      await client.query('COMMIT');
      return {
        alreadyCredited: !didInsertCommission,
        grossAmount: split.grossAmount,
        vendorCommission: split.vendorCommission,
        platformCommission: split.platformCommission,
        providerId: order.astrologer_id,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Find or create a customer-astrologer chat box, insert finalized Muhurat details as
   * a structured message, persist fields on `muhurat_orders`, and credit 50% commission.
   */
  static async submitMuhuratDetails(params: {
    muhuratOrderId: string;
    actorId: string;
    actorRole: string;
    payload: MuhuratSubmissionPayload;
  }) {
    const { muhuratOrderId, actorId, actorRole, payload } = params;

    const order = await queryPostgresSingle('SELECT * FROM muhurat_orders WHERE id = $1', [muhuratOrderId]);
    if (!order) {
      throw Object.assign(new Error('Muhurat booking not found'), { statusCode: 404 });
    }

    const isAdmin = actorRole === 'admin' || actorRole === 'super_admin';
    if (order.astrologer_id !== actorId && !isAdmin) {
      throw Object.assign(new Error('Forbidden: This Muhurat booking is not assigned to you'), {
        statusCode: 403,
      });
    }
    if (order.payment_status !== 'paid') {
      throw Object.assign(new Error('Cannot submit Muhurat details for an unpaid booking'), {
        statusCode: 400,
      });
    }
    if (!order.astrologer_id) {
      throw Object.assign(new Error('Cannot submit Muhurat details before an astrologer is assigned'), {
        statusCode: 400,
      });
    }

    const recommendedDate = String(payload.recommendedDate || '').trim();
    const recommendedTime = String(payload.recommendedTime || '').trim();
    const tithi = String(payload.tithi || '').trim();
    const nakshatra = String(payload.nakshatra || '').trim();
    const suitableTimings = String(payload.suitableTimings || '').trim();
    const additionalInstructions = payload.additionalInstructions
      ? String(payload.additionalInstructions).trim()
      : null;
    const astrologerRemarks = payload.astrologerRemarks
      ? String(payload.astrologerRemarks).trim()
      : null;

    if (!recommendedDate || !/^\d{4}-\d{2}-\d{2}$/.test(recommendedDate) || isNaN(Date.parse(recommendedDate))) {
      throw Object.assign(new Error('Recommended Muhurat date (YYYY-MM-DD) is required'), { statusCode: 400 });
    }
    if (!recommendedTime || !tithi || !nakshatra || !suitableTimings) {
      throw Object.assign(
        new Error('Recommended time, Tithi, Nakshatra, and Suitable Timings are required'),
        { statusCode: 400 }
      );
    }

    const astrologerProfile = await queryPostgresSingle(
      'SELECT display_name FROM astrologer_profiles WHERE id = $1',
      [order.astrologer_id]
    );
    const astrologerName = astrologerProfile?.display_name || 'Vedic Astrologer';

    // Find customer's existing chat box with this astrologer (or create a non-billable archive chat thread)
    let chatCons = await queryPostgresSingle(
      `SELECT id, state FROM consultations
       WHERE user_id = $1 AND astrologer_id = $2 AND type = 'chat'
       ORDER BY
         CASE WHEN state IN ('ACTIVE', 'ACCEPTED', 'REQUESTED') THEN 0 ELSE 1 END,
         created_at DESC
       LIMIT 1`,
      [order.user_id, order.astrologer_id]
    );

    if (!chatCons) {
      chatCons = await queryPostgresSingle(
        `INSERT INTO consultations (
           user_id, astrologer_id, type, state, rate_per_minute,
           billing_mode, start_time, end_time
         )
         VALUES ($1, $2, 'chat', 'ENDED', 0.00, $3, NOW(), NOW())
         RETURNING id, state`,
        [order.user_id, order.astrologer_id, MUHURAT_BILLING_MODE]
      );
    }

    const structuredContent = buildStructuredMuhuratChatText({
      eventName: order.event_name || 'Muhurat Service',
      teluguName: order.telugu_name || null,
      place: order.place || null,
      astrologerName,
      details: {
        recommendedDate,
        recommendedTime,
        tithi,
        nakshatra,
        suitableTimings,
        additionalInstructions: additionalInstructions || undefined,
        astrologerRemarks: astrologerRemarks || undefined,
      },
    });

    const structuredMetadata = {
      kind: 'muhurat_details',
      muhuratOrderId,
      eventName: order.event_name || 'Muhurat Service',
      teluguName: order.telugu_name || null,
      place: order.place || null,
      astrologerName,
      recommendedDate,
      recommendedTime,
      tithi,
      nakshatra,
      suitableTimings,
      additionalInstructions,
      astrologerRemarks,
      submittedAt: new Date().toISOString(),
    };

    const messageId = crypto.randomUUID();
    const now = new Date();
    const senderId = order.astrologer_id;

    await queryPostgres(
      `INSERT INTO chat_messages (
         id, consultation_id, sender_id, recipient_id, sender_role, message_type,
         content, metadata, status, created_at
       )
       VALUES ($1::uuid, $2, $3, $4, 'astrologer', 'muhurat_result', $5, $6::jsonb, 'sent', $7)`,
      [
        messageId,
        chatCons.id,
        senderId,
        order.user_id,
        structuredContent,
        JSON.stringify(structuredMetadata),
        now,
      ]
    );

    if (mongoose.connection && mongoose.connection.readyState === 1) {
      await ChatMessage.create({
        _id: messageId,
        conversationId: chatCons.id,
        consultationId: chatCons.id,
        senderId,
        senderRole: 'astrologer',
        recipientId: order.user_id,
        messageType: 'muhurat_result',
        content: structuredContent,
        metadata: structuredMetadata,
        status: 'sent',
        createdAt: now,
      }).catch(() => {});
    }

    const messageDto = {
      id: messageId,
      _id: messageId,
      consultationId: chatCons.id,
      consultation_id: chatCons.id,
      conversationId: chatCons.id,
      senderId,
      sender_id: senderId,
      recipientId: order.user_id,
      senderRole: 'astrologer',
      sender: 'astrologer',
      messageType: 'muhurat_result',
      content: structuredContent,
      text: structuredContent,
      metadata: structuredMetadata,
      status: 'sent',
      createdAt: now.toISOString(),
      created_at: now.toISOString(),
      timestamp: now.toISOString(),
    };

    const existingMem = inMemoryChatStore.get(chatCons.id) || [];
    existingMem.push(messageDto);
    inMemoryChatStore.set(chatCons.id, existingMem);

    const updatedOrder = await queryPostgresSingle(
      `UPDATE muhurat_orders
       SET recommended_muhurat_date = $1::date,
           recommended_time = $2,
           tithi = $3,
           nakshatra = $4,
           suitable_timings = $5,
           additional_instructions = $6,
           astrologer_remarks = $7,
           muhurat_submission_status = 'SUBMITTED',
           submitted_at = COALESCE(submitted_at, NOW()),
           submitted_by = COALESCE(submitted_by, $8::uuid),
           muhurat_chat_consultation_id = $9::uuid,
           status = CASE
             WHEN UPPER(status) IN ('CANCELLED', 'REFUNDED') THEN status
             ELSE 'COMPLETED'
           END,
           updated_at = NOW()
       WHERE id = $10::uuid
       RETURNING *`,
      [
        recommendedDate,
        recommendedTime,
        tithi,
        nakshatra,
        suitableTimings,
        additionalInstructions,
        astrologerRemarks,
        actorId,
        chatCons.id,
        muhuratOrderId,
      ]
    );

    const commissionResult = await this.creditMuhuratCommissionAtomic(muhuratOrderId);

    await queryPostgres(
      `INSERT INTO muhurat_booking_history (
         order_id, previous_status, new_status, actor_id, actor_role,
         previous_astrologer_id, new_astrologer_id, notes
       ) VALUES ($1, $2, 'COMPLETED', $3, $4, $5, $5, $6)`,
      [
        muhuratOrderId,
        order.status,
        actorId,
        actorRole || 'astrologer',
        order.astrologer_id,
        `Finalized Muhurat details sent to customer chat (${recommendedDate} • ${recommendedTime})`,
      ]
    ).catch(() => {});

    await queryPostgres(
      `INSERT INTO notifications (user_id, title, body, type, data)
       VALUES ($1, $2, $3, 'muhurat_details_ready', $4::jsonb)`,
      [
        order.user_id,
        'Your Auspicious Muhurat Is Ready!',
        `${astrologerName} finalized your ${order.event_name}: ${recommendedDate} (${recommendedTime}). View it in chat or My Bookings.`,
        JSON.stringify({
          muhuratOrderId,
          chatConsultationId: chatCons.id,
          astrologerId: order.astrologer_id,
          link: '/bookings?tab=muhurat',
        }),
      ]
    ).catch(() => {});

    const io = getSocketServer();
    if (io) {
      io.to(`consultation_${chatCons.id}`).emit('chat_message', messageDto);
      io.to(`user_${order.user_id}`).emit('chat_message', messageDto);
      io.to(`user_${order.user_id}`).emit('incoming_chat', messageDto);
      io.to(`user_${order.user_id}`).emit('muhurat_details_submitted', {
        muhuratOrderId,
        chatConsultationId: chatCons.id,
        details: structuredMetadata,
      });
      io.to(`user_${order.user_id}`).emit('muhurat_booking_updated', {
        muhuratOrderId,
        status: 'COMPLETED',
        muhuratSubmissionStatus: 'SUBMITTED',
      });
      io.to('role_admin').to('role_super_admin').emit('muhurat_booking_updated', {
        muhuratOrderId,
        status: 'COMPLETED',
        muhuratSubmissionStatus: 'SUBMITTED',
        vendorCommission: commissionResult.vendorCommission,
        platformCommission: commissionResult.platformCommission,
      });
    }

    const refreshedOrder = await queryPostgresSingle('SELECT * FROM muhurat_orders WHERE id = $1', [muhuratOrderId]);

    return {
      order: {
        ...refreshedOrder,
        amount: Number(refreshedOrder.amount),
        vendor_commission: Number(refreshedOrder.vendor_commission || commissionResult.vendorCommission),
        platform_commission: Number(refreshedOrder.platform_commission || commissionResult.platformCommission),
      },
      chatConsultationId: chatCons.id,
      message: messageDto,
      commission: commissionResult,
    };
  }
}
