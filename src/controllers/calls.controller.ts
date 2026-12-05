import { Response } from 'express';
import path from 'path';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { CallsService } from '../services/calls.service.js';
import { StorageService } from '../services/storage.service.js';
import { queryPostgresSingle } from '../config/db.js';

export class CallsController {
  static async getCallSession(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { consultationId } = req.params;
      const callerId = req.user?.userId;
      const callerRole = req.user?.role?.toLowerCase();

      if (!callerId) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }

      // Verify caller is an authorized participant or admin
      const consultation = await queryPostgresSingle(
        'SELECT user_id, astrologer_id FROM consultations WHERE id = $1',
        [consultationId]
      );

      if (!consultation) {
        res.status(404).json({ success: false, error: 'Consultation not found' });
        return;
      }

      const isParticipant = consultation.user_id === callerId || consultation.astrologer_id === callerId;
      const isAdmin = callerRole === 'admin' || callerRole === 'super_admin';

      if (!isParticipant && !isAdmin) {
        res.status(403).json({ success: false, error: 'Forbidden: You are not authorized to view this call session' });
        return;
      }

      const session = await CallsService.getCallSession(consultationId);
      if (!session) {
        res.status(404).json({ success: false, error: 'Call session not found' });
        return;
      }
      res.status(200).json({ success: true, data: session });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async logCallSession(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const userRole = req.user?.role?.toLowerCase();
      if (!userId) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }
      const { consultationId, astrologerId, type, status, durationSeconds, event, metadata } = req.body;

      if (!consultationId || !astrologerId) {
        res.status(400).json({ success: false, error: 'consultationId and astrologerId are required' });
        return;
      }

      // Verify caller belongs to consultation
      const consultation = await queryPostgresSingle(
        'SELECT user_id, astrologer_id FROM consultations WHERE id = $1',
        [consultationId]
      );

      if (!consultation) {
        res.status(404).json({ success: false, error: 'Consultation not found' });
        return;
      }

      const isParticipant = consultation.user_id === userId || consultation.astrologer_id === userId;
      const isAdmin = userRole === 'admin' || userRole === 'super_admin';

      if (!isParticipant && !isAdmin) {
        res.status(403).json({ success: false, error: 'Forbidden: You are not authorized to log sessions for this consultation' });
        return;
      }

      const session = await CallsService.logCallSession({
        consultationId,
        userId,
        astrologerId,
        type,
        status,
        durationSeconds,
        event,
        metadata,
      });

      res.status(200).json({ success: true, data: session });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async getVideoSession(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { consultationId } = req.params;
      const callerId = req.user?.userId;
      const callerRole = req.user?.role?.toLowerCase();

      if (!callerId) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }

      const consultation = await queryPostgresSingle(
        'SELECT user_id, astrologer_id FROM consultations WHERE id = $1',
        [consultationId]
      );

      if (!consultation) {
        res.status(404).json({ success: false, error: 'Consultation not found' });
        return;
      }

      const isParticipant = consultation.user_id === callerId || consultation.astrologer_id === callerId;
      const isAdmin = callerRole === 'admin' || callerRole === 'super_admin';

      if (!isParticipant && !isAdmin) {
        res.status(403).json({ success: false, error: 'Forbidden: You are not authorized to view this video session' });
        return;
      }

      const session = await CallsService.getVideoSession(consultationId);
      if (!session) {
        res.status(404).json({ success: false, error: 'Video call session not found' });
        return;
      }
      res.status(200).json({ success: true, data: session });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async logVideoSession(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const callerId = req.user?.userId;
      const callerRole = req.user?.role?.toLowerCase();
      if (!callerId) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }

      const { consultationId, sessionId, webrtcRoomId, status, qualityMetrics, recordingUrl, event } = req.body;

      if (!consultationId || !sessionId || !webrtcRoomId) {
        res.status(400).json({ success: false, error: 'consultationId, sessionId, and webrtcRoomId are required' });
        return;
      }

      // Verify caller is a participant in this consultation or admin
      const consultation = await queryPostgresSingle(
        'SELECT user_id, astrologer_id FROM consultations WHERE id = $1',
        [consultationId]
      );

      if (!consultation) {
        res.status(404).json({ success: false, error: 'Consultation not found' });
        return;
      }

      const isParticipant = consultation.user_id === callerId || consultation.astrologer_id === callerId;
      const isAdmin = callerRole === 'admin' || callerRole === 'super_admin';

      if (!isParticipant && !isAdmin) {
        res.status(403).json({ success: false, error: 'Forbidden: You are not authorized to log video sessions for this consultation' });
        return;
      }

      const session = await CallsService.logVideoSession({
        consultationId,
        sessionId,
        webrtcRoomId,
        status,
        qualityMetrics,
        recordingUrl,
        event,
      });

      res.status(200).json({ success: true, data: session });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async getIceServers(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
        {
          urls: [
            'stun:stun.l.google.com:19302',
            'stun:stun1.l.google.com:19302',
            'stun:stun2.l.google.com:19302',
            'stun:stun.cloudflare.com:3478',
          ],
        },
      ];

      const turnUrl = process.env.TURN_URL || process.env.WEBRTC_TURN_SERVER;
      if (turnUrl) {
        const server: { urls: string; username?: string; credential?: string } = {
          urls: turnUrl
        };
        const username = process.env.TURN_USERNAME || process.env.WEBRTC_TURN_USER;
        const credential = process.env.TURN_CREDENTIAL || process.env.WEBRTC_TURN_PASS;
        if (username) server.username = username;
        if (credential) server.credential = credential;
        iceServers.push(server);
      }

      res.status(200).json({
        success: true,
        data: { iceServers }
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async saveRecording(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const {
        consultationId,
        recordingUrl,
        audioBase64,
        fileName,
        durationSeconds = 0,
        callType = 'voice',
      } = req.body;

      if (!consultationId) {
        res.status(400).json({ success: false, error: 'consultationId is required' });
        return;
      }

      // Verify participant
      const consultation = await queryPostgresSingle(
        'SELECT user_id, astrologer_id FROM consultations WHERE id = $1',
        [consultationId]
      );
      if (!consultation) {
        res.status(404).json({ success: false, error: 'Consultation not found' });
        return;
      }

      let finalUrl = recordingUrl;
      let calculatedSize = 0;

      if (audioBase64) {
        const safeFileName = fileName || `call_${consultationId}_${Date.now()}.webm`;
        finalUrl = await StorageService.saveBase64Audio(safeFileName, audioBase64);
        calculatedSize = Math.round((audioBase64.length * 3) / 4);
      }

      if (!finalUrl) {
        res.status(400).json({ success: false, error: 'Either recordingUrl or audioBase64 is required' });
        return;
      }

      const isCustomer = consultation.user_id === userId;
      const callerId = userId;
      const receiverId = isCustomer ? consultation.astrologer_id : consultation.user_id;

      const record = await CallsService.saveCallRecording({
        consultationId,
        callerId,
        receiverId,
        recordingUrl: finalUrl,
        fileName: fileName || path.basename(finalUrl),
        fileSize: calculatedSize,
        durationSeconds: Number(durationSeconds) || 0,
        callType,
      });

      res.status(201).json({ success: true, data: record });
    } catch (err) {
      console.error('[CallsController.saveRecording] Error:', err);
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async getRecording(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { consultationId } = req.params;
      const recordings = await CallsService.getCallRecordings(consultationId);
      res.status(200).json({ success: true, data: recordings });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }
}
