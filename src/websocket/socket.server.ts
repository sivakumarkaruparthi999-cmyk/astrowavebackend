import mongoose from 'mongoose';
import crypto from 'crypto';
import { Server as SocketIOServer, Socket } from 'socket.io';
import { verifyAccessToken } from '../auth/jwt.js';
import { ChatMessage } from '../models/mongo/ChatMessage.js';
import { ChatConversation } from '../models/mongo/ChatConversation.js';
import { RealtimeSession } from '../models/mongo/RealtimeSession.js';
import { queryPostgres, queryPostgresSingle } from '../config/db.js';
import { CallsService } from '../services/calls.service.js';
import { BillingService } from '../services/billing.service.js';
import { StorageService } from '../services/storage.service.js';
import { inMemoryChatStore } from '../controllers/chat.controller.js';

interface AuthenticatedSocket extends Socket {
  userId?: string;
  userRole?: string;
  tokenExp?: number;
  expiryTimer?: NodeJS.Timeout;
}

let ioInstance: SocketIOServer | null = null;

export function getSocketServer(): SocketIOServer | null {
  return ioInstance;
}

export function disconnectUserSockets(userId: string): void {
  if (!ioInstance || !userId) return;
  ioInstance.to(`user_${userId}`).emit('force_disconnect', { reason: 'session_invalidated' });
  ioInstance.in(`user_${userId}`).disconnectSockets(true);
}

// Set to track processed leave events: `${consultationId}:${userId}`
export const processedLeaveEvents = new Set<string>();

// Short-lived in-memory cache of consultation participants to avoid DB round-trips on every ICE candidate
const consultationParticipantCache = new Map<string, { user_id: string; astrologer_id: string; cachedAt: number }>();
const PARTICIPANT_CACHE_TTL_MS = 5 * 60 * 1000;
const endedConsultations = new Set<string>();
const TERMINAL_CONSULTATION_STATES = new Set(['ENDED', 'CANCELLED', 'EXPIRED', 'REFUNDED']);

export function markConsultationEnded(consultationId: string): void {
  if (!consultationId) return;
  if (endedConsultations.size > 5000) {
    endedConsultations.clear();
  }
  endedConsultations.add(consultationId);
  consultationParticipantCache.delete(consultationId);
}

export function initSocketServer(io: SocketIOServer) {
  ioInstance = io;

  // Start authoritative continuous billing engine
  BillingService.startBillingScheduler(io);

  // Handshake authentication middleware
  io.use(async (socket: AuthenticatedSocket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.replace('Bearer ', '');
    if (!token) {
      // Allow connection with fallback anonymous or reject
      return next();
    }
    try {
      const payload = verifyAccessToken(token);
      socket.userId = payload.userId;
      socket.userRole = payload.role;
      socket.tokenExp = payload.exp;
      return next();
    } catch (err) {
      try {
        const { verifyFirebaseIdToken } = await import('../services/firebase.service.js');
        const { syncFirebaseUser } = await import('../services/user-sync.service.js');
        const decoded = await verifyFirebaseIdToken(token, false);
        const user = await syncFirebaseUser(decoded);
        socket.userId = user.id;
        socket.userRole = user.role;
        return next();
      } catch (fbErr) {
        console.warn('[Socket.IO] Authentication failed for socket handshake:', (err as Error).message);
        // Allow socket connection so client can emit reauthenticate once token refreshed
        return next();
      }
    }
  });

  io.on('connection', (socket: AuthenticatedSocket) => {
    // Mutable identity refs so reauthenticate updates all socket handlers on this connection
    let userId = socket.userId || '';
    let userRole = socket.userRole || '';

    if (userId) {
      socket.join(`user_${userId}`);
      socket.join(`role_${userRole}`);
      console.log(`[Socket.IO] User ${userId} (${userRole}) connected and joined user_${userId} & role_${userRole}`);

      // Session Lifetime Protection: Disconnect socket when access token expires
      if (socket.tokenExp) {
        const msUntilExpiry = socket.tokenExp * 1000 - Date.now();
        if (msUntilExpiry > 0) {
          socket.expiryTimer = setTimeout(() => {
            console.log(`[Socket.IO] Token expired for user ${userId}. Emitting auth_expired and disconnecting.`);
            socket.emit('auth_expired', { error: 'Access token expired. Please reauthenticate.' });
            socket.disconnect(true);
          }, msUntilExpiry);
        } else {
          socket.emit('auth_expired', { error: 'Access token expired.' });
          socket.disconnect(true);
          return;
        }
      }

      // If astrologer, track live socket count & respect persisted online status
      if (userRole === 'astrologer') {
        const roomCount = io.sockets.adapter.rooms.get(`user_${userId}`)?.size || 1;
        queryPostgresSingle(
          `UPDATE astrologer_profiles
           SET active_socket_count = $1,
               last_heartbeat_at = NOW(),
               availability_state = CASE
                 WHEN is_busy THEN 'BUSY'
                 WHEN is_online THEN 'ONLINE'
                 ELSE COALESCE(NULLIF(availability_state, ''), 'OFFLINE')
               END
           WHERE id = $2
           RETURNING is_online, availability_state`,
          [roomCount, userId]
        ).then((prof) => {
          if (prof?.is_online) {
            io.emit('astrologer_presence_changed', {
              astrologerId: userId,
              isOnline: true,
              availabilityState: prof.availability_state || 'ONLINE',
            });
          }
        }).catch((e) => console.error('Error checking astrologer status:', e));
      }
    } else {
      socket.join(`role_${userRole}`);
    }

    // Re-authenticate live socket with refreshed access token
    socket.on('reauthenticate', async (data, callback) => {
      const newToken = data?.token;
      if (!newToken) {
        if (callback) callback({ success: false, error: 'Token is required' });
        return;
      }
      try {
        let authUserId: string;
        let authRole: string;
        let authExp: number | undefined;

        try {
          const payload = verifyAccessToken(newToken);
          authUserId = payload.userId;
          authRole = payload.role;
          authExp = payload.exp;
        } catch (jwtErr) {
          const { verifyFirebaseIdToken } = await import('../services/firebase.service.js');
          const { syncFirebaseUser } = await import('../services/user-sync.service.js');
          const decoded = await verifyFirebaseIdToken(newToken, false);
          const user = await syncFirebaseUser(decoded);
          authUserId = user.id;
          authRole = user.role;
          authExp = (decoded as any).exp;
        }

        if (socket.userId && socket.userId !== authUserId) {
          if (callback) callback({ success: false, error: 'Cannot change socket identity' });
          return;
        }

        socket.userId = authUserId;
        socket.userRole = authRole;
        socket.tokenExp = authExp;
        userId = authUserId;
        userRole = authRole;

        if (socket.expiryTimer) {
          clearTimeout(socket.expiryTimer);
        }

        if (authExp) {
          const msUntilExpiry = authExp * 1000 - Date.now();
          if (msUntilExpiry > 0) {
            socket.expiryTimer = setTimeout(() => {
              socket.emit('auth_expired', { error: 'Access token expired.' });
              socket.disconnect(true);
            }, msUntilExpiry);
          }
        }

        socket.join(`user_${authUserId}`);
        socket.join(`role_${authRole}`);
        if (authRole === 'astrologer') {
          const roomCount = io.sockets.adapter.rooms.get(`user_${authUserId}`)?.size || 1;
          queryPostgresSingle(
            `UPDATE astrologer_profiles
             SET active_socket_count = $1,
                 last_heartbeat_at = NOW(),
                 availability_state = CASE
                   WHEN is_busy THEN 'BUSY'
                   WHEN is_online THEN 'ONLINE'
                   ELSE COALESCE(NULLIF(availability_state, ''), 'OFFLINE')
                 END
             WHERE id = $2
             RETURNING is_online, availability_state`,
            [roomCount, authUserId]
          ).then((prof) => {
            if (prof?.is_online) {
              io.emit('astrologer_presence_changed', {
                astrologerId: authUserId,
                isOnline: true,
                availabilityState: prof.availability_state || 'ONLINE',
              });
            }
          }).catch((e) => console.error('Error checking astrologer status on reauthenticate:', e));
        }
        console.log(`[Socket.IO] Socket reauthenticated for user ${authUserId} (${authRole})`);
        if (callback) callback({ success: true, userId: authUserId, role: authRole });
      } catch (err) {
        console.warn('[Socket.IO] reauthenticate failed:', (err as Error).message);
        if (callback) callback({ success: false, error: (err as Error).message });
      }
    });

    // Idempotent leave event processing helper
    const handleUserLeave = async (cId: string, source: 'leave_consultation' | 'disconnecting') => {
      if (!cId || !userId) return;
      const leaveKey = `${cId}:${userId}`;

      // Synchronously claim the leave event to prevent concurrent async race condition
      if (processedLeaveEvents.has(leaveKey)) {
        return;
      }
      processedLeaveEvents.add(leaveKey);

      try {
        const consultation = await queryPostgresSingle(
          'SELECT id, user_id, astrologer_id, state FROM consultations WHERE id = $1',
          [cId]
        );

        if (!consultation) {
          processedLeaveEvents.delete(leaveKey);
          return;
        }

        const isCustomer = consultation.user_id === userId;
        const isAstrologer = consultation.astrologer_id === userId;
        const isAdmin = userRole === 'admin' || userRole === 'super_admin';

        if (!isCustomer && !isAstrologer && !isAdmin) {
          processedLeaveEvents.delete(leaveKey);
          return;
        }

        // If consultation is already ENDED or terminated, do not emit another leave message
        const terminalStates = ['ENDED', 'CANCELLED', 'EXPIRED', 'REFUNDED'];
        if (terminalStates.includes(consultation.state)) {
          console.log(`[Socket.IO] Consultation ${cId} is already in state ${consultation.state}. Skipping leave event.`);
          return;
        }

        const room = `consultation_${cId}`;
        const eventId = `sys_leave_${cId}_${userId}`;
        const timestamp = new Date().toISOString();
        const actor = isCustomer ? 'Customer' : 'Astrologer';
        const contentText = `${actor} left the chat`;

        const leavePayload = {
          id: eventId,
          _id: eventId,
          messageId: eventId,
          type: 'system',
          messageType: 'system',
          eventType: isCustomer ? 'customer_left' : 'astrologer_left',
          status: 'ended',
          userId,
          userRole: isCustomer ? 'customer' : 'astrologer',
          senderRole: 'system',
          consultationId: cId,
          content: contentText,
          text: contentText,
          timestamp,
          createdAt: timestamp,
        };

        // 1. Persist to consultation-isolated in-memory store idempotently
        let memList = inMemoryChatStore.get(cId);
        if (!memList) {
          memList = [];
          inMemoryChatStore.set(cId, memList);
        }
        if (!memList.some((m: any) => m.id === eventId)) {
          memList.push(leavePayload);
        }

        // 2. Persist to MongoDB ChatMessage collection idempotently if connected
        if (mongoose.connection && mongoose.connection.readyState === 1) {
          try {
            await ChatMessage.updateOne(
              { _id: eventId },
              {
                $setOnInsert: {
                  _id: eventId,
                  conversationId: cId,
                  consultationId: cId,
                  senderId: userId,
                  senderRole: isCustomer ? 'customer' : 'astrologer',
                  recipientId: isCustomer ? consultation.astrologer_id : consultation.user_id,
                  messageType: 'system',
                  content: contentText,
                  status: 'delivered',
                  messageId: eventId,
                },
              },
              { upsert: true }
            );
          } catch (dbErr) {
            console.warn('[Socket.IO] MongoDB system leave write warning:', (dbErr as Error).message);
          }
        }

        // 3. Emit EXACTLY ONE authoritative broadcast to the room
        io.to(room).emit('user_left_room', leavePayload);
        console.log(`[Socket.IO] Dispatched single authoritative leave event: id=${eventId}, room=${room}, source=${source}`);
      } catch (err) {
        console.error('[Socket.IO] Error handling user leave:', err);
      }
    };

    socket.on('disconnecting', async () => {
      for (const room of socket.rooms) {
        if (room.startsWith('consultation_')) {
          const cId = room.replace('consultation_', '');
          // If the user still has another active socket connected in this room, do not emit a false leave event
          const roomSockets = io.sockets.adapter.rooms.get(room);
          let otherActiveSocket = false;
          if (roomSockets) {
            for (const sId of roomSockets) {
              if (sId !== socket.id) {
                const otherSock = io.sockets.sockets.get(sId) as AuthenticatedSocket | undefined;
                if (otherSock && otherSock.userId === userId && otherSock.connected) {
                  otherActiveSocket = true;
                  break;
                }
              }
            }
          }
          if (otherActiveSocket) {
            console.log(`[Socket.IO] User ${userId} has another active socket in ${room}. Skipping leave on disconnect.`);
            continue;
          }
          await handleUserLeave(cId, 'disconnecting');
        }
      }
    });

    socket.on('disconnect', () => {
      if (socket.expiryTimer) {
        clearTimeout(socket.expiryTimer);
      }
    });

    // Join a consultation room with authorization check
    socket.on('join_consultation', async ({ consultationId }) => {
      if (!consultationId || !userId) return;
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(consultationId)) return;

      try {
        const consultation = await queryPostgresSingle(
          'SELECT user_id, astrologer_id, type, state, astrologer_joined_at, start_time FROM consultations WHERE id = $1',
          [consultationId]
        );

        if (!consultation) return;

        consultationParticipantCache.set(consultationId, {
          user_id: consultation.user_id,
          astrologer_id: consultation.astrologer_id,
          cachedAt: Date.now(),
        });

        const isParticipant = consultation.user_id === userId || consultation.astrologer_id === userId;
        const isAdmin = userRole === 'admin' || userRole === 'super_admin';

        if (!isParticipant && !isAdmin) {
          console.warn(`[Socket.IO] Unauthorized join_consultation attempt by user ${userId} on room ${consultationId}`);
          return;
        }

        const terminalStates = ['ENDED', 'CANCELLED', 'EXPIRED', 'REFUNDED'];
        if (terminalStates.includes(consultation.state)) {
          markConsultationEnded(consultationId);
          socket.emit('call_ended', { consultationId, reason: 'already_ended', timestamp: new Date().toISOString() });
          socket.emit('consultation_ended', { consultationId, status: consultation.state });
          return;
        }

        const room = `consultation_${consultationId}`;
        socket.join(room);
        console.log(`[Socket.IO] Socket ${socket.id} (user ${userId}) joined room ${room}`);

        // Reset leave guard in case of legitimate rejoin while consultation is not ended
        if (!terminalStates.includes(consultation.state)) {
          processedLeaveEvents.delete(`${consultationId}:${userId}`);
          const leaveEventId = `sys_leave_${consultationId}_${userId}`;
          const memList = inMemoryChatStore.get(consultationId);
          if (memList) {
            inMemoryChatStore.set(consultationId, memList.filter((m: any) => m.id !== leaveEventId));
          }
          if (mongoose.connection && mongoose.connection.readyState === 1) {
            ChatMessage.deleteOne({ _id: leaveEventId }).catch(() => {});
          }
        }

        const isCustomer = consultation.user_id === userId;
        const joinEventId = `sys_join_${consultationId}_${userId}`;
        const timestamp = new Date().toISOString();
        const actor = isCustomer ? 'Customer' : 'Astrologer';
        const contentText = `${actor} joined the chat`;

        const joinPayload = {
          id: joinEventId,
          _id: joinEventId,
          messageId: joinEventId,
          type: 'system',
          eventType: isCustomer ? 'customer_joined' : 'astrologer_joined',
          status: 'joined',
          userId,
          userRole: isCustomer ? 'customer' : 'astrologer',
          consultationId,
          content: contentText,
          text: contentText,
          timestamp,
          createdAt: timestamp,
        };

        // Persist join in memory idempotently
        let memList = inMemoryChatStore.get(consultationId);
        if (!memList) {
          memList = [];
          inMemoryChatStore.set(consultationId, memList);
        }
        if (!memList.some((m: any) => m.id === joinEventId)) {
          memList.push(joinPayload);
        }

        // Emit exactly ONE authoritative join event to room
        socket.to(room).emit('user_joined_room', joinPayload);

        if (!isCustomer) {
          if (consultation.type === 'chat') {
            // For chat, astrologer entering the consultation room starts the billable session
            const activated = await queryPostgresSingle(
              `UPDATE consultations
               SET state = 'ACTIVE',
                   astrologer_joined_at = COALESCE(astrologer_joined_at, NOW()),
                   start_time = COALESCE(start_time, NOW()),
                   updated_at = NOW()
               WHERE id = $1 AND state IN ('REQUESTED', 'ACCEPTED')
               RETURNING *`,
              [consultationId]
            );

            if (activated) {
              console.log(`[Socket.IO] Astrologer entered chat ${consultationId}. Marked ACTIVE, joined at: ${activated.astrologer_joined_at || timestamp}`);
              await queryPostgres('UPDATE astrologer_profiles SET is_busy = true WHERE id = $1', [consultation.astrologer_id]);

              const startPayload = {
                id: consultationId,
                consultationId,
                status: 'ACTIVE',
                state: 'ACTIVE',
                astrologerId: userId,
                customerId: consultation.user_id,
                startTime: activated.start_time || timestamp,
                astrologerJoinedAt: activated.astrologer_joined_at || timestamp,
                astrologerJoined: true,
              };

              io.to(room).emit('astrologer_joined', startPayload);
              io.to(room).emit('consultation_started', startPayload);
              io.to(`user_${consultation.user_id}`).emit('astrologer_joined', startPayload);
              io.to(`user_${consultation.user_id}`).emit('consultation_started', startPayload);
            }
          } else {
            // For voice/video calls, do NOT bill on room entry — wait until WebRTC call_connected fires
            socket.emit('consultation_status', {
              consultationId,
              state: consultation.state,
              astrologerJoined: Boolean(consultation.astrologer_joined_at),
              astrologerJoinedAt: consultation.astrologer_joined_at,
              startTime: consultation.start_time,
            });
          }
        } else {
          // Customer joined: notify client of current astrologer presence status
          socket.emit('consultation_status', {
            consultationId,
            state: consultation.state,
            astrologerJoined: Boolean(consultation.astrologer_joined_at),
            astrologerJoinedAt: consultation.astrologer_joined_at,
            startTime: consultation.start_time,
          });
        }
      } catch (err) {
        console.error('[Socket.IO] Error in join_consultation:', err);
      }
    });

    // Leave a consultation room
    socket.on('leave_consultation', async ({ consultationId }) => {
      if (!consultationId || !userId) return;
      const room = `consultation_${consultationId}`;
      await handleUserLeave(consultationId, 'leave_consultation');
      socket.leave(room);
      console.log(`[Socket.IO] Socket ${socket.id} (user ${userId}) left room ${room}`);
    });

    // Sequential message processor chain to preserve strict FIFO delivery order
    let messageProcessChain: Promise<void> = Promise.resolve();

    // Send a real-time message
    socket.on('send_message', (data, callback) => {
      messageProcessChain = messageProcessChain.then(async () => {
        try {
          console.log('[Socket.IO] send_message received from socket', socket.id, 'data:', JSON.stringify(data));
        const parsed = typeof data === 'string' ? JSON.parse(data) : data;
        const { consultationId, recipientId, content, messageType = 'text', mediaUrl, metadata } = parsed;
        const effectiveContent = content || parsed.text || parsed.message || (mediaUrl ? (messageType === 'image' ? '📷 Palm Photo' : 'Attachment') : '');
        if (!userId) {
          console.warn('[Socket.IO] send_message rejected - unauthenticated socket:', socket.id);
          if (callback) callback({ success: false, error: 'Unauthorized: Authentication required to send messages' });
          return;
        }

        // 2. Verify senderId matches socket.userId if provided
        if (parsed.senderId && parsed.senderId !== userId && userRole !== 'admin' && userRole !== 'super_admin') {
          console.warn(`[Socket.IO] send_message rejected - senderId mismatch (client: ${parsed.senderId}, auth: ${userId})`);
          if (callback) callback({ success: false, error: 'Forbidden: Sender identity mismatch' });
          return;
        }

        const senderId = userId;
        const senderRole = userRole || (senderId.includes('astrologer') ? 'astrologer' : 'customer');

        if (!consultationId || (!effectiveContent && !mediaUrl)) {
          console.warn('[Socket.IO] send_message rejected - missing fields:', { consultationId, content: effectiveContent, mediaUrl });
          if (callback) callback({ success: false, error: 'Missing consultationId or content' });
          return;
        }

        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (!uuidRegex.test(consultationId)) {
          console.warn('[Socket.IO] send_message rejected - invalid consultationId UUID format:', consultationId);
          if (callback) callback({ success: false, error: 'Invalid consultationId UUID format' });
          return;
        }

        // 3. Verify consultation exists in PostgreSQL
        const consultation = await queryPostgresSingle(
          'SELECT id, user_id, astrologer_id, state FROM consultations WHERE id = $1',
          [consultationId]
        );

        if (!consultation) {
          console.warn('[Socket.IO] send_message rejected - consultation not found:', consultationId);
          if (callback) callback({ success: false, error: 'Consultation not found' });
          return;
        }

        // 4. Verify consultation is ACTIVE (REQUESTED, ACCEPTED, ACTIVE, IN_PROGRESS)
        const activeStates = ['REQUESTED', 'ACCEPTED', 'ACTIVE', 'IN_PROGRESS'];
        if (!activeStates.includes(consultation.state)) {
          console.warn(`[Socket.IO] send_message rejected - consultation is not active (state: ${consultation.state}):`, consultationId);
          if (callback) callback({ success: false, error: `Consultation is ${consultation.state.toLowerCase()}` });
          return;
        }

        // 5. Verify sender belongs to that consultation
        const isCustomer = consultation.user_id === userId;
        const isAstrologer = consultation.astrologer_id === userId;
        const isAdmin = userRole === 'admin' || userRole === 'super_admin';
        if (!isCustomer && !isAstrologer && !isAdmin) {
          console.warn(`[Socket.IO] send_message rejected - user ${userId} not a participant in consultation ${consultationId}`);
          if (callback) callback({ success: false, error: 'Unauthorized: Not a participant in this consultation' });
          return;
        }

        const effectiveSenderRole = isCustomer ? 'customer' : (isAstrologer ? 'astrologer' : senderRole);

        // Authoritative opposite participant derivation (Section 15)
        const expectedRecipient = isCustomer ? consultation.astrologer_id : consultation.user_id;
        const isPlaceholder = !recipientId || recipientId === 'customer_user' || recipientId === 'astrologer_user' || recipientId === 'live_chat';
        const recipientMatches = isPlaceholder || recipientId === expectedRecipient;

        // Section 2: Temporary safe debugging (OPS-02)
        console.log(`[CHAT_AUTH_DEBUG] consultationId=${consultationId} authenticatedUserId=${userId} senderId=${senderId} recipientId=${recipientId || expectedRecipient} consultationCustomerId=${consultation.user_id} consultationAstrologerId=${consultation.astrologer_id} senderRole=${effectiveSenderRole} recipientMatches=${recipientMatches} senderMatches=${isCustomer || isAstrologer || isAdmin}`);

        // 6. Verify recipient belongs to that consultation
        if (!isPlaceholder && recipientId !== expectedRecipient && !isAdmin) {
          console.warn(`[Socket.IO] send_message rejected - recipient mismatch (provided: ${recipientId}, expected: ${expectedRecipient})`);
          if (callback) callback({ success: false, error: 'Forbidden: Recipient does not belong to this consultation' });
          return;
        }
        const effectiveRecipientId = expectedRecipient;

        const conversationId = consultationId;

        // Deduplication check: if a message with the same sender, consultation, and content arrived in the last 3 seconds (or same ID), return existing
        const existingList = inMemoryChatStore.get(consultationId) || [];
        const incomingId = parsed.id || parsed._id;
        const recentDuplicate = existingList.find((m: any) => {
          if (incomingId && (m.id === incomingId || m._id === incomingId)) return true;
          if (mediaUrl || m.mediaUrl) return false;
          if (m.senderId === senderId && (m.content === content || m.text === content)) {
            const diff = Math.abs(Date.now() - new Date(m.createdAt || m.created_at || Date.now()).getTime());
            if (diff < 3000) return true;
          }
          return false;
        });

        if (recentDuplicate) {
          console.log(`[Socket.IO] Deduplicated send_message for consultation ${consultationId}`);
          if (callback) callback({ success: true, message: recentDuplicate });
          return;
        }

        // If photo was sent as base64, save to backend filesystem
        let persistentMediaUrl = mediaUrl;
        if (typeof mediaUrl === 'string' && mediaUrl.startsWith('data:')) {
          try {
            const extMatch = mediaUrl.match(/^data:image\/(\w+);base64,/);
            const ext = extMatch ? `.${extMatch[1] === 'jpeg' ? 'jpg' : extMatch[1]}` : '.jpg';
            const filename = `palm_chat_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`;
            persistentMediaUrl = await StorageService.saveBase64File('chat', filename, mediaUrl);
            console.log(`[Socket.IO] Saved chat palm photo to backend filesystem: ${persistentMediaUrl}`);
          } catch (saveErr) {
            console.error('[Socket.IO] Failed to save chat photo to backend:', saveErr);
          }
        }

        const messageId = parsed.id || parsed._id || `${Date.now()}-${Math.random().toString(36).substring(7)}`;

        // Persist message in MongoDB (if connected)
        const messagePayload: any = {
          conversationId,
          consultationId,
          senderId,
          senderRole: effectiveSenderRole,
          sender: effectiveSenderRole,
          recipientId: effectiveRecipientId,
          messageType: persistentMediaUrl ? 'image' : messageType,
          content: effectiveContent,
          mediaUrl: persistentMediaUrl,
          status: 'sent',
          metadata: metadata || {},
        };
        if (parsed.id || parsed._id) {
          messagePayload._id = parsed.id || parsed._id;
        }

        let savedMessage: any = {
          ...messagePayload,
          _id: messageId,
          id: messageId,
          senderRole: effectiveSenderRole,
          sender: effectiveSenderRole,
          text: effectiveContent,
          content: effectiveContent,
          mediaUrl: persistentMediaUrl,
          media_url: persistentMediaUrl,
          attachment_url: persistentMediaUrl,
          consultationId,
          consultation_id: consultationId,
          senderId,
          sender_id: senderId,
          createdAt: new Date().toISOString(),
          created_at: new Date().toISOString(),
        };

        if (mongoose.connection.readyState === 1) {
          try {
            const doc = await ChatMessage.create(messagePayload);
            const obj = doc.toObject ? doc.toObject() : doc;
            const finalId = (obj._id || doc._id || messageId).toString();
            savedMessage = {
              ...obj,
              id: finalId,
              _id: finalId,
              senderRole: effectiveSenderRole,
              sender: effectiveSenderRole,
              text: obj.content || content,
              content: obj.content || content,
              mediaUrl: obj.mediaUrl || persistentMediaUrl,
              media_url: obj.mediaUrl || persistentMediaUrl,
              attachment_url: obj.mediaUrl || persistentMediaUrl,
              consultationId: obj.consultationId || consultationId,
              consultation_id: obj.consultationId || consultationId,
              senderId: obj.senderId || senderId,
              sender_id: obj.senderId || senderId,
              createdAt: obj.createdAt || savedMessage.createdAt,
              created_at: obj.createdAt || savedMessage.created_at,
            };

            // Update or create conversation summary
            await ChatConversation.findOneAndUpdate(
              { consultationId },
              {
                $set: {
                  lastMessage: {
                    senderId,
                    content,
                    messageType,
                    createdAt: new Date(),
                  },
                  isActive: true,
                },
              },
              { upsert: true, new: true }
            );
          } catch (dbErr) {
            console.warn('[Socket.IO] MongoDB write fallback (using in-memory broadcast):', (dbErr as Error).message);
          }
        }

        // Transition chat consultation to ACTIVE only when the ASTROLOGER participates (never on customer waiting messages)
        if (consultation.state !== 'ACTIVE' && senderId === consultation.astrologer_id) {
          const activated = await queryPostgresSingle(
            `UPDATE consultations
             SET state = 'ACTIVE',
                 astrologer_joined_at = COALESCE(astrologer_joined_at, NOW()),
                 start_time = COALESCE(start_time, NOW()),
                 updated_at = NOW()
             WHERE id = $1 AND state IN ('REQUESTED', 'ACCEPTED')
             RETURNING *`,
            [consultationId]
          );
          await queryPostgres('UPDATE astrologer_profiles SET is_busy = true WHERE id = $1', [consultation.astrologer_id]);

          if (activated) {
            const joinTs = activated.astrologer_joined_at || new Date().toISOString();
            const startPayload = {
              id: consultationId,
              consultationId,
              status: 'ACTIVE',
              state: 'ACTIVE',
              astrologerId: consultation.astrologer_id,
              customerId: consultation.user_id,
              startTime: activated.start_time || joinTs,
              astrologerJoinedAt: joinTs,
              astrologerJoined: true,
            };
            io.to(`consultation_${consultationId}`).emit('astrologer_joined', startPayload);
            io.to(`consultation_${consultationId}`).emit('consultation_started', startPayload);
            io.to(`user_${consultation.user_id}`).emit('astrologer_joined', startPayload);
            io.to(`user_${consultation.user_id}`).emit('consultation_started', startPayload);
          }
        }

        // Authoritative permanent storage in PostgreSQL chat_messages
        try {
          const isUuid = savedMessage.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(savedMessage.id);
          const pgId = isUuid ? savedMessage.id : undefined;
          const pgRes = await queryPostgresSingle(
            `INSERT INTO chat_messages (id, consultation_id, sender_id, recipient_id, sender_role, message_type, content, media_url, status, metadata, created_at)
             VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             ON CONFLICT (id) DO UPDATE SET content = EXCLUDED.content
             RETURNING id, created_at`,
            [
              pgId,
              consultationId,
              senderId,
              effectiveRecipientId,
              effectiveSenderRole,
              persistentMediaUrl ? 'image' : messageType,
              effectiveContent,
              persistentMediaUrl || null,
              'sent',
              JSON.stringify(metadata || {}),
              new Date(savedMessage.createdAt || Date.now()),
            ]
          );
          if (pgRes?.id) {
            savedMessage.id = pgRes.id;
            savedMessage._id = pgRes.id;
          }
        } catch (pgErr) {
          console.error('[Socket.IO] PostgreSQL chat_messages write error:', pgErr);
        }

        const room = `consultation_${consultationId}`;
        console.log(`BACKEND EMIT:\nroom=${room}`);
        console.log(`[Socket.IO] Emitting chat message strictly to room=${room}`);
        
        // Persist in consultation-isolated in-memory store
        let memList = inMemoryChatStore.get(consultationId);
        if (!memList) {
          memList = [];
          inMemoryChatStore.set(consultationId, memList);
        }
        if (!memList.some((m: any) => m.id === savedMessage.id)) {
          memList.push(savedMessage);
        }

        // Broadcast chat message strictly to the consultation room (single canonical event)
        io.to(room).emit('chat_message', savedMessage);

        // Notify recipient's device if they have not yet entered the room
        if (effectiveRecipientId) {
          io.to(`user_${effectiveRecipientId}`).emit('incoming_chat', savedMessage);
        }

        if (callback) callback({ success: true, message: savedMessage });
      } catch (err) {
        console.error('[Socket.IO] Error in send_message:', err);
        if (callback) callback({ success: false, error: (err as Error).message });
      }
    }).catch((chainErr) => {
      console.error('[Socket.IO] Sequential chain error:', chainErr);
    });
  });

    // Typing indicators
    socket.on('typing_start', ({ consultationId }) => {
      if (consultationId) {
        socket.to(`consultation_${consultationId}`).emit('user_typing_start', { userId, consultationId });
      }
    });

    socket.on('typing_stop', ({ consultationId }) => {
      if (consultationId) {
        socket.to(`consultation_${consultationId}`).emit('user_typing_stop', { userId, consultationId });
      }
    });

    // =============================================================
    // WebRTC / Voice & Video Call Signaling Infrastructure
    // =============================================================

    async function validateCallParticipant(
      consId: string,
      uId?: string,
      options: { requireActive?: boolean } = {}
    ) {
      if (!consId) return null;
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(consId)) return null;

      if (endedConsultations.has(consId)) {
        return null;
      }

      try {
        const activeRole = socket.userRole || userRole;
        const isAdmin = activeRole === 'admin' || activeRole === 'super_admin';
        if (!options.requireActive) {
          const cached = consultationParticipantCache.get(consId);
          if (cached && Date.now() - cached.cachedAt < PARTICIPANT_CACHE_TTL_MS) {
            if (cached.user_id === uId || cached.astrologer_id === uId || isAdmin) {
              return cached;
            }
            return null;
          }
        }

        const cons = await queryPostgresSingle(
          'SELECT id, user_id, astrologer_id, state FROM consultations WHERE id = $1',
          [consId]
        );
        if (!cons) return null;

        if (TERMINAL_CONSULTATION_STATES.has(cons.state)) {
          markConsultationEnded(consId);
          return null;
        }

        consultationParticipantCache.set(consId, {
          user_id: cons.user_id,
          astrologer_id: cons.astrologer_id,
          cachedAt: Date.now(),
        });
        const isParticipant = cons.user_id === uId || cons.astrologer_id === uId;
        if (!isParticipant && !isAdmin) {
          return null;
        }
        return cons;
      } catch (err) {
        console.error('[Socket.IO] Error validating call participant:', err);
        return null;
      }
    }

    const notifySenderIfEnded = (consId?: string) => {
      if (consId && endedConsultations.has(consId)) {
        socket.emit('call_ended', { consultationId: consId, reason: 'already_ended', timestamp: new Date().toISOString() });
        socket.emit('consultation_ended', { consultationId: consId, status: 'ENDED' });
      }
    };

    // 1. Call Invite (Initiate call)
    socket.on('call_invite', async (data, callback) => {
      const { consultationId, type = 'voice', sessionId, callerName } = data || {};
      if (!userId) {
        if (callback) callback({ success: false, error: 'Unauthorized: Authentication required to initiate calls' });
        return;
      }
      const consultation = await validateCallParticipant(consultationId, userId, { requireActive: true });
      if (!consultation) {
        notifySenderIfEnded(consultationId);
        if (callback) callback({ success: false, error: 'Unauthorized or consultation already ended' });
        return;
      }

      const effectiveCallerId = userId;
      const recipientId = consultation.user_id === effectiveCallerId ? consultation.astrologer_id : consultation.user_id;
      const effectiveSessionId = sessionId || `cses_${Date.now()}_${Math.random().toString(36).substring(7)}`;

      try {
        await CallsService.logCallSession({
          consultationId,
          sessionId: effectiveSessionId,
          userId: consultation.user_id,
          astrologerId: consultation.astrologer_id,
          type,
          status: 'ringing',
          event: 'call_invited',
        });

        const customerProfile = await queryPostgresSingle(
          `SELECT p.full_name,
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
          [consultation.user_id]
        );
        const customerDob = customerProfile?.date_of_birth
          ? new Date(customerProfile.date_of_birth).toISOString().split('T')[0]
          : null;

        // If customer is calling an astrologer who is already in another call/chat, queue the call instead of ringing over their live call
        if (effectiveCallerId === consultation.user_id) {
          const activeOther = await queryPostgresSingle(
            `SELECT id, type FROM consultations WHERE astrologer_id = $1 AND state IN ('ACTIVE', 'ACCEPTED') AND id != $2 LIMIT 1`,
            [consultation.astrologer_id, consultationId]
          );
          if (activeOther) {
            const queueCountRes = await queryPostgresSingle(
              `SELECT COUNT(*)::int AS pos FROM consultations WHERE astrologer_id = $1 AND state = 'REQUESTED'`,
              [consultation.astrologer_id]
            );
            const queuePosition = Math.max(1, Number(queueCountRes?.pos || 1));

            io.to(`user_${consultation.astrologer_id}`).emit('user_waiting_alert', {
              consultationId,
              customerId: consultation.user_id,
              customerName: callerName || customerProfile?.full_name || 'Customer',
              customerDob,
              customer_dob: customerDob,
              type,
              waitingNotice: `${callerName || customerProfile?.full_name || 'Customer'} is waiting in queue for a return ${type.toUpperCase()} call!`,
              activeType: activeOther.type || 'call',
              createdAt: new Date().toISOString(),
            });

            const queuedPayload = {
              consultationId,
              sessionId: effectiveSessionId,
              queuePosition,
              message: 'Astrologer is currently in another call. You are in queue for a return call.',
            };
            socket.emit('call_queued', queuedPayload);
            io.to(`user_${consultation.user_id}`).emit('call_queued', queuedPayload);
            if (callback) callback({ success: true, queued: true, queuePosition, sessionId: effectiveSessionId });
            return;
          }
        }

        const astroProfile = effectiveCallerId === consultation.astrologer_id
          ? await queryPostgresSingle('SELECT display_name FROM astrologer_profiles WHERE id = $1', [consultation.astrologer_id])
          : null;

        const invitePayload = {
          consultationId,
          sessionId: effectiveSessionId,
          callerId: effectiveCallerId,
          callerName:
            callerName ||
            (effectiveCallerId === consultation.user_id
              ? (customerProfile?.full_name || 'Customer')
              : (astroProfile?.display_name || 'Astrologer')),
          customerDob,
          customer_dob: customerDob,
          customerBirthTime: customerProfile?.time_of_birth || null,
          customerBirthPlace: customerProfile?.place_of_birth || null,
          isReturnCall: effectiveCallerId === consultation.astrologer_id,
          type,
          status: 'ringing',
          timestamp: new Date().toISOString(),
        };

        socket.to(`consultation_${consultationId}`).emit('call_invite', invitePayload);
        socket.to(`consultation_${consultationId}`).emit('call_offer', invitePayload);
        socket.to(`consultation_${consultationId}`).emit('incoming_call', invitePayload);
        if (recipientId) {
          io.to(`user_${recipientId}`).emit('call_invite', invitePayload);
          io.to(`user_${recipientId}`).emit('incoming_call', invitePayload);
        }
        if (callback) callback({ success: true, sessionId: effectiveSessionId });
      } catch (err) {
        console.error('[Socket.IO] Error processing call_invite:', err);
        if (callback) callback({ success: false, error: (err as Error).message });
      }
    });

    // Astrologer live heartbeat over WebSocket
    socket.on('astrologer_heartbeat', async (_data, callback) => {
      const activeUserId = socket.userId || userId;
      const activeRole = socket.userRole || userRole;
      if (!activeUserId || activeRole !== 'astrologer') {
        if (callback) callback({ success: false, error: 'Forbidden' });
        return;
      }
      try {
        const roomCount = Math.max(1, io.sockets.adapter.rooms.get(`user_${activeUserId}`)?.size || 1);
        await queryPostgres(
          `UPDATE astrologer_profiles
           SET last_heartbeat_at = NOW(),
               active_socket_count = $1,
               updated_at = NOW()
           WHERE id = $2`,
          [roomCount, activeUserId]
        );
        if (callback) callback({ success: true, timestamp: new Date().toISOString() });
      } catch (err) {
        if (callback) callback({ success: false, error: (err as Error).message });
      }
    });

    // 2. Call Accept & Peer Ready Signaling
    socket.on('call_accept', async (data) => {
      const { consultationId, sessionId } = data || {};
      const activeUserId = socket.userId || userId;
      const consultation = await validateCallParticipant(consultationId, activeUserId, { requireActive: true });
      if (!consultation) {
        notifySenderIfEnded(consultationId);
        return;
      }

      // Join consultation room immediately on accept so early WebRTC offers never miss before call page mounts
      socket.join(`consultation_${consultationId}`);

      await CallsService.logCallSession({
        consultationId,
        sessionId,
        userId: consultation.user_id,
        astrologerId: consultation.astrologer_id,
        status: 'accepted',
        event: 'call_accepted',
      });

      const recipientId = consultation.user_id === activeUserId ? consultation.astrologer_id : consultation.user_id;
      const acceptPayload = { consultationId, sessionId, acceptedBy: activeUserId, timestamp: new Date().toISOString() };
      io.to(`consultation_${consultationId}`).emit('call_accept', acceptPayload);
      io.to(`consultation_${consultationId}`).emit('call_accepted', acceptPayload);
      if (recipientId) {
        io.to(`user_${recipientId}`).emit('call_accept', acceptPayload);
        io.to(`user_${recipientId}`).emit('call_accepted', acceptPayload);
      }
    });

    socket.on('call_ready', async (data) => {
      const { consultationId, sessionId } = data || {};
      const activeUserId = socket.userId || userId;
      const consultation = await validateCallParticipant(consultationId, activeUserId, { requireActive: true });
      if (!consultation) {
        notifySenderIfEnded(consultationId);
        return;
      }

      const recipientId = consultation.user_id === activeUserId ? consultation.astrologer_id : consultation.user_id;
      const readyPayload = { consultationId, sessionId, readyBy: activeUserId, timestamp: new Date().toISOString() };
      socket.to(`consultation_${consultationId}`).emit('call_ready', readyPayload);
      if (recipientId) {
        io.to(`user_${recipientId}`).emit('call_ready', readyPayload);
      }
    });

    // 3. Call Reject
    socket.on('call_reject', async (data) => {
      const { consultationId, sessionId, reason = 'declined' } = data || {};
      const activeUserId = socket.userId || userId;
      const consultation = await validateCallParticipant(consultationId, activeUserId);
      if (!consultation) return;

      await CallsService.logCallSession({
        consultationId,
        sessionId,
        userId: consultation.user_id,
        astrologerId: consultation.astrologer_id,
        status: 'rejected',
        event: 'call_rejected',
        metadata: { reason },
      });

      const rejectPayload = { consultationId, sessionId, reason, timestamp: new Date().toISOString() };
      io.to(`consultation_${consultationId}`).emit('call_reject', rejectPayload);
      io.to(`consultation_${consultationId}`).emit('call_rejected', rejectPayload);
      io.to(`user_${consultation.user_id}`).emit('call_reject', rejectPayload);
      io.to(`user_${consultation.user_id}`).emit('call_rejected', rejectPayload);
      io.to(`user_${consultation.astrologer_id}`).emit('call_reject', rejectPayload);
      io.to(`user_${consultation.astrologer_id}`).emit('call_rejected', rejectPayload);
    });

    const emitToPeerInConsultation = (
      consultation: any,
      consultationId: string,
      activeUserId: string,
      events: Array<[string, any]>
    ) => {
      const recipientId = consultation.user_id === activeUserId ? consultation.astrologer_id : consultation.user_id;
      const roomName = `consultation_${consultationId}`;
      const emitter = recipientId ? socket.to(roomName).to(`user_${recipientId}`) : socket.to(roomName);
      for (const [eventName, payload] of events) {
        emitter.emit(eventName, payload);
      }
    };

    // 4. WebRTC Offer Relay
    const handleOfferRelay = async (data: any) => {
      const { consultationId, sessionId, sdp, offer } = data || {};
      const activeUserId = socket.userId || userId;
      const consultation = await validateCallParticipant(consultationId, activeUserId, { requireActive: true });
      if (!consultation) {
        notifySenderIfEnded(consultationId);
        return;
      }

      const payload = {
        consultationId,
        sessionId,
        sdp: sdp || offer,
        offer: sdp || offer,
        from: activeUserId,
      };
      emitToPeerInConsultation(consultation, consultationId, activeUserId, [
        ['webrtc_offer', payload],
        ['call_offer', payload],
      ]);
    };

    socket.on('webrtc_offer', handleOfferRelay);
    socket.on('call_offer', handleOfferRelay);

    // 5. WebRTC Answer Relay
    const handleAnswerRelay = async (data: any) => {
      const { consultationId, sessionId, sdp, answer } = data || {};
      const activeUserId = socket.userId || userId;
      const consultation = await validateCallParticipant(consultationId, activeUserId);
      if (!consultation) return;

      const payload = {
        consultationId,
        sessionId,
        sdp: sdp || answer,
        answer: sdp || answer,
        from: activeUserId,
      };
      emitToPeerInConsultation(consultation, consultationId, activeUserId, [
        ['webrtc_answer', payload],
        ['call_answer', payload],
      ]);
    };

    socket.on('webrtc_answer', handleAnswerRelay);
    socket.on('call_answer', handleAnswerRelay);

    // 6. ICE Candidate Relay
    const handleIceRelay = async (data: any) => {
      const { consultationId, sessionId, candidate } = data || {};
      const activeUserId = socket.userId || userId;
      const consultation = await validateCallParticipant(consultationId, activeUserId);
      if (!consultation) return;

      const payload = {
        consultationId,
        sessionId,
        candidate,
        from: activeUserId,
      };
      emitToPeerInConsultation(consultation, consultationId, activeUserId, [
        ['webrtc_ice_candidate', payload],
        ['ice_candidate', payload],
      ]);
    };

    socket.on('webrtc_ice_candidate', handleIceRelay);
    socket.on('ice_candidate', handleIceRelay);

    // 7. WebRTC Call Connected Notification (starts billable timer only when audio/video connects)
    socket.on('call_connected', async (data) => {
      const { consultationId, sessionId } = data || {};
      const activeUserId = socket.userId || userId;
      const consultation = await validateCallParticipant(consultationId, activeUserId, { requireActive: true });
      if (!consultation) {
        notifySenderIfEnded(consultationId);
        return;
      }

      const activated = await queryPostgresSingle(
        `UPDATE consultations
         SET state = 'ACTIVE',
             astrologer_joined_at = COALESCE(astrologer_joined_at, NOW()),
             start_time = COALESCE(start_time, NOW()),
             updated_at = NOW()
         WHERE id = $1 AND state IN ('REQUESTED', 'ACCEPTED')
         RETURNING *`,
        [consultationId]
      );
      await queryPostgres('UPDATE astrologer_profiles SET is_busy = true WHERE id = $1', [consultation.astrologer_id]);

      await CallsService.logCallSession({
        consultationId,
        sessionId,
        userId: consultation.user_id,
        astrologerId: consultation.astrologer_id,
        status: 'connected',
        event: 'webrtc_connected',
      });

      const connectedAt = activated?.astrologer_joined_at || new Date().toISOString();
      const connectedPayload = {
        consultationId,
        sessionId,
        connectedAt,
        astrologerJoined: true,
        astrologerJoinedAt: connectedAt,
      };
      io.to(`consultation_${consultationId}`).emit('call_connected', connectedPayload);
      io.to(`consultation_${consultationId}`).emit('astrologer_joined', connectedPayload);
      io.to(`user_${consultation.user_id}`).emit('call_connected', connectedPayload);
      io.to(`user_${consultation.astrologer_id}`).emit('call_connected', connectedPayload);
    });

    // 8. Call End & Authoritative Finalization
    const handleCallEnd = async (data: any) => {
      const { consultationId, sessionId, durationSeconds } = data || {};
      const activeUserId = socket.userId || userId;

      if (consultationId && endedConsultations.has(consultationId)) {
        socket.emit('call_end', { consultationId, sessionId, timestamp: new Date().toISOString() });
        socket.emit('call_ended', { consultationId, sessionId, timestamp: new Date().toISOString() });
        socket.emit('consultation_ended', { consultationId, status: 'ENDED' });
        return;
      }

      const consultation = await validateCallParticipant(consultationId, activeUserId);
      if (!consultation) return;

      markConsultationEnded(consultationId);

      const immediateEndPayload = {
        consultationId,
        sessionId,
        endedBy: activeUserId || consultation.user_id,
        durationSeconds: Number(durationSeconds) || 0,
        timestamp: new Date().toISOString(),
      };

      // Dismiss incoming ringing / invite UI on both user rooms immediately
      io.to(`consultation_${consultationId}`).emit('call_end', immediateEndPayload);
      io.to(`consultation_${consultationId}`).emit('call_ended', immediateEndPayload);
      io.to(`user_${consultation.user_id}`).emit('call_end', immediateEndPayload);
      io.to(`user_${consultation.user_id}`).emit('call_ended', immediateEndPayload);
      io.to(`user_${consultation.astrologer_id}`).emit('call_end', immediateEndPayload);
      io.to(`user_${consultation.astrologer_id}`).emit('call_ended', immediateEndPayload);

      try {
        const session = await CallsService.logCallSession({
          consultationId,
          sessionId,
          userId: consultation.user_id,
          astrologerId: consultation.astrologer_id,
          status: 'ended',
          durationSeconds,
          event: 'call_ended',
        });

        // Trigger billing finalization safely
        const finalDuration = session.durationSeconds || durationSeconds || 0;
        await BillingService.endAndBillConsultation({
          consultationId,
          callerUserId: activeUserId || consultation.user_id,
          callerRole: socket.userRole || userRole,
          durationSeconds: finalDuration,
        });
      } catch (err) {
        console.error('[Socket.IO] Error ending call session:', err);
      }
    };

    socket.on('call_timeout', async (data) => {
      try {
        const { consultationId, sessionId, reason = 'no_answer_timeout' } = data || {};
        const activeUserId = socket.userId || userId;
        const consultation = await validateCallParticipant(consultationId, activeUserId);
        if (!consultation) return;

        // Only mark as missed/timed-out if consultation has not become billable/active
        const updated = await queryPostgresSingle(
          `UPDATE consultations
           SET state = 'ENDED',
               end_time = NOW(),
               total_duration_seconds = 0,
               duration_seconds = 0,
               total_amount = 0.00,
               platform_fee = 0.00,
               astrologer_earnings = 0.00,
               call_failure_reason = 'NO_ANSWER_TIMEOUT',
               missed_at = NOW(),
               missed_by = $2,
               updated_at = NOW()
           WHERE id = $1 AND state IN ('REQUESTED', 'ACCEPTED') AND astrologer_joined_at IS NULL
           RETURNING id`,
          [consultationId, consultation.astrologer_id]
        );

        if (!updated) return;

        markConsultationEnded(consultationId);
        await queryPostgres('UPDATE astrologer_profiles SET is_busy = false WHERE id = $1', [consultation.astrologer_id]);

        const timeoutPayload = {
          consultationId,
          sessionId,
          reason,
          status: 'ENDED',
          failureReason: 'NO_ANSWER_TIMEOUT',
          timestamp: new Date().toISOString(),
        };
        io.to(`consultation_${consultationId}`)
          .to(`user_${consultation.user_id}`)
          .to(`user_${consultation.astrologer_id}`)
          .emit('call_missed', timeoutPayload);
        io.to(`consultation_${consultationId}`)
          .to(`user_${consultation.user_id}`)
          .to(`user_${consultation.astrologer_id}`)
          .emit('call_ended', timeoutPayload);
        io.to(`consultation_${consultationId}`)
          .to(`user_${consultation.user_id}`)
          .to(`user_${consultation.astrologer_id}`)
          .emit('consultation_ended', timeoutPayload);

        CallsService.logCallSession({
          consultationId,
          sessionId,
          userId: consultation.user_id,
          astrologerId: consultation.astrologer_id,
          status: 'missed',
          durationSeconds: 0,
          event: 'call_timeout',
          metadata: { reason },
        }).catch(() => {});
      } catch (err) {
        console.error('[Socket.IO] Error handling call_timeout:', err);
      }
    });

    socket.on('call_end', handleCallEnd);
    socket.on('call_ended', handleCallEnd);

    socket.on('disconnect', (reason) => {
      const disconnectedUserId = socket.userId || userId;
      const disconnectedRole = socket.userRole || userRole;
      if (disconnectedUserId && disconnectedRole === 'astrologer') {
        const remainingSockets = io.sockets.adapter.rooms.get(`user_${disconnectedUserId}`)?.size || 0;
        queryPostgres(
          `UPDATE astrologer_profiles SET active_socket_count = $1, updated_at = NOW() WHERE id = $2`,
          [remainingSockets, disconnectedUserId]
        ).catch(() => {});
      }
      console.log(`[Socket.IO] Socket ${socket.id} (user ${disconnectedUserId}) disconnected. Reason: ${reason}`);
    });
  });
}
