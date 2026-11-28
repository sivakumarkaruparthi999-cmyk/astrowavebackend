import { queryPostgres } from '../config/db.js';
import { logger } from '../utils/logger.js';

export async function cleanupTestData(): Promise<void> {
  try {
    const res = await queryPostgres(`
      UPDATE users
      SET status = 'deleted', updated_at = NOW()
      WHERE role = 'astrologer' AND (
        phone LIKE '+91980000%' OR 
        phone IN ('+916301524134', '+917799666023') OR
        email LIKE '%@astrowave.it.com' OR
        email LIKE '%@astro.com' OR
        email LIKE '%@astrotalk.com'
      )
      RETURNING id, email, phone
    `);

    if (res && res.length > 0) {
      await queryPostgres(`
        UPDATE astrologer_profiles ap
        SET is_online = false, is_verified = false
        FROM users u
        WHERE ap.id = u.id AND u.status = 'deleted'
      `);
      logger.info(`[Cleanup] Removed ${res.length} test astrologer profiles from active view`);
    }

    // Auto-resolve stale test consultations from weeks ago left in REQUESTED/ACCEPTED/ACTIVE
    await queryPostgres(`
      UPDATE consultations
      SET state = CASE WHEN state = 'REQUESTED' THEN 'CANCELLED' ELSE 'ENDED' END,
          updated_at = NOW()
      WHERE state IN ('REQUESTED', 'ACCEPTED', 'ACTIVE')
        AND created_at < NOW() - INTERVAL '1 hour'
    `);
  } catch (err) {
    logger.warn('[Cleanup] Test data cleanup notice:', { error: String(err) });
  }
}
