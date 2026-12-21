-- 034_horoscope_and_kundli_fixes.sql
-- Stores deterministic IST-date Vedic Daily Horoscopes per zodiac sign (English & Telugu)
-- preventing stale predictions, timezone drift, and cross-sign cache pollution.

CREATE TABLE IF NOT EXISTS daily_horoscopes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    horoscope_date DATE NOT NULL,
    sign_slug VARCHAR(32) NOT NULL CHECK (
        sign_slug IN (
            'aries', 'taurus', 'gemini', 'cancer', 'leo', 'virgo',
            'libra', 'scorpio', 'sagittarius', 'capricorn', 'aquarius', 'pisces'
        )
    ),
    rashi_number SMALLINT NOT NULL CHECK (rashi_number BETWEEN 1 AND 12),
    rashi_english VARCHAR(40) NOT NULL,
    rashi_sanskrit VARCHAR(40) NOT NULL,
    rashi_telugu VARCHAR(60) NOT NULL,
    zodiac_english VARCHAR(40) NOT NULL,
    zodiac_telugu VARCHAR(60) NOT NULL,
    moon_rashi_today VARCHAR(60) NOT NULL,
    sun_rashi_today VARCHAR(60) NOT NULL,
    nakshatra_today VARCHAR(60) NOT NULL,
    gochar_house SMALLINT NOT NULL CHECK (gochar_house BETWEEN 1 AND 12),
    prediction_en TEXT NOT NULL,
    prediction_te TEXT NOT NULL,
    career_en TEXT NOT NULL,
    career_te TEXT NOT NULL,
    love_en TEXT NOT NULL,
    love_te TEXT NOT NULL,
    health_en TEXT NOT NULL,
    health_te TEXT NOT NULL,
    finance_en TEXT NOT NULL,
    finance_te TEXT NOT NULL,
    remedy_en TEXT NOT NULL,
    remedy_te TEXT NOT NULL,
    lucky_number SMALLINT NOT NULL,
    lucky_color_en VARCHAR(60) NOT NULL,
    lucky_color_te VARCHAR(60) NOT NULL,
    compatibility_sign VARCHAR(40) NOT NULL,
    rating_score NUMERIC(3,1) NOT NULL DEFAULT 4.0,
    transit_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_daily_horoscopes_date_sign UNIQUE (horoscope_date, sign_slug)
);

CREATE INDEX IF NOT EXISTS idx_daily_horoscopes_date
    ON daily_horoscopes(horoscope_date DESC, rashi_number ASC);
