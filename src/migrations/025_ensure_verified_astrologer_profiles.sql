-- Ensure every verified astrologer user or user matching an APPROVED application
-- (even when matched by email/phone across duplicate records) has an active, verified astrologer_profiles row.

INSERT INTO astrologer_profiles (
  id, display_name, bio, specializations, experience_years, languages,
  per_minute_rate, call_per_minute_rate, is_muhurat_eligible,
  is_chat_enabled, is_call_enabled, is_verified, verification_status,
  is_online, is_busy, rating, total_reviews, total_consultations, updated_at
)
SELECT
  u.id,
  COALESCE(NULLIF(TRIM(aa.display_name), ''), NULLIF(TRIM(p.full_name), ''), 'Astrologer'),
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
  'approved'::verification_status,
  true,
  false,
  5.0,
  0,
  0,
  NOW()
FROM users u
LEFT JOIN profiles p ON p.id = u.id
LEFT JOIN LATERAL (
  SELECT app.id AS matched_id, display_name, bio, skills, years_of_experience, languages
  FROM astrologer_applications app
  WHERE app.status = 'APPROVED'
    AND (
      app.user_id = u.id
      OR (u.email IS NOT NULL AND app.email IS NOT NULL AND LOWER(TRIM(app.email)) = LOWER(TRIM(u.email)))
      OR (
        u.phone IS NOT NULL AND app.phone IS NOT NULL
        AND LENGTH(REGEXP_REPLACE(u.phone, '\D', '', 'g')) >= 10
        AND RIGHT(REGEXP_REPLACE(app.phone, '\D', '', 'g'), 10) = RIGHT(REGEXP_REPLACE(u.phone, '\D', '', 'g'), 10)
      )
    )
  ORDER BY app.created_at DESC
  LIMIT 1
) aa ON true
WHERE u.status != 'deleted'
  AND u.status != 'blocked'
  AND u.status != 'suspended'
  AND (
    (u.role = 'astrologer' AND u.is_verified = true)
    OR aa.matched_id IS NOT NULL
  )
ON CONFLICT (id) DO UPDATE SET
  is_verified = true,
  verification_status = 'approved'::verification_status,
  updated_at = NOW();

UPDATE users u
SET role = 'astrologer',
    status = 'active',
    is_verified = true,
    updated_at = NOW()
FROM astrologer_profiles ap
WHERE ap.id = u.id
  AND ap.is_verified = true
  AND u.status NOT IN ('deleted', 'blocked', 'suspended')
  AND (u.role = 'customer' OR u.status != 'active' OR u.is_verified = false);
