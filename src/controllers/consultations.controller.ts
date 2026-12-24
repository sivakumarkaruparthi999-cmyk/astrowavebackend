import { Response } from 'express';
import { queryPostgres, queryPostgresSingle } from '../config/db.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { getSocketServer } from '../websocket/socket.server.js';
import { BillingService } from '../services/billing.service.js';
import { CallsService } from '../services/calls.service.js';
import { StorageService } from '../services/storage.service.js';
import { AstrologyEngineService } from '../services/astrology.service.js';
import { getPlatformBillingConfig, getConfiguredRechargePackageList } from '../services/platform-config.service.js';
import { formatPgDateIso, formatBirthTime12hStrict, normalizeBirthTime24h } from '../utils/birth-time.js';
import { ChatMessage } from '../models/mongo/ChatMessage.js';
import { inMemoryChatStore } from './chat.controller.js';
import mongoose from 'mongoose';
import crypto from 'crypto';

function formatBirthDateVerbose(dobValue?: string | Date | null): string | null {
  if (!dobValue) return null;
  const iso = formatPgDateIso(dobValue);
  if (!iso) return null;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (isNaN(parsed.getTime())) return iso || null;
  const day = parsed.getUTCDate();
  const month = parsed.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  const year = parsed.getUTCFullYear();
  return `${day} ${month}, ${year}`;
}

function formatBirthTime12h(tobValue?: string | null): string | null {
  return formatBirthTime12hStrict(tobValue);
}

function formatGenderLabel(genderValue?: string | null): string | null {
  if (!genderValue) return null;
  const normalized = String(genderValue).trim().toLowerCase();
  if (!normalized || normalized === 'prefer_not_to_say') return null;
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

async function seedInitialChatIntroMessages(params: {
  consultationId: string;
  userId: string;
  astrologerId: string;
  astrologerName: string;
  customerName: string;
  gender?: string | null;
  dateOfBirth?: string | Date | null;
  timeOfBirth?: string | null;
  placeOfBirth?: string | null;
}): Promise<void> {
  const {
    consultationId,
    userId,
    astrologerId,
    astrologerName,
    customerName,
    gender,
    dateOfBirth,
    timeOfBirth,
    placeOfBirth,
  } = params;

  try {
    const existingPg = await queryPostgresSingle(
      'SELECT COUNT(*)::int AS count FROM chat_messages WHERE consultation_id = $1',
      [consultationId]
    );
    if (Number(existingPg?.count || 0) > 0) return;

    const existingMem = inMemoryChatStore.get(consultationId);
    if (existingMem && existingMem.length > 0) return;

    const detailLines: string[] = [`Name - ${customerName || 'Seeker'}`];
    const formattedGender = formatGenderLabel(gender);
    if (formattedGender) detailLines.push(`Gender - ${formattedGender}`);
    const formattedDob = formatBirthDateVerbose(dateOfBirth);
    if (formattedDob) detailLines.push(`DOB - ${formattedDob}`);
    const formattedTob = formatBirthTime12h(timeOfBirth);
    if (formattedTob) detailLines.push(`TOB - ${formattedTob}`);
    if (placeOfBirth && String(placeOfBirth).trim()) {
      detailLines.push(`POB - ${String(placeOfBirth).trim()}`);
    }

    const introContent = `Hi ${astrologerName || 'Astrologer'},\nBelow are my details:\n\n${detailLines.join('\n')}`;
    const welcomeContent =
      'Welcome to AstroWave! Please share your question. It usually takes around 2 minutes for the astrologer to read your horoscope, so we request your patience. 🙏';

    const t1 = new Date();
    const t2 = new Date(t1.getTime() + 50);
    const introId = crypto.randomUUID();
    const welcomeId = crypto.randomUUID();

    const introMsg = {
      id: introId,
      _id: introId,
      consultationId,
      consultation_id: consultationId,
      conversationId: consultationId,
      senderId: userId,
      sender_id: userId,
      recipientId: astrologerId,
      senderRole: 'customer',
      sender: 'customer',
      messageType: 'text',
      content: introContent,
      text: introContent,
      status: 'sent',
      createdAt: t1.toISOString(),
      created_at: t1.toISOString(),
      timestamp: t1.toISOString(),
    };

    const welcomeMsg = {
      id: welcomeId,
      _id: welcomeId,
      consultationId,
      consultation_id: consultationId,
      conversationId: consultationId,
      senderId: userId,
      sender_id: userId,
      recipientId: astrologerId,
      senderRole: 'system',
      sender: 'system',
      messageType: 'system',
      type: 'system',
      content: welcomeContent,
      text: welcomeContent,
      status: 'sent',
      createdAt: t2.toISOString(),
      created_at: t2.toISOString(),
      timestamp: t2.toISOString(),
    };

    await queryPostgres(
      `INSERT INTO chat_messages (id, consultation_id, sender_id, recipient_id, sender_role, message_type, content, status, created_at)
       VALUES ($1::uuid, $2, $3, $4, 'customer', 'text', $5, 'sent', $6),
              ($7::uuid, $2, $3, $4, 'system', 'system', $8, 'sent', $9)
       ON CONFLICT (id) DO NOTHING`,
      [introId, consultationId, userId, astrologerId, introContent, t1, welcomeId, welcomeContent, t2]
    );

    if (mongoose.connection && mongoose.connection.readyState === 1) {
      await ChatMessage.insertMany([
        {
          _id: introId,
          conversationId: consultationId,
          consultationId,
          senderId: userId,
          senderRole: 'customer',
          recipientId: astrologerId,
          messageType: 'text',
          content: introContent,
          status: 'sent',
          createdAt: t1,
        },
        {
          _id: welcomeId,
          conversationId: consultationId,
          consultationId,
          senderId: userId,
          senderRole: 'system',
          recipientId: astrologerId,
          messageType: 'system',
          content: welcomeContent,
          status: 'sent',
          createdAt: t2,
        },
      ]).catch(() => {});
    }

    inMemoryChatStore.set(consultationId, [introMsg, welcomeMsg]);

    const io = getSocketServer();
    if (io) {
      io.to(`consultation_${consultationId}`).emit('chat_message', introMsg);
      io.to(`consultation_${consultationId}`).emit('chat_message', welcomeMsg);
      io.to(`user_${astrologerId}`).emit('incoming_chat', introMsg);
    }
  } catch (seedErr) {
    console.warn('[Consultations.create] Initial chat intro message seed warning:', seedErr);
  }
}

export class ConsultationsController {
  static async create(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const { astrologerId, type = 'chat' } = req.body;

      if (!userId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      if (!astrologerId) {
        res.status(400).json({ success: false, error: 'Astrologer ID is required' });
        return;
      }

      // Invariant: Customer cannot initiate a consultation with themselves
      if (userId === astrologerId) {
        res.status(400).json({ success: false, error: 'Cannot initiate consultation with yourself' });
        return;
      }

      // Check astrologer rate & availability
      const astrologer = await queryPostgresSingle(
        `SELECT id, display_name, per_minute_rate, call_per_minute_rate, hourly_rate,
                is_online, is_busy, availability_state, last_heartbeat_at, active_socket_count,
                is_chat_enabled, is_call_enabled
         FROM astrologer_profiles WHERE id = $1`,
        [astrologerId]
      );

      if (!astrologer) {
        res.status(404).json({ success: false, error: 'Astrologer not found' });
        return;
      }

      if (type === 'chat' && astrologer.is_chat_enabled === false) {
        res.status(400).json({
          success: false,
          error: 'This astrologer currently only accepts audio/video call consultations.',
        });
        return;
      }

      if ((type === 'call' || type === 'video') && astrologer.is_call_enabled === false) {
        res.status(400).json({
          success: false,
          error: 'This astrologer currently only accepts live chat consultations.',
        });
        return;
      }

      if (type === 'call' || type === 'video') {
        const io = getSocketServer();
        const liveSockets = io?.sockets?.adapter?.rooms?.get(`user_${astrologerId}`)?.size ?? 0;
        const dbSockets = Number(astrologer.active_socket_count || 0);
        const enforceStrictHeartbeat =
          process.env.NODE_ENV === 'test' || process.env.ASTROLOGER_STRICT_HEARTBEAT === 'true';
        const timeoutSeconds = Math.max(15, Number(process.env.ASTROLOGER_OFFLINE_TIMEOUT_SECONDS || 120));
        const heartbeatAgeSec = astrologer.last_heartbeat_at
          ? (Date.now() - new Date(astrologer.last_heartbeat_at).getTime()) / 1000
          : null;
        const isStaleOffline =
          enforceStrictHeartbeat &&
          astrologer.is_online &&
          !astrologer.is_busy &&
          liveSockets <= 0 &&
          dbSockets <= 0 &&
          heartbeatAgeSec !== null &&
          heartbeatAgeSec > timeoutSeconds;

        if (isStaleOffline) {
          await queryPostgres(
            `UPDATE astrologer_profiles
             SET is_online = false, is_busy = false, availability_state = 'OFFLINE', active_socket_count = 0, updated_at = NOW()
             WHERE id = $1`,
            [astrologerId]
          );
          if (io) {
            io.emit('astrologer_status_changed', {
              astrologerId,
              isOnline: false,
              isBusy: false,
              availabilityState: 'OFFLINE',
            });
          }
        }

        const effectivelyOffline =
          isStaleOffline ||
          ((astrologer.is_online === false ||
            astrologer.availability_state === 'OFFLINE' ||
            astrologer.availability_state === 'UNAVAILABLE') &&
            !astrologer.is_busy);

        if (effectivelyOffline) {
          const failureReason = isStaleOffline ? 'DEVICE_UNREACHABLE_OFFLINE' : 'ASTROLOGER_OFFLINE';
          await queryPostgres(
            `INSERT INTO consultations (
               user_id, astrologer_id, type, state, rate_per_minute,
               total_duration_seconds, duration_seconds, total_amount,
               call_failure_reason, missed_at, missed_by, end_time
             )
             VALUES ($1, $2, $3, 'ENDED', $4, 0, 0, 0.00, $5, NOW(), $2, NOW())`,
            [
              userId,
              astrologerId,
              type,
              Number(astrologer.call_per_minute_rate || astrologer.per_minute_rate || 25),
              failureReason,
            ]
          ).catch(() => {});

          res.status(400).json({
            success: false,
            code: 'ASTROLOGER_OFFLINE',
            availabilityState: astrologer.availability_state === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'OFFLINE',
            error: isStaleOffline
              ? 'Astrologer device appears switched off or unreachable right now. Please choose another astrologer or request a callback.'
              : 'Astrologer is currently offline and cannot receive calls right now.',
          });
          return;
        }
      }

      const platformConfig = await getPlatformBillingConfig();
      const chatRate = Number(astrologer.per_minute_rate);
      const callRate = Number(astrologer.call_per_minute_rate || astrologer.per_minute_rate);
      const hourlyRate = Number(astrologer.hourly_rate);
      const defaultChat = chatRate > 0 ? chatRate : (hourlyRate > 0 ? Math.round((hourlyRate / 60) * 100) / 100 : platformConfig.defaultChatRate);
      const ratePerMinute = (type === 'call' || type === 'video') ? (callRate > 0 ? callRate : platformConfig.defaultCallRate) : defaultChat;
      const minRequiredBalance = ratePerMinute * platformConfig.minConsultationMinutes;

      // Check user wallet
      const wallet = await queryPostgresSingle('SELECT balance FROM wallets WHERE user_id = $1', [userId]);
      const balance = wallet ? Number(wallet.balance) : 0;

      if (balance < minRequiredBalance) {
        res.status(400).json({
          success: false,
          error: `Insufficient wallet balance. Minimum ₹${minRequiredBalance.toFixed(2)} (${platformConfig.minConsultationMinutes} minute${platformConfig.minConsultationMinutes > 1 ? 's' : ''}) required. Current balance: ₹${balance.toFixed(2)}`,
        });
        return;
      }

      // Check if user already has an existing active or requested consultation with this astrologer
      const existing = await queryPostgresSingle(
        `SELECT * FROM consultations
         WHERE user_id = $1 AND astrologer_id = $2 AND type = $3 AND state IN ('REQUESTED', 'ACCEPTED', 'ACTIVE')
         ORDER BY created_at DESC LIMIT 1`,
        [userId, astrologerId, type]
      );

      if (existing) {
        const existingDetails = await queryPostgresSingle(
          `SELECT p.full_name, p.avatar_url, p.gender,
                  COALESCE(p.date_of_birth, ukp.birth_date) AS date_of_birth,
                  COALESCE(p.time_of_birth, ukp.birth_time) AS time_of_birth,
                  COALESCE(p.place_of_birth, ukp.birth_place) AS place_of_birth
           FROM users u
           LEFT JOIN profiles p ON u.id = p.id
           LEFT JOIN LATERAL (
             SELECT birth_date, birth_time, birth_place
             FROM user_kundli_profiles
             WHERE user_id = u.id
             ORDER BY created_at DESC
             LIMIT 1
           ) ukp ON true
           WHERE u.id = $1`,
          [userId]
        );
        const formattedDob = formatPgDateIso(existingDetails?.date_of_birth) || null;

        if ((existing.type || type) === 'chat') {
          await seedInitialChatIntroMessages({
            consultationId: existing.id,
            userId,
            astrologerId,
            astrologerName: astrologer.display_name || 'Astrologer',
            customerName: existingDetails?.full_name || 'Seeker',
            gender: existingDetails?.gender,
            dateOfBirth: existingDetails?.date_of_birth,
            timeOfBirth: existingDetails?.time_of_birth,
            placeOfBirth: existingDetails?.place_of_birth,
          });
        }

        const [activeOther, queuePosRes] = await Promise.all([
          queryPostgresSingle(
            `SELECT id, type FROM consultations WHERE astrologer_id = $1 AND state IN ('ACTIVE', 'ACCEPTED') AND id != $2 LIMIT 1`,
            [astrologerId, existing.id]
          ),
          queryPostgresSingle(
            `SELECT COUNT(*)::int AS pos FROM consultations WHERE astrologer_id = $1 AND state = 'REQUESTED' AND created_at <= $2`,
            [astrologerId, existing.created_at || new Date()]
          ),
        ]);
        const isBusyWithOther = Boolean(astrologer.is_busy && activeOther) || Boolean(activeOther);
        const queuePosition = Math.max(1, Number(queuePosRes?.pos || 1));

        if (existing.state === 'REQUESTED') {
          const io = getSocketServer();
          if (io) {
            const socketPayload = {
              id: existing.id,
              consultationId: existing.id,
              userId: userId,
              customerId: userId,
              senderId: userId,
              user_id: userId,
              customer_id: userId,
              customerName: existingDetails?.full_name || 'Customer',
              customerDob: formattedDob,
              customer_dob: formattedDob,
              customerBirthTime: existingDetails?.time_of_birth || null,
              customerBirthPlace: existingDetails?.place_of_birth || null,
              astrologerId: astrologerId,
              type: existing.type || type,
              status: 'REQUESTED',
              ratePerMinute: Number(existing.rate_per_minute || ratePerMinute),
              createdAt: existing.created_at || new Date().toISOString(),
            };
            io.to(`user_${astrologerId}`).emit('consultation_requested', socketPayload);
            io.to(`user_${astrologerId}`).emit('incoming_consultation', socketPayload);
            if (isBusyWithOther) {
              io.to(`user_${astrologerId}`).emit('user_waiting_alert', {
                consultationId: existing.id,
                customerId: userId,
                customerName: existingDetails?.full_name || 'Customer',
                customerDob: formattedDob,
                customer_dob: formattedDob,
                type: existing.type || type,
                waitingNotice: `${existingDetails?.full_name || 'Customer'} is waiting for a return ${(existing.type || type).toUpperCase()}!`,
                activeType: activeOther?.type || 'call',
                createdAt: existing.created_at || new Date().toISOString(),
              });
            }
          }
        }
        res.status(200).json({
          success: true,
          message: 'Existing ongoing or requested consultation resumed',
          data: {
            ...existing,
            customer_name: existingDetails?.full_name || undefined,
            customer_dob: formattedDob,
            customer_birth_time: existingDetails?.time_of_birth || null,
            customer_birth_place: existingDetails?.place_of_birth || null,
            astrologer_is_busy: isBusyWithOther,
            queue_position: queuePosition,
          },
        });
        return;
      }

      const consultation = await queryPostgresSingle(
        `INSERT INTO consultations (user_id, astrologer_id, type, state, rate_per_minute)
         VALUES ($1, $2, $3, 'REQUESTED', $4)
         RETURNING *`,
        [userId, astrologerId, type, ratePerMinute]
      );

      // Check if astrologer is currently engaged in another call or chat
      const activeConsultation = await queryPostgresSingle(
        `SELECT id, type FROM consultations WHERE astrologer_id = $1 AND state IN ('ACTIVE', 'ACCEPTED') LIMIT 1`,
        [astrologerId]
      );
      const isCurrentlyEngaged = Boolean(astrologer.is_busy || activeConsultation);

      // Customer profile for rich notification & astrologer birth-details preview
      const userProfile = await queryPostgresSingle(
        `SELECT p.full_name, p.avatar_url, p.gender,
                COALESCE(p.date_of_birth, ukp.birth_date) AS date_of_birth,
                COALESCE(p.time_of_birth, ukp.birth_time) AS time_of_birth,
                COALESCE(p.place_of_birth, ukp.birth_place) AS place_of_birth
         FROM users u
         LEFT JOIN profiles p ON u.id = p.id
         LEFT JOIN LATERAL (
           SELECT birth_date, birth_time, birth_place
           FROM user_kundli_profiles
           WHERE user_id = u.id
           ORDER BY created_at DESC
           LIMIT 1
         ) ukp ON true
         WHERE u.id = $1`,
        [userId]
      );
      const customerName = userProfile?.full_name || 'Customer';
      const customerDob = formatPgDateIso(userProfile?.date_of_birth) || null;

      if (type === 'chat') {
        await seedInitialChatIntroMessages({
          consultationId: consultation.id,
          userId,
          astrologerId,
          astrologerName: astrologer.display_name || 'Astrologer',
          customerName,
          gender: userProfile?.gender,
          dateOfBirth: userProfile?.date_of_birth,
          timeOfBirth: userProfile?.time_of_birth,
          placeOfBirth: userProfile?.place_of_birth,
        });
      }

      // Create notification for astrologer in database
      await queryPostgres(
        `INSERT INTO notifications (user_id, title, body, type, data)
         VALUES ($1, 'New Consultation Request', $2, 'consultation', $3)`,
        [
          astrologerId,
          `${customerName} is requesting a ${type} consultation with you.`,
          JSON.stringify({ consultationId: consultation.id, customerName, customerDob, type }),
        ]
      );

      // Emit realtime socket event ONLY to the targeted astrologer and customer
      const io = getSocketServer();
      if (io) {
        const socketPayload = {
          id: consultation.id,
          consultationId: consultation.id,
          userId: userId,
          customerId: userId,
          senderId: userId,
          user_id: userId,
          customer_id: userId,
          customerName: customerName,
          customerDob: customerDob,
          customer_dob: customerDob,
          customerBirthTime: userProfile?.time_of_birth || null,
          customerBirthPlace: userProfile?.place_of_birth || null,
          astrologerId: astrologerId,
          type: type,
          status: 'REQUESTED',
          ratePerMinute: ratePerMinute,
          createdAt: consultation.created_at || new Date().toISOString(),
        };
        io.to(`user_${astrologerId}`).emit('consultation_requested', socketPayload);
        io.to(`user_${astrologerId}`).emit('incoming_consultation', socketPayload);
        io.to(`user_${userId}`).emit('consultation_requested', socketPayload);

        // If the astrologer is already engaged in a call or chat, send an explicit reminder alert
        if (isCurrentlyEngaged) {
          io.to(`user_${astrologerId}`).emit('user_waiting_alert', {
            consultationId: consultation.id,
            customerId: userId,
            customerName: customerName,
            customerDob: customerDob,
            customer_dob: customerDob,
            type: type,
            waitingNotice: `${customerName} is waiting for you! (Requested: ${type.toUpperCase()})`,
            activeType: activeConsultation?.type || 'call',
            createdAt: consultation.created_at || new Date().toISOString(),
          });
        }
      }

      const countRes = await queryPostgresSingle(
        `SELECT COUNT(*)::int AS count FROM consultations WHERE astrologer_id = $1 AND state = 'REQUESTED'`,
        [astrologerId]
      );
      const queuePosition = Math.max(1, Number(countRes?.count || 1));

      if (io) {
        io.emit('astrologer_status_changed', {
          astrologerId,
          isBusy: isCurrentlyEngaged,
          activeConsultationType: activeConsultation?.type || type,
          waitingUsersCount: queuePosition,
        });
      }

      res.status(201).json({
        success: true,
        message: 'Consultation requested successfully',
        data: {
          ...consultation,
          astrologer_is_busy: isCurrentlyEngaged,
          queue_position: queuePosition,
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async accept(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const astrologerId = req.user?.userId;
      const { id } = req.params;

      const consultation = await queryPostgresSingle(
        `UPDATE consultations
         SET state = 'ACCEPTED',
             updated_at = NOW()
         WHERE id = $1 AND astrologer_id = $2 AND state IN ('REQUESTED', 'ACCEPTED')
         RETURNING *`,
        [id, astrologerId]
      );

      if (!consultation) {
        res.status(404).json({ success: false, error: 'Consultation not found or not in REQUESTED/ACCEPTED state' });
        return;
      }

      await queryPostgres('UPDATE astrologer_profiles SET is_busy = true WHERE id = $1', [astrologerId]);

      if (consultation.muhurat_order_id) {
        await queryPostgres(
          `UPDATE muhurat_orders SET consultation_status = 'ACCEPTED', updated_at = NOW() WHERE id = $1`,
          [consultation.muhurat_order_id]
        ).catch(() => {});
      }

      // Notify customer
      await queryPostgres(
        `INSERT INTO notifications (user_id, title, body, type, data)
         VALUES ($1, 'Consultation Accepted', 'The astrologer has accepted your consultation request.', 'consultation', $2)`,
        [consultation.user_id, JSON.stringify({ consultationId: consultation.id })]
      );

      const io = getSocketServer();
      if (io) {
        const acceptPayload = {
          consultationId: consultation.id,
          status: 'ACCEPTED',
          billingMode: consultation.billing_mode || 'PER_MINUTE',
          muhuratOrderId: consultation.muhurat_order_id || null,
          includedDurationSeconds: consultation.included_duration_seconds || null,
          consumedDurationSeconds: consultation.consumed_duration_seconds || 0,
          astrologerJoined: Boolean(consultation.astrologer_joined_at),
          startTime: consultation.start_time || null,
          ratePerMinute: Number(consultation.rate_per_minute),
        };
        io.to(`consultation_${consultation.id}`).emit('consultation_accepted', acceptPayload);
        io.to(`consultation_${consultation.id}`).emit('consultation_started', acceptPayload);
        io.to(`user_${consultation.user_id}`).emit('consultation_accepted', acceptPayload);
        io.to(`user_${consultation.user_id}`).emit('consultation_started', acceptPayload);
        io.to(`user_${astrologerId}`).emit('consultation_accepted', acceptPayload);
        io.to(`user_${astrologerId}`).emit('consultation_started', acceptPayload);

        io.emit('astrologer_status_changed', {
          astrologerId,
          isBusy: true,
          activeConsultationType: consultation.type,
          waitingUsersCount: 0,
        });
      }

      res.status(200).json({ success: true, message: 'Consultation accepted', data: consultation });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async start(req: AuthenticatedRequest, res: Response): Promise<void> {
    return ConsultationsController.accept(req, res);
  }

  static async end(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const callerUserId = req.user?.userId;
      const callerRole = req.user?.role;

      if (!callerUserId) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }

      const rawDuration = req.body.durationSeconds !== undefined
        ? req.body.durationSeconds
        : req.body.actual_duration_seconds;

      const durationSeconds = rawDuration !== undefined ? Number(rawDuration) : undefined;
      const idempotencyKey = req.body.idempotencyKey;

      const billing = await BillingService.endAndBillConsultation({
        consultationId: id,
        callerUserId,
        callerRole,
        durationSeconds,
        idempotencyKey,
      });

      // If call recording is provided during consultation end, persist it
      if (req.body.recordingUrl || req.body.audioBase64) {
        try {
          let recUrl = req.body.recordingUrl;
          let calculatedSize = 0;
          if (req.body.audioBase64) {
            const fileName = `call_${id}_${Date.now()}.webm`;
            recUrl = await StorageService.saveBase64Audio(fileName, req.body.audioBase64);
            calculatedSize = Math.round((req.body.audioBase64.length * 3) / 4);
          }
          if (recUrl) {
            await CallsService.saveCallRecording({
              consultationId: id,
              callerId: callerUserId,
              recordingUrl: recUrl,
              fileSize: calculatedSize,
              durationSeconds: durationSeconds || 0,
            });
          }
        } catch (recErr) {
          console.warn('[Consultations.end] Call recording persistence warning:', recErr);
        }
      }

      const finalized = await queryPostgresSingle('SELECT * FROM consultations WHERE id = $1', [id]);

      res.status(200).json({
        success: true,
        message: 'Consultation ended and settled successfully',
        data: finalized,
        billing,
      });
    } catch (err: any) {
      if (err?.message && err.message.startsWith('Unauthorized')) {
        res.status(403).json({ success: false, error: err.message });
        return;
      }
      res.status(400).json({ success: false, error: (err as Error).message });
    }
  }

  static async getById(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const callerId = req.user?.userId;
      const callerRole = req.user?.role?.toLowerCase();

      if (!callerId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      const consultation = await queryPostgresSingle(
        `SELECT c.*,
                cp.full_name AS customer_name, cp.avatar_url AS customer_avatar,
                COALESCE(cp.gender, ukp.gender) AS customer_gender,
                COALESCE(cp.date_of_birth, ukp.birth_date) AS customer_dob,
                COALESCE(cp.time_of_birth, ukp.birth_time) AS customer_birth_time,
                COALESCE(cp.place_of_birth, ukp.birth_place) AS customer_birth_place,
                ap.display_name AS astrologer_name, app.avatar_url AS astrologer_avatar,
                (EXISTS (
                  SELECT 1 FROM consultations ac
                  WHERE ac.astrologer_id = c.astrologer_id
                    AND ac.state IN ('ACTIVE', 'ACCEPTED')
                    AND ac.id != c.id
                )) AS astrologer_is_busy,
                (SELECT COUNT(*)::int FROM consultations q
                 WHERE q.astrologer_id = c.astrologer_id
                   AND q.state = 'REQUESTED'
                   AND q.created_at <= c.created_at) AS queue_position
         FROM consultations c
         LEFT JOIN profiles cp ON c.user_id = cp.id
         LEFT JOIN LATERAL (
           SELECT gender, birth_date, birth_time, birth_place
           FROM user_kundli_profiles
           WHERE user_id = c.user_id
           ORDER BY created_at DESC
           LIMIT 1
         ) ukp ON true
         LEFT JOIN astrologer_profiles ap ON c.astrologer_id = ap.id
         LEFT JOIN profiles app ON c.astrologer_id = app.id
         WHERE c.id = $1`,
        [id]
      );

      if (!consultation) {
        res.status(404).json({ success: false, error: 'Consultation not found' });
        return;
      }

      // Object-Level Authorization: Caller must be the customer, the assigned astrologer, or an admin
      const isCustomer = consultation.user_id === callerId;
      const isAstrologer = consultation.astrologer_id === callerId;
      const isAdmin = callerRole === 'admin' || callerRole === 'super_admin';

      if (!isCustomer && !isAstrologer && !isAdmin) {
        res.status(403).json({ success: false, error: 'Forbidden: You are not authorized to view this consultation' });
        return;
      }

      res.status(200).json({ success: true, data: consultation });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listUserHistory(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const role = req.user?.role;
      const { state } = req.query;

      let sql = `
        SELECT c.*,
               cp.full_name AS customer_name, cp.avatar_url AS customer_avatar,
               COALESCE(cp.date_of_birth, ukp.birth_date) AS customer_dob,
               COALESCE(cp.time_of_birth, ukp.birth_time) AS customer_birth_time,
               COALESCE(cp.place_of_birth, ukp.birth_place) AS customer_birth_place,
               ap.display_name AS astrologer_name, app.avatar_url AS astrologer_avatar
        FROM consultations c
        LEFT JOIN profiles cp ON c.user_id = cp.id
        LEFT JOIN LATERAL (
          SELECT birth_date, birth_time, birth_place
          FROM user_kundli_profiles
          WHERE user_id = c.user_id
          ORDER BY created_at DESC
          LIMIT 1
        ) ukp ON true
        LEFT JOIN astrologer_profiles ap ON c.astrologer_id = ap.id
        LEFT JOIN profiles app ON c.astrologer_id = app.id
      `;

      const params: any[] = [userId];
      if (role === 'astrologer') {
        sql += ` WHERE c.astrologer_id = $1`;
      } else {
        sql += ` WHERE c.user_id = $1`;
      }

      if (state) {
        if (state === 'REQUESTED' || state === 'pending') {
          sql += ` AND c.state IN ('REQUESTED', 'ACCEPTED')`;
        } else {
          params.push(state);
          sql += ` AND c.state = $${params.length}`;
        }
      }

      sql += ` ORDER BY c.created_at DESC LIMIT 50`;

      const list = await queryPostgres(sql, params);
      res.status(200).json({ success: true, data: list || [] });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async getCustomerKundli(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const callerId = req.user?.userId;
      const callerRole = req.user?.role;
      const { id } = req.params;
      const allowApproximate = String(req.query.approximate || '').toLowerCase() === 'true';

      const row = await queryPostgresSingle(
        `SELECT c.id, c.user_id, c.astrologer_id,
                cp.full_name AS customer_name,
                cp.gender AS profile_gender,
                cp.latitude AS profile_latitude,
                cp.longitude AS profile_longitude,
                cp.timezone AS profile_timezone,
                cp.birth_time_unknown AS profile_birth_time_unknown,
                COALESCE(cp.date_of_birth, ukp.birth_date) AS raw_birth_date,
                COALESCE(cp.time_of_birth, ukp.birth_time) AS raw_birth_time,
                COALESCE(cp.place_of_birth, ukp.birth_place) AS raw_birth_place,
                ukp.name AS kundli_name,
                ukp.gender AS kundli_gender,
                ukp.latitude AS ukp_latitude,
                ukp.longitude AS ukp_longitude,
                ukp.timezone AS ukp_timezone,
                ukp.ayanamsha AS ukp_ayanamsha,
                ukp.birth_time_unknown AS ukp_birth_time_unknown
         FROM consultations c
         LEFT JOIN profiles cp ON c.user_id = cp.id
         LEFT JOIN LATERAL (
           SELECT name, gender, birth_date, birth_time, birth_place, latitude, longitude, timezone, ayanamsha, birth_time_unknown
           FROM user_kundli_profiles
           WHERE user_id = c.user_id
           ORDER BY created_at DESC
           LIMIT 1
         ) ukp ON true
         WHERE c.id = $1`,
        [id]
      );

      if (!row) {
        res.status(404).json({ success: false, error: 'Consultation not found' });
        return;
      }

      const isCustomer = row.user_id === callerId;
      const isAstrologer = row.astrologer_id === callerId;
      const isAdmin = callerRole === 'admin' || callerRole === 'super_admin';
      if (!isCustomer && !isAstrologer && !isAdmin) {
        res.status(403).json({ success: false, error: 'Forbidden' });
        return;
      }

      const customerName = row.customer_name || row.kundli_name || 'Customer';
      const birthPlace = row.raw_birth_place ? String(row.raw_birth_place).trim() : '';
      const birthDateIso = formatPgDateIso(row.raw_birth_date);
      const exactBirthTime24 = normalizeBirthTime24h(row.raw_birth_time, false);
      const isMarkedUnknown = Boolean(row.profile_birth_time_unknown || row.ukp_birth_time_unknown);

      if (!/^\d{4}-\d{2}-\d{2}$/.test(birthDateIso) || isNaN(Date.parse(birthDateIso))) {
        res.status(200).json({
          success: true,
          data: {
            customerName,
            dateOfBirth: 'Not provided',
            birthDateIso: null,
            birthTime: formatBirthTime12h(exactBirthTime24) || 'Not provided',
            birthTime24: exactBirthTime24,
            birthPlace: birthPlace || 'Not provided',
            timezone: row.ukp_timezone || row.profile_timezone || 'Asia/Kolkata',
            latitude: 20.5937,
            longitude: 78.9629,
            rashi: 'Birth details pending',
            nakshatra: 'N/A',
            lagna: 'Birth details pending',
            sunSign: 'N/A',
            planets: [],
            dashas: [],
            doshas: [],
            hasBirthData: false,
            hasBirthTime: Boolean(exactBirthTime24),
            birthTimeMissing: !exactBirthTime24,
            birthTimeUnknown: isMarkedUnknown,
            isApproximateTime: false,
          },
        });
        return;
      }

      // Resolve coordinates (stored profile/ukp coordinates first, then city lookup, else India center)
      const CITY_COORDS: Record<string, [number, number]> = {
        tuni: [17.357, 82.548],
        narsipatnam: [17.667, 82.612],
        visakhapatnam: [17.6868, 83.2185],
        vizag: [17.6868, 83.2185],
        kakinada: [16.9891, 82.2475],
        rajahmundry: [17.0005, 81.804],
        vijayawada: [16.5062, 80.648],
        guntur: [16.3067, 80.4365],
        tirupati: [13.6288, 79.4192],
        hyderabad: [17.385, 78.4867],
        warangal: [17.9689, 79.5941],
        mumbai: [19.076, 72.8777],
        delhi: [28.6139, 77.209],
        bengaluru: [12.9716, 77.5946],
        bangalore: [12.9716, 77.5946],
        chennai: [13.0827, 80.2707],
        kolkata: [22.5726, 88.3639],
        pune: [18.5204, 73.8567],
        ahmedabad: [23.0225, 72.5714],
        jaipur: [26.9124, 75.7873],
      };

      const storedLat = Number(row.ukp_latitude ?? row.profile_latitude);
      const storedLng = Number(row.ukp_longitude ?? row.profile_longitude);
      let latitude = storedLat;
      let longitude = storedLng;
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || (latitude === 0 && longitude === 0)) {
        const lowerPlace = birthPlace.toLowerCase();
        const cityEntry = Object.entries(CITY_COORDS).find(([city]) => lowerPlace.includes(city));
        latitude = cityEntry ? cityEntry[1][0] : 20.5937;
        longitude = cityEntry ? cityEntry[1][1] : 78.9629;
      }

      const timezone = row.ukp_timezone || row.profile_timezone || 'Asia/Kolkata';

      // NEVER silently substitute missing birth time with 12:00 unless explicit approximate=true fallback is requested
      if (!exactBirthTime24 && !allowApproximate) {
        res.status(200).json({
          success: true,
          data: {
            customerName,
            dateOfBirth: formatBirthDateVerbose(birthDateIso) || birthDateIso,
            birthDateIso,
            birthTime: null,
            birthTime24: null,
            birthPlace: birthPlace || 'India',
            timezone,
            latitude,
            longitude,
            rashi: 'Birth time required',
            nakshatra: 'N/A',
            lagna: 'Birth time required',
            sunSign: 'N/A',
            planets: [],
            dashas: [],
            doshas: [],
            hasBirthData: true,
            hasBirthTime: false,
            birthTimeMissing: true,
            birthTimeUnknown: isMarkedUnknown,
            isApproximateTime: false,
          },
        });
        return;
      }

      const effectiveBirthTime24 = exactBirthTime24 || '12:00';
      const isApproximate = !exactBirthTime24 && allowApproximate;

      const generated = AstrologyEngineService.generateKundli({
        name: customerName,
        gender: row.profile_gender || row.kundli_gender || undefined,
        birthDate: birthDateIso,
        birthTime: effectiveBirthTime24,
        birthPlace: birthPlace || 'India',
        latitude,
        longitude,
        timezone,
        ayanamsha: row.ukp_ayanamsha || 'LAHIRI',
      });

      const RASHI_LABEL: Record<string, string> = {
        Mesha: 'Aries (Mesha)',
        Vrishabha: 'Taurus (Vrishabha)',
        Mithuna: 'Gemini (Mithuna)',
        Karka: 'Cancer (Karka)',
        Simha: 'Leo (Simha)',
        Kanya: 'Virgo (Kanya)',
        Tula: 'Libra (Tula)',
        Vrishchika: 'Scorpio (Vrishchika)',
        Dhanu: 'Sagittarius (Dhanu)',
        Makara: 'Capricorn (Makara)',
        Kumbha: 'Aquarius (Kumbha)',
        Meena: 'Pisces (Meena)',
      };

      const lagnaRashiNumber = Number(generated.lagna.rashiNumber || 1);
      const planetsArray = Object.entries(generated.planets || {}).map(([planetName, p]: [string, any]) => {
        const degInSign = Number(p.siderealLongitude || 0) % 30;
        const degInt = Math.floor(degInSign);
        const minInt = Math.floor((degInSign % 1) * 60);
        const house = (((Number(p.rashiNumber || 1) - lagnaRashiNumber) + 12) % 12) + 1;
        const nakOffset = Number(p.siderealLongitude || 0) % (360 / 27);
        const pada = Math.min(4, Math.max(1, Math.floor(nakOffset / (360 / 108)) + 1));
        return {
          planet: planetName,
          rashi: RASHI_LABEL[p.rashi] || p.rashi,
          degree: `${String(degInt).padStart(2, '0')}° ${String(minInt).padStart(2, '0')}'`,
          house,
          isRetrograde: Boolean(p.isRetrograde),
          nakshatra: p.nakshatra,
          pada,
        };
      });

      const sunPlanet: any = generated.planets?.Sun;
      const sunSignLabel = sunPlanet?.rashi ? RASHI_LABEL[sunPlanet.rashi] || sunPlanet.rashi : 'Unknown';

      const nowMs = Date.now();
      const timeline = generated.dashas?.timeline || [];
      const currentDasha = generated.dashas?.currentDasha;
      const dashas = timeline.map((d: any) => {
        const startMs = Date.parse(d.startDate);
        const endMs = Date.parse(d.endDate);
        const isCurrent =
          currentDasha?.lord === d.lord && currentDasha?.startDate === d.startDate
            ? true
            : Number.isFinite(startMs) && Number.isFinite(endMs) && nowMs >= startMs && nowMs <= endMs;
        return {
          planet: d.lord,
          startDate: d.startDate,
          endDate: d.endDate,
          isCurrent,
        };
      });

      const mangal = generated.doshas?.mangalDosha;
      const kaalSarp = generated.doshas?.kaalSarpDosha;
      const doshas = [
        {
          name: 'Manglik Dosha',
          isPresent: Boolean(mangal?.hasMangalDosha),
          severity: mangal?.severity || 'None',
          remedy: mangal?.hasMangalDosha
            ? `Mars placed in House ${mangal.houseFromLagna} from Lagna. Reciting Hanuman Chalisa on Tuesdays and Mars remedies are recommended.`
            : mangal?.isCancelled
            ? `Mars in House ${mangal.houseFromLagna} has natural Dosha cancellation.`
            : 'No Manglik affliction detected.',
        },
        {
          name: 'Kaal Sarp Dosha',
          isPresent: Boolean(kaalSarp?.hasKaalSarpDosha),
          severity: kaalSarp?.hasKaalSarpDosha ? 'Active' : 'None',
          remedy: kaalSarp?.description || 'Planets balanced across Rahu-Ketu axis.',
        },
      ];

      res.status(200).json({
        success: true,
        data: {
          customerName,
          dateOfBirth: formatBirthDateVerbose(birthDateIso) || birthDateIso,
          birthDateIso,
          birthTime: exactBirthTime24 ? (formatBirthTime12h(exactBirthTime24) || exactBirthTime24) : 'Approximate (12:00 PM Solar)',
          birthTime24: effectiveBirthTime24,
          birthPlace: birthPlace || 'India',
          timezone,
          latitude,
          longitude,
          rashi: `${generated.moonDetails.rashiEnglish} (${generated.moonDetails.rashiSanskrit})`,
          nakshatra: `${generated.moonDetails.nakshatra} (Pada ${generated.moonDetails.pada})`,
          lagna: `${generated.lagna.rashiEnglish} (${generated.lagna.rashiSanskrit})`,
          sunSign: sunSignLabel,
          planets: planetsArray,
          dashas,
          doshas,
          d1Chart: generated.charts?.d1 || {},
          hasBirthData: true,
          hasBirthTime: Boolean(exactBirthTime24),
          birthTimeMissing: !exactBirthTime24,
          birthTimeUnknown: isMarkedUnknown,
          isApproximateTime: isApproximate,
          birthInputMeta: generated.birthInputMeta,
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  /**
   * Allows the assigned astrologer (or customer/admin) to update exact birth date, time, place, or timezone
   * (or explicitly mark birth time unknown) and immediately recalculate the consultation Kundali.
   */
  static async saveCustomerKundliBirthDetails(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const callerId = req.user?.userId;
      const callerRole = req.user?.role;
      const { id } = req.params;
      const {
        birthDate,
        birthTime,
        birthPlace,
        timezone = 'Asia/Kolkata',
        latitude,
        longitude,
        birthTimeUnknown = false,
        generateApproximateIfUnknown = false,
      } = req.body || {};

      const consultation = await queryPostgresSingle<{ id: string; user_id: string; astrologer_id: string }>(
        'SELECT id, user_id, astrologer_id FROM consultations WHERE id = $1',
        [id]
      );
      if (!consultation) {
        res.status(404).json({ success: false, error: 'Consultation not found' });
        return;
      }

      const isAuthorized =
        consultation.user_id === callerId ||
        consultation.astrologer_id === callerId ||
        ['admin', 'super_admin'].includes(callerRole || '');
      if (!isAuthorized) {
        res.status(403).json({ success: false, error: 'Forbidden' });
        return;
      }

      const normalizedDob = birthDate ? formatPgDateIso(birthDate) : null;
      if (normalizedDob && isNaN(Date.parse(normalizedDob))) {
        res.status(400).json({ success: false, error: 'Invalid birthDate format (expected YYYY-MM-DD)' });
        return;
      }

      let normalizedTime24: string | null = null;
      if (!birthTimeUnknown && birthTime !== undefined && birthTime !== null && String(birthTime).trim() !== '') {
        normalizedTime24 = normalizeBirthTime24h(birthTime, true);
        if (!normalizedTime24) {
          res.status(400).json({ success: false, error: 'Invalid birthTime format (expected HH:mm or hh:mm AM/PM)' });
          return;
        }
      }

      if (!birthTimeUnknown && !normalizedTime24) {
        res.status(400).json({
          success: false,
          error: 'Please enter the exact birth time or mark birth time as unknown.',
        });
        return;
      }

      const cleanPlace = birthPlace !== undefined ? String(birthPlace).trim() : null;
      const cleanTz = String(timezone || 'Asia/Kolkata').trim();
      const latNum = latitude !== undefined && latitude !== null ? Number(latitude) : null;
      const lngNum = longitude !== undefined && longitude !== null ? Number(longitude) : null;

      await queryPostgres(
        `UPDATE profiles
         SET date_of_birth = COALESCE($1, date_of_birth),
             time_of_birth = CASE WHEN $2::boolean THEN NULL ELSE COALESCE($3::time, time_of_birth) END,
             birth_time_unknown = $2,
             place_of_birth = COALESCE($4, place_of_birth),
             timezone = COALESCE($5, timezone),
             latitude = COALESCE($6, latitude),
             longitude = COALESCE($7, longitude),
             updated_at = NOW()
         WHERE id = $8`,
        [
          normalizedDob,
          Boolean(birthTimeUnknown),
          normalizedTime24,
          cleanPlace || null,
          cleanTz,
          Number.isFinite(latNum as number) ? latNum : null,
          Number.isFinite(lngNum as number) ? lngNum : null,
          consultation.user_id,
        ]
      );

      if (normalizedDob && cleanPlace) {
        await queryPostgres(
          `INSERT INTO user_kundli_profiles (
             user_id, name, birth_date, birth_time, birth_time_unknown, birth_place,
             latitude, longitude, timezone, ayanamsha
           )
           SELECT u.id, COALESCE(p.full_name, 'Customer'), $2, $3, $4, $5, $6, $7, $8, 'LAHIRI'
           FROM users u
           LEFT JOIN profiles p ON p.id = u.id
           WHERE u.id = $1`,
          [
            consultation.user_id,
            normalizedDob,
            normalizedTime24,
            Boolean(birthTimeUnknown),
            cleanPlace,
            Number.isFinite(latNum as number) ? latNum : null,
            Number.isFinite(lngNum as number) ? lngNum : null,
            cleanTz,
          ]
        ).catch(() => {});
      }

      if (birthTimeUnknown && generateApproximateIfUnknown) {
        req.query = { ...req.query, approximate: 'true' };
      }

      await ConsultationsController.getCustomerKundli(req, res);
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async requestCallback(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }
      const { astrologerId, consultationType = 'call', notes, preferredTime } = req.body || {};
      if (!astrologerId) {
        res.status(400).json({ success: false, error: 'astrologerId is required' });
        return;
      }

      const [customer, astrologer] = await Promise.all([
        queryPostgresSingle('SELECT u.phone, p.full_name FROM users u LEFT JOIN profiles p ON p.id = u.id WHERE u.id = $1', [userId]),
        queryPostgresSingle('SELECT id, display_name FROM astrologer_profiles WHERE id = $1', [astrologerId]),
      ]);

      if (!astrologer) {
        res.status(404).json({ success: false, error: 'Astrologer not found' });
        return;
      }

      const inserted = await queryPostgresSingle(
        `INSERT INTO callback_requests (
           user_id, astrologer_id, channel, notes, status
         )
         VALUES ($1, $2, $3, $4, 'PENDING')
         RETURNING *, channel AS consultation_type`,
        [
          userId,
          astrologerId,
          consultationType === 'video' ? 'video' : 'call',
          preferredTime
            ? `Preferred time: ${String(preferredTime).trim()}${notes ? ` • ${String(notes).trim()}` : ''}`
            : notes
            ? String(notes).trim()
            : null,
        ]
      );

      await queryPostgres(
        `INSERT INTO notifications (user_id, title, body, type, data)
         VALUES ($1, $2, $3, 'callback_request', $4)`,
        [
          astrologerId,
          'New Callback Request',
          `${customer?.full_name || 'A customer'} requested a callback while you were unavailable.`,
          JSON.stringify({ callbackRequestId: inserted.id, link: '/dashboard' }),
        ]
      ).catch(() => {});

      const io = getSocketServer();
      if (io) {
        io.to(`user_${astrologerId}`).emit('callback_request_created', {
          callbackRequest: inserted,
        });
      }

      res.status(201).json({
        success: true,
        message: 'Callback request sent to astrologer',
        data: inserted,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listAstrologerCallbacks(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }
      const rows = await queryPostgres(
        `SELECT cr.*,
                cr.channel AS consultation_type,
                p.full_name AS customer_name,
                p.full_name AS profile_name,
                u.phone AS customer_phone
         FROM callback_requests cr
         LEFT JOIN users u ON u.id = cr.user_id
         LEFT JOIN profiles p ON p.id = cr.user_id
         WHERE cr.astrologer_id = $1
         ORDER BY cr.created_at DESC
         LIMIT 50`,
        [userId]
      );
      res.status(200).json({ success: true, data: rows || [] });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async updateCallbackStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const role = req.user?.role;
      const { id } = req.params;
      const { status } = req.body || {};

      if (!userId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }
      const statusMap: Record<string, string> = {
        pending: 'PENDING',
        scheduled: 'PENDING',
        completed: 'CALLED_BACK',
        called_back: 'CALLED_BACK',
        done: 'CALLED_BACK',
        cancelled: 'CANCELLED',
        expired: 'EXPIRED',
      };
      const dbStatus = statusMap[String(status || '').trim().toLowerCase()];
      if (!dbStatus) {
        res.status(400).json({ success: false, error: 'Invalid callback status' });
        return;
      }

      const existing = await queryPostgresSingle('SELECT * FROM callback_requests WHERE id = $1', [id]);
      if (!existing) {
        res.status(404).json({ success: false, error: 'Callback request not found' });
        return;
      }
      const isAdmin = role === 'admin' || role === 'super_admin';
      if (existing.astrologer_id !== userId && existing.user_id !== userId && !isAdmin) {
        res.status(403).json({ success: false, error: 'Forbidden' });
        return;
      }

      const updated = await queryPostgresSingle(
        `UPDATE callback_requests
         SET status = $1,
             updated_at = NOW()
         WHERE id = $2
         RETURNING *, channel AS consultation_type`,
        [dbStatus, id]
      );

      res.status(200).json({ success: true, data: updated });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async pauseForRecharge(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const { id } = req.params;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      const consultation = await queryPostgresSingle('SELECT * FROM consultations WHERE id = $1', [id]);
      if (!consultation) {
        res.status(404).json({ success: false, error: 'Consultation not found' });
        return;
      }
      if (consultation.user_id !== userId) {
        res.status(403).json({ success: false, error: 'Forbidden' });
        return;
      }
      if (['ENDED', 'CANCELLED', 'EXPIRED', 'REFUNDED'].includes(consultation.state)) {
        res.status(400).json({ success: false, error: `Consultation is already ${consultation.state}` });
        return;
      }
      if (consultation.billing_mode === 'MUHURAT_INCLUDED_CONSULTATION') {
        res.status(200).json({
          success: true,
          data: { consultationId: id, isPaused: false, billingMode: 'MUHURAT_INCLUDED_CONSULTATION' },
        });
        return;
      }

      const config = await getPlatformBillingConfig();
      const graceSeconds = config.paymentGraceSeconds;
      const existingGrace = consultation.recharge_grace_until
        ? new Date(consultation.recharge_grace_until).getTime()
        : 0;
      const nextGraceMs = Math.max(existingGrace, Date.now() + graceSeconds * 1000);
      const graceUntilIso = new Date(nextGraceMs).toISOString();

      const updated = await queryPostgresSingle(
        `UPDATE consultations
         SET billing_paused_at = COALESCE(billing_paused_at, NOW()),
             recharge_grace_until = $1::timestamptz,
             pause_reason = COALESCE(pause_reason, 'in_session_recharge'),
             updated_at = NOW()
         WHERE id = $2
         RETURNING id, user_id, astrologer_id, billing_paused_at, total_paused_seconds, recharge_grace_until, rate_per_minute`,
        [graceUntilIso, id]
      );

      const wallet = await queryPostgresSingle('SELECT balance FROM wallets WHERE user_id = $1', [userId]);
      const walletBalance = wallet ? Number(wallet.balance) : 0;
      const rate = Math.max(1, Number(updated.rate_per_minute || 20));
      const remainingSeconds = Math.max(0, Math.floor((walletBalance / rate) * 60));
      const remainingGraceSecs = Math.max(0, Math.ceil((nextGraceMs - Date.now()) / 1000));

      const payload = {
        consultationId: id,
        isPaused: true,
        reason: 'in_session_recharge',
        billingPausedAt: updated.billing_paused_at,
        graceUntil: graceUntilIso,
        graceSeconds: remainingGraceSecs,
        walletBalance,
        ratePerMinute: rate,
        remainingSeconds,
      };

      const io = getSocketServer();
      if (io) {
        io.to(`consultation_${id}`)
          .to(`user_${updated.user_id}`)
          .to(`user_${updated.astrologer_id}`)
          .emit('consultation_recharge_paused', payload);
      }

      res.status(200).json({ success: true, data: payload });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async resumeFromRecharge(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const role = req.user?.role;
      const { id } = req.params;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      const consultation = await queryPostgresSingle('SELECT * FROM consultations WHERE id = $1', [id]);
      if (!consultation) {
        res.status(404).json({ success: false, error: 'Consultation not found' });
        return;
      }
      const isAdmin = role === 'admin' || role === 'super_admin';
      if (consultation.user_id !== userId && !isAdmin) {
        res.status(403).json({ success: false, error: 'Forbidden' });
        return;
      }

      const wallet = await queryPostgresSingle('SELECT balance FROM wallets WHERE user_id = $1', [consultation.user_id]);
      const walletBalance = wallet ? Number(wallet.balance) : 0;
      const rate = Math.max(1, Number(consultation.rate_per_minute || 20));

      // Keep grace pause active if balance is below 1 minute rate and caller is only closing UI without recharging
      if (walletBalance < rate && consultation.pause_reason === 'insufficient_balance_grace') {
        const graceUntilMs = consultation.recharge_grace_until
          ? new Date(consultation.recharge_grace_until).getTime()
          : Date.now();
        res.status(200).json({
          success: true,
          data: {
            consultationId: id,
            isPaused: true,
            walletBalance,
            ratePerMinute: rate,
            remainingSeconds: Math.max(0, Math.floor((walletBalance / rate) * 60)),
            graceUntil: consultation.recharge_grace_until,
            graceSeconds: Math.max(0, Math.ceil((graceUntilMs - Date.now()) / 1000)),
          },
        });
        return;
      }

      const addedPauseSecs = consultation.billing_paused_at
        ? Math.max(0, Math.floor((Date.now() - new Date(consultation.billing_paused_at).getTime()) / 1000))
        : 0;
      const nextPausedTotal = Number(consultation.total_paused_seconds || 0) + addedPauseSecs;

      await queryPostgres(
        `UPDATE consultations
         SET billing_paused_at = NULL,
             recharge_grace_until = NULL,
             pause_reason = NULL,
             total_paused_seconds = $1,
             updated_at = NOW()
         WHERE id = $2`,
        [nextPausedTotal, id]
      );

      const remainingSeconds = Math.max(0, Math.floor((walletBalance / rate) * 60));
      const payload = {
        consultationId: id,
        isPaused: false,
        walletBalance,
        ratePerMinute: rate,
        remainingSeconds,
        totalPausedSeconds: nextPausedTotal,
      };

      const io = getSocketServer();
      if (io) {
        io.to(`consultation_${id}`)
          .to(`user_${consultation.user_id}`)
          .to(`user_${consultation.astrologer_id}`)
          .emit('consultation_recharge_resumed', payload);
      }

      res.status(200).json({ success: true, data: payload });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async getBillingStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const role = req.user?.role;
      const { id } = req.params;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      const consultation = await queryPostgresSingle('SELECT * FROM consultations WHERE id = $1', [id]);
      if (!consultation) {
        res.status(404).json({ success: false, error: 'Consultation not found' });
        return;
      }
      const isAdmin = role === 'admin' || role === 'super_admin' || role === 'finance';
      if (consultation.user_id !== userId && consultation.astrologer_id !== userId && !isAdmin) {
        res.status(403).json({ success: false, error: 'Forbidden' });
        return;
      }

      const [wallet, config, packages] = await Promise.all([
        queryPostgresSingle('SELECT balance FROM wallets WHERE user_id = $1', [consultation.user_id]),
        getPlatformBillingConfig(),
        getConfiguredRechargePackageList(),
      ]);

      const walletBalance = wallet ? Number(wallet.balance) : 0;
      const rate = Math.max(1, Number(consultation.rate_per_minute || 20));
      const totalPausedBase = Number(consultation.total_paused_seconds || 0);
      const currentPauseSecs = consultation.billing_paused_at
        ? Math.max(0, Math.floor((Date.now() - new Date(consultation.billing_paused_at).getTime()) / 1000))
        : 0;
      const effectiveElapsedSeconds = consultation.astrologer_joined_at
        ? Math.max(
            0,
            Math.floor((Date.now() - new Date(consultation.astrologer_joined_at).getTime()) / 1000) -
              totalPausedBase -
              currentPauseSecs
          )
        : 0;

      if (consultation.billing_mode === 'MUHURAT_INCLUDED_CONSULTATION') {
        const includedDurationSeconds = Math.max(60, Number(consultation.included_duration_seconds || 300));
        const usedTotal = Math.min(
          includedDurationSeconds,
          Number(consultation.consumed_duration_seconds || 0) + (consultation.state === 'ACTIVE' ? effectiveElapsedSeconds : 0)
        );
        const includedRemaining = Math.max(0, includedDurationSeconds - usedTotal);

        res.status(200).json({
          success: true,
          data: {
            consultationId: id,
            state: consultation.state,
            billingMode: 'MUHURAT_INCLUDED_CONSULTATION',
            muhuratOrderId: consultation.muhurat_order_id || null,
            includedDurationSeconds,
            consumedDurationSeconds: usedTotal,
            walletBalance,
            ratePerMinute: 0,
            remainingSeconds: includedRemaining,
            elapsedBillableSeconds: usedTotal,
            totalCharged: 0,
            isPaused: false,
            billingPausedAt: null,
            totalPausedSeconds: 0,
            graceUntil: null,
            graceRemainingSeconds: null,
            pauseReason: null,
            stage: consultation.state === 'ENDED' && includedRemaining <= 0 ? 'EXPIRED' : 'OK',
            lowBalanceWarningSeconds: config.lowBalanceWarningSeconds,
            rechargeTriggerSeconds: config.rechargeTriggerSeconds,
            paymentGraceSeconds: config.paymentGraceSeconds,
            packages: [],
          },
        });
        return;
      }

      const remainingSeconds = Math.max(0, Math.floor((walletBalance / rate) * 60));
      const graceUntilMs = consultation.recharge_grace_until
        ? new Date(consultation.recharge_grace_until).getTime()
        : null;
      const graceRemainingSeconds =
        graceUntilMs !== null ? Math.max(0, Math.ceil((graceUntilMs - Date.now()) / 1000)) : null;

      let stage: 'OK' | 'LOW_BALANCE_WARNING' | 'RECHARGE_REQUIRED' | 'EXPIRED' = 'OK';
      if (consultation.state === 'ENDED') {
        stage = walletBalance < rate ? 'EXPIRED' : 'OK';
      } else if (consultation.billing_paused_at || remainingSeconds <= config.rechargeTriggerSeconds) {
        stage = 'RECHARGE_REQUIRED';
      } else if (remainingSeconds <= config.lowBalanceWarningSeconds) {
        stage = 'LOW_BALANCE_WARNING';
      }

      res.status(200).json({
        success: true,
        data: {
          consultationId: id,
          state: consultation.state,
          walletBalance,
          ratePerMinute: rate,
          remainingSeconds,
          elapsedBillableSeconds: effectiveElapsedSeconds,
          totalCharged: Number(consultation.total_amount || 0),
          isPaused: Boolean(consultation.billing_paused_at),
          billingPausedAt: consultation.billing_paused_at || null,
          totalPausedSeconds: totalPausedBase + currentPauseSecs,
          graceUntil: consultation.recharge_grace_until || null,
          graceRemainingSeconds,
          pauseReason: consultation.pause_reason || null,
          stage,
          lowBalanceWarningSeconds: config.lowBalanceWarningSeconds,
          rechargeTriggerSeconds: config.rechargeTriggerSeconds,
          paymentGraceSeconds: config.paymentGraceSeconds,
          packages,
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }
}
