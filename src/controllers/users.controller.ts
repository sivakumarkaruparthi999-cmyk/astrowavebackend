import { Response } from 'express';
import crypto from 'crypto';
import { queryPostgres, queryPostgresSingle } from '../config/db.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { AstrologyEngineService } from '../services/astrology.service.js';
import { WalletService } from '../services/wallet.service.js';
import { StorageService } from '../services/storage.service.js';
import { formatPgDateIso, normalizeBirthTime24h } from '../utils/birth-time.js';

export class UsersController {
  static async updateProfile(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const {
        fullName,
        avatarUrl,
        avatar_url,
        profilePhoto,
        dateOfBirth,
        timeOfBirth,
        birthTimeUnknown,
        timezone,
        placeOfBirth,
        gender,
        latitude,
        longitude,
        bio,
      } = req.body;

      let normalizedDob: string | null | undefined = undefined;
      if (dateOfBirth !== undefined) {
        if (dateOfBirth === null || String(dateOfBirth).trim() === '') {
          normalizedDob = null;
        } else {
          const cleanDob = formatPgDateIso(dateOfBirth);
          if (!cleanDob || isNaN(Date.parse(cleanDob))) {
            res.status(400).json({ success: false, error: 'Invalid dateOfBirth format (expected YYYY-MM-DD)' });
            return;
          }
          normalizedDob = cleanDob;
        }
      }

      let normalizedTob: string | null | undefined = undefined;
      let resolvedBirthTimeUnknown: boolean | undefined =
        typeof birthTimeUnknown === 'boolean' ? birthTimeUnknown : undefined;

      if (resolvedBirthTimeUnknown === true) {
        normalizedTob = null;
      } else if (timeOfBirth !== undefined) {
        if (timeOfBirth === null || String(timeOfBirth).trim() === '') {
          normalizedTob = null;
        } else {
          const parsedTime = normalizeBirthTime24h(timeOfBirth, true);
          if (!parsedTime) {
            res.status(400).json({
              success: false,
              error: 'Invalid timeOfBirth format (expected HH:mm or hh:mm AM/PM)',
            });
            return;
          }
          normalizedTob = parsedTime;
          resolvedBirthTimeUnknown = false;
        }
      }

      let resolvedAvatar = avatarUrl || avatar_url || profilePhoto;
      if (resolvedAvatar && typeof resolvedAvatar === 'string' && resolvedAvatar.startsWith('data:image/')) {
        try {
          const extMatch = resolvedAvatar.match(/^data:image\/(\w+);base64,/);
          const ext = extMatch ? (extMatch[1] === 'jpeg' ? '.jpg' : `.${extMatch[1]}`) : '.jpg';
          resolvedAvatar = await StorageService.saveBase64File('avatars', `${crypto.randomUUID()}${ext}`, resolvedAvatar);
        } catch (uploadErr) {
          console.warn('[Users] Base64 avatar save error:', uploadErr);
        }
      }

      await queryPostgres(
        `INSERT INTO profiles (
           id, full_name, avatar_url, date_of_birth, time_of_birth, birth_time_unknown, timezone,
           place_of_birth, gender, latitude, longitude, bio, updated_at
         )
         VALUES ($12, $1, $2, $3, $4, COALESCE($5, false), COALESCE($6, 'Asia/Kolkata'), $7, $8, $9, $10, $11, NOW())
         ON CONFLICT (id) DO UPDATE SET
           full_name = COALESCE(EXCLUDED.full_name, profiles.full_name),
           avatar_url = COALESCE(EXCLUDED.avatar_url, profiles.avatar_url),
           date_of_birth = CASE WHEN $13::boolean THEN EXCLUDED.date_of_birth ELSE profiles.date_of_birth END,
           time_of_birth = CASE WHEN $14::boolean THEN EXCLUDED.time_of_birth ELSE profiles.time_of_birth END,
           birth_time_unknown = COALESCE($5, profiles.birth_time_unknown),
           timezone = COALESCE($6, profiles.timezone),
           place_of_birth = COALESCE(EXCLUDED.place_of_birth, profiles.place_of_birth),
           gender = COALESCE(EXCLUDED.gender, profiles.gender),
           latitude = COALESCE(EXCLUDED.latitude, profiles.latitude),
           longitude = COALESCE(EXCLUDED.longitude, profiles.longitude),
           bio = COALESCE(EXCLUDED.bio, profiles.bio),
           updated_at = NOW()`,
        [
          fullName ?? null,
          resolvedAvatar ?? null,
          normalizedDob ?? null,
          normalizedTob ?? null,
          resolvedBirthTimeUnknown ?? null,
          timezone ? String(timezone).trim() : null,
          placeOfBirth !== undefined ? (placeOfBirth ? String(placeOfBirth).trim() : null) : null,
          gender ?? null,
          latitude ?? null,
          longitude ?? null,
          bio ?? null,
          userId,
          normalizedDob !== undefined,
          normalizedTob !== undefined || resolvedBirthTimeUnknown === true,
        ]
      );

      // If this user is an astrologer, sync the photo with astrologer_applications
      if (resolvedAvatar) {
        await queryPostgres(
          `UPDATE astrologer_applications
           SET profile_photo = $1, updated_at = NOW()
           WHERE user_id = $2`,
          [resolvedAvatar, userId]
        );
      }

      const updated = await queryPostgresSingle('SELECT * FROM profiles WHERE id = $1', [userId]);

      res.status(200).json({ success: true, message: 'Profile updated successfully', data: updated });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async getWallet(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }
      const wallet = await WalletService.getWallet(userId);
      res.status(200).json({
        success: true,
        data: wallet,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listSavedKundlis(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const kundlis = await queryPostgres(
        'SELECT * FROM user_kundli_profiles WHERE user_id = $1 ORDER BY created_at DESC',
        [userId]
      );
      res.status(200).json({ success: true, data: kundlis || [] });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async saveKundli(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const { name, gender, birthDate, birthTime, birthTimeUnknown = false, birthPlace, latitude, longitude, timezone = 'Asia/Kolkata', ayanamsha = 'LAHIRI' } = req.body;

      if (!name || !birthDate || !birthPlace || latitude === undefined || longitude === undefined) {
        res.status(400).json({ success: false, error: 'Missing required birth details' });
        return;
      }

      if (typeof birthDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(birthDate) || isNaN(Date.parse(birthDate))) {
        res.status(400).json({ success: false, error: 'Invalid birthDate format (expected YYYY-MM-DD)' });
        return;
      }

      const normalizedBirthTime = birthTime ? normalizeBirthTime24h(birthTime, true) : null;
      if (!birthTimeUnknown && !normalizedBirthTime) {
        res.status(400).json({ success: false, error: 'Invalid or missing birthTime (expected HH:mm or hh:mm AM/PM)' });
        return;
      }

      const lat = Number(latitude);
      const lng = Number(longitude);
      if (isNaN(lat) || lat < -90 || lat > 90) {
        res.status(400).json({ success: false, error: 'Invalid latitude (must be a valid number between -90 and 90)' });
        return;
      }
      if (isNaN(lng) || lng < -180 || lng > 180) {
        res.status(400).json({ success: false, error: 'Invalid longitude (must be a valid number between -180 and 180)' });
        return;
      }

      const chartData = normalizedBirthTime
        ? AstrologyEngineService.generateKundli({
            name,
            gender,
            birthDate,
            birthTime: normalizedBirthTime,
            birthPlace,
            latitude: lat,
            longitude: lng,
            timezone,
            ayanamsha,
          })
        : null;

      const saved = await queryPostgresSingle(
        `INSERT INTO user_kundli_profiles (user_id, name, gender, birth_date, birth_time, birth_time_unknown, birth_place, latitude, longitude, timezone, ayanamsha, chart_data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          userId,
          name,
          gender || null,
          birthDate,
          normalizedBirthTime,
          Boolean(birthTimeUnknown || !normalizedBirthTime),
          birthPlace,
          lat,
          lng,
          timezone,
          ayanamsha,
          chartData ? JSON.stringify(chartData) : null,
        ]
      );

      res.status(201).json({ success: true, message: 'Kundli saved successfully', data: saved });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async getNotifications(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const notifications = await queryPostgres(
        'SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
        [userId]
      );
      res.status(200).json({ success: true, data: notifications || [] });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async markNotificationRead(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const { id } = req.params;
      if (id === 'all') {
        await queryPostgres('UPDATE notifications SET is_read = true, read_at = NOW() WHERE user_id = $1', [userId]);
      } else {
        await queryPostgres('UPDATE notifications SET is_read = true, read_at = NOW() WHERE id = $1 AND user_id = $2', [id, userId]);
      }
      res.status(200).json({ success: true, message: 'Notification marked as read' });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  /**
   * DELETE /api/users/me
   * Soft-deletes and anonymizes user account in accordance with Google Play Store
   * and Indian digital privacy regulations. Revokes active tokens and anonymizes PII
   * while preserving immutable financial audit logs.
   */
  static async deleteAccount(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }

      const anonymizedId = userId.substring(0, 8);
      const timestamp = Date.now();
      const anonymizedPhone = `deleted_${anonymizedId}_${timestamp}`;
      const anonymizedEmail = `deleted_${anonymizedId}_${timestamp}@deleted.local`;

      // 1. Anonymize user auth credentials & set status to deleted
      await queryPostgres(
        `UPDATE users
         SET phone = $1,
             email = $2,
             status = 'deleted',
             password_hash = NULL,
             firebase_uid = NULL,
             updated_at = NOW()
         WHERE id = $3`,
        [anonymizedPhone, anonymizedEmail, userId]
      );

      // 2. Anonymize profile personal identity details
      await queryPostgres(
        `UPDATE profiles
         SET full_name = 'Deleted User',
             avatar_url = NULL,
             bio = NULL,
             place_of_birth = NULL,
             latitude = NULL,
             longitude = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [userId]
      );

      // 3. Purge saved kundli charts
      await queryPostgres('DELETE FROM user_kundli_profiles WHERE user_id = $1', [userId]);

      // 4. Invalidate all active refresh tokens and sessions
      await queryPostgres('DELETE FROM refresh_tokens WHERE user_id = $1', [userId]);

      // 5. Clear authentication cookies
      res.clearCookie('astro_access_token', { path: '/' });
      res.clearCookie('astro_refresh_token', { path: '/' });

      res.status(200).json({
        success: true,
        message: 'Account deleted and personal data anonymized successfully',
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }
}
