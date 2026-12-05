-- Restore online availability for verified active astrologers
-- whose is_online flag was cleared by prior socket disconnect / server restart handling.
UPDATE astrologer_profiles ap
SET is_online = true,
    updated_at = NOW()
FROM users u
WHERE ap.id = u.id
  AND u.role = 'astrologer'
  AND u.status = 'active'
  AND ap.is_verified = true
  AND ap.is_online = false;
