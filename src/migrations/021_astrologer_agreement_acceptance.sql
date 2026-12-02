-- 021_astrologer_agreement_acceptance.sql
-- Stores signed AstroWave Astrologer Partner Agreement metadata on verification applications.

ALTER TABLE astrologer_applications
    ADD COLUMN IF NOT EXISTS agreement_accepted BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS agreement_date VARCHAR(50),
    ADD COLUMN IF NOT EXISTS agreement_place VARCHAR(255),
    ADD COLUMN IF NOT EXISTS agreement_signature VARCHAR(255),
    ADD COLUMN IF NOT EXISTS agreement_signed_at TIMESTAMPTZ;
