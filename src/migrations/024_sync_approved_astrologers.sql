-- Sync approved astrologer_applications and verified users with astrologer_profiles
-- so any astrologer showing Verified & Online in the Practitioner Portal appears in public /astrologers discovery.

UPDATE astrologer_applications aa
SET user_id = u.id
FROM users u
WHERE aa.user_id IS NULL
  AND (
    (u.email IS NOT NULL AND aa.email IS NOT NULL AND LOWER(TRIM(aa.email)) = LOWER(TRIM(u.email)))
    OR (
      u.phone IS NOT NULL AND aa.phone IS NOT NULL
      AND LENGTH(REGEXP_REPLACE(u.phone, '\D', '', 'g')) >= 10
      AND RIGHT(REGEXP_REPLACE(aa.phone, '\D', '', 'g'), 10) = RIGHT(REGEXP_REPLACE(u.phone, '\D', '', 'g'), 10)
    )
  );

UPDATE users u
SET role = 'astrologer',
    status = 'active',
    is_verified = true,
    updated_at = NOW()
FROM astrologer_applications aa
WHERE aa.status = 'APPROVED'
  AND aa.user_id = u.id
  AND u.status != 'deleted'
  AND (u.role != 'astrologer' OR u.status != 'active' OR u.is_verified = false);

INSERT INTO astrologer_profiles (
  id, display_name, bio, specializations, experience_years, languages,
  per_minute_rate, call_per_minute_rate, is_muhurat_eligible,
  is_chat_enabled, is_call_enabled, is_verified, verification_status,
  is_online, is_busy, rating, total_reviews, total_consultations, updated_at
)
SELECT
  aa.user_id,
  COALESCE(NULLIF(TRIM(aa.display_name), ''), NULLIF(TRIM(aa.full_name), ''), 'Astrologer'),
  COALESCE(aa.bio, ''),
  COALESCE(aa.skills, ARRAY['Vedic Astrology']),
  COALESCE(aa.years_of_experience, 1),
  COALESCE(aa.languages, ARRAY['Telugu', 'English']),
  25.00,
  25.00,
  false,
  true,
  true,
  true,
  'approved',
  true,
  false,
  5.0,
  0,
  0,
  NOW()
FROM astrologer_applications aa
JOIN users u ON u.id = aa.user_id
WHERE aa.status = 'APPROVED'
  AND u.status != 'deleted'
ON CONFLICT (id) DO UPDATE SET
  is_verified = true,
  verification_status = 'approved',
  updated_at = NOW();

UPDATE astrologer_profiles ap
SET is_verified = true,
    verification_status = 'approved',
    updated_at = NOW()
FROM users u
WHERE ap.id = u.id
  AND u.role = 'astrologer'
  AND u.status = 'active'
  AND (u.is_verified = true OR LOWER(COALESCE(ap.verification_status::text, '')) IN ('approved', 'verified'))
  AND (ap.is_verified = false OR LOWER(COALESCE(ap.verification_status::text, '')) NOT IN ('approved', 'verified'));
