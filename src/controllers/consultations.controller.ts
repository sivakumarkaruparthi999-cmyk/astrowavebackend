import { Response } from 'express';
import { queryPostgres, queryPostgresSingle } from '../config/db.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { getSocketServer } from '../websocket/socket.server.js';
import { BillingService } from '../services/billing.service.js';
import { CallsService } from '../services/calls.service.js';
import { StorageService } from '../services/storage.service.js';
import { AstrologyEngineService } from '../services/astrology.service.js';
import { ChatMessage } from '../models/mongo/ChatMessage.js';
import { inMemoryChatStore } from './chat.controller.js';
import mongoose from 'mongoose';
import crypto from 'crypto';

function formatBirthDateVerbose(dobValue?: string | Date | null): string | null {
  if (!dobValue) return null;
  const iso = dobValue instanceof Date ? dobValue.toISOString().split('T')[0] : String(dobValue).trim().split('T')[0];
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (isNaN(parsed.getTime())) return iso || null;
  const day = parsed.getUTCDate();
  const month = parsed.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  const year = parsed.getUTCFullYear();
  return `${day} ${month}, ${year}`;
}

function formatBirthTime12h(tobValue?: string | null): string | null {
  if (!tobValue) return null;
  const clean = String(tobValue).trim();
  const match = clean.match(/^(\d{1,2}):(\d{2})/);
  if (!match) return clean;
  let hours = Number(match[1]);
  const minutes = match[2];
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  return `${String(hours).padStart(2, '0')}:${minutes} ${ampm}`;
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
        'SELECT id, display_name, per_minute_rate, call_per_minute_rate, hourly_rate, is_online, is_busy, is_chat_enabled, is_call_enabled FROM astrologer_profiles WHERE id = $1',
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

      if ((type === 'call' || type === 'video') && astrologer.is_online === false && !astrologer.is_busy) {
        res.status(400).json({
          success: false,
          error: 'Astrologer is currently offline and cannot receive calls right now.',
        });
        return;
      }

      const chatRate = Number(astrologer.per_minute_rate);
      const callRate = Number(astrologer.call_per_minute_rate || astrologer.per_minute_rate);
      const hourlyRate = Number(astrologer.hourly_rate);
      const defaultChat = chatRate > 0 ? chatRate : (hourlyRate > 0 ? Math.round((hourlyRate / 60) * 100) / 100 : 20.0);
      const ratePerMinute = (type === 'call' || type === 'video') ? (callRate > 0 ? callRate : 25.0) : defaultChat;
      const minRequiredBalance = ratePerMinute * 1; // Minimum 1 min balance required to start

      // Check user wallet
      const wallet = await queryPostgresSingle('SELECT balance FROM wallets WHERE user_id = $1', [userId]);
      const balance = wallet ? Number(wallet.balance) : 0;

      if (balance < minRequiredBalance) {
        res.status(400).json({
          success: false,
          error: `Insufficient wallet balance. Minimum ₹${minRequiredBalance.toFixed(2)} (1 minute) required. Current balance: ₹${balance.toFixed(2)}`,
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
        const formattedDob = existingDetails?.date_of_birth
          ? new Date(existingDetails.date_of_birth).toISOString().split('T')[0]
          : null;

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
      const customerDob = userProfile?.date_of_birth
        ? new Date(userProfile.date_of_birth).toISOString().split('T')[0]
        : null;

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

      const row = await queryPostgresSingle(
        `SELECT c.id, c.user_id, c.astrologer_id,
                cp.full_name AS customer_name,
                cp.gender AS profile_gender,
                COALESCE(cp.date_of_birth, ukp.birth_date) AS raw_birth_date,
                COALESCE(cp.time_of_birth, ukp.birth_time) AS raw_birth_time,
                COALESCE(cp.place_of_birth, ukp.birth_place) AS raw_birth_place,
                ukp.name AS kundli_name,
                ukp.gender AS kundli_gender,
                ukp.latitude AS ukp_latitude,
                ukp.longitude AS ukp_longitude,
                ukp.timezone AS ukp_timezone,
                ukp.ayanamsha AS ukp_ayanamsha
         FROM consultations c
         LEFT JOIN profiles cp ON c.user_id = cp.id
         LEFT JOIN LATERAL (
           SELECT name, gender, birth_date, birth_time, birth_place, latitude, longitude, timezone, ayanamsha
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

      let birthDateIso = '';
      if (row.raw_birth_date) {
        birthDateIso =
          row.raw_birth_date instanceof Date
            ? row.raw_birth_date.toISOString().split('T')[0]
            : String(row.raw_birth_date).trim().split('T')[0];
      }

      if (!/^\d{4}-\d{2}-\d{2}$/.test(birthDateIso) || isNaN(Date.parse(birthDateIso))) {
        res.status(200).json({
          success: true,
          data: {
            customerName,
            dateOfBirth: 'Not provided',
            birthTime: formatBirthTime12h(row.raw_birth_time) || 'Not provided',
            birthPlace: birthPlace || 'Not provided',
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
          },
        });
        return;
      }

      // Normalize birth time to 24h HH:mm (default noon if time omitted)
      let birthTime24 = '12:00';
      if (row.raw_birth_time) {
        const rawTimeStr = String(row.raw_birth_time).trim();
        const amPmMatch = rawTimeStr.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)$/i);
        if (amPmMatch) {
          let hh = Number(amPmMatch[1]);
          const mm = amPmMatch[2];
          const period = amPmMatch[3].toUpperCase();
          if (period === 'PM' && hh < 12) hh += 12;
          if (period === 'AM' && hh === 12) hh = 0;
          birthTime24 = `${String(hh).padStart(2, '0')}:${mm}`;
        } else {
          const m24 = rawTimeStr.match(/^([01]?\d|2[0-3]):([0-5]\d)/);
          if (m24) {
            birthTime24 = `${String(Number(m24[1])).padStart(2, '0')}:${m24[2]}`;
          }
        }
      }

      // Resolve coordinates (stored coordinates first, then common Indian city lookup, else India center)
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

      let latitude = Number(row.ukp_latitude);
      let longitude = Number(row.ukp_longitude);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || (latitude === 0 && longitude === 0)) {
        const lowerPlace = birthPlace.toLowerCase();
        const cityEntry = Object.entries(CITY_COORDS).find(([city]) => lowerPlace.includes(city));
        latitude = cityEntry ? cityEntry[1][0] : 20.5937;
        longitude = cityEntry ? cityEntry[1][1] : 78.9629;
      }

      const generated = AstrologyEngineService.generateKundli({
        name: customerName,
        gender: row.profile_gender || row.kundli_gender || undefined,
        birthDate: birthDateIso,
        birthTime: birthTime24,
        birthPlace: birthPlace || 'India',
        latitude,
        longitude,
        timezone: row.ukp_timezone || 'Asia/Kolkata',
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
          birthTime: formatBirthTime12h(birthTime24) || birthTime24,
          birthPlace: birthPlace || 'India',
          latitude,
          longitude,
          rashi: `${generated.moonDetails.rashiEnglish} (${generated.moonDetails.rashiSanskrit})`,
          nakshatra: `${generated.moonDetails.nakshatra} (Pada ${generated.moonDetails.pada})`,
          lagna: `${generated.lagna.rashiEnglish} (${generated.lagna.rashiSanskrit})`,
          sunSign: sunSignLabel,
          planets: planetsArray,
          dashas,
          doshas,
          hasBirthData: true,
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }
}
