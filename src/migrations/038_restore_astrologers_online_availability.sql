-- 038_restore_astrologers_online_availability.sql
-- Restore online availability for all verified active astrologers whose status
-- was wiped to OFFLINE by the background heartbeat sweeper after server restarts / idle tabs.

UPDATE astrologer_profiles ap
SET is_online = true,
    is_busy = false,
    availability_state = 'ONLINE',
    last_heartbeat_at = NULL,
    active_socket_count = 0,
    updated_at = NOW()
FROM users u
WHERE ap.id = u.id
  AND u.role = 'astrologer'
  AND u.status = 'active'
  AND (
    ap.is_verified = true
    OR LOWER(COALESCE(ap.verification_status::text, '')) IN ('approved', 'verified')
    OR u.is_verified = true
  );
