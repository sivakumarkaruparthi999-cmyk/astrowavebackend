-- In-session automatic wallet monitoring, pause/resume grace period & platform billing config

CREATE TABLE IF NOT EXISTS platform_settings (
    key VARCHAR(64) PRIMARY KEY DEFAULT 'default',
    low_balance_warning_seconds INT NOT NULL DEFAULT 120 CHECK (low_balance_warning_seconds >= 15),
    recharge_trigger_seconds INT NOT NULL DEFAULT 60 CHECK (recharge_trigger_seconds >= 10),
    payment_grace_seconds INT NOT NULL DEFAULT 120 CHECK (payment_grace_seconds >= 30),
    min_consultation_minutes INT NOT NULL DEFAULT 1 CHECK (min_consultation_minutes >= 1),
    recharge_packages JSONB NOT NULL DEFAULT '[100, 200, 300, 500, 1000]'::jsonb,
    default_chat_rate NUMERIC(10, 2) NOT NULL DEFAULT 20.00,
    default_call_rate NUMERIC(10, 2) NOT NULL DEFAULT 25.00,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO platform_settings (key)
VALUES ('default')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE consultations
    ADD COLUMN IF NOT EXISTS billing_paused_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS total_paused_seconds INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS recharge_grace_until TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS low_balance_warned_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS pause_reason VARCHAR(60);

ALTER TABLE payments
    ADD COLUMN IF NOT EXISTS consultation_id UUID REFERENCES consultations(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_payments_consultation_id ON payments(consultation_id) WHERE consultation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_consultations_active_grace ON consultations(state, recharge_grace_until) WHERE state = 'ACTIVE';

-- Update continuous minute tick billing to respect payment pause windows (`billing_paused_at` & `total_paused_seconds`)
CREATE OR REPLACE FUNCTION bill_consultation_minute_tick_atomic(
    p_consultation_id UUID,
    p_platform_commission_rate NUMERIC(5, 2) DEFAULT 75.00
)
RETURNS TABLE (
    status VARCHAR,
    consultation_id UUID,
    user_id UUID,
    astrologer_id UUID,
    rate_per_minute NUMERIC,
    elapsed_seconds INT,
    billed_minute INT,
    incremental_charge NUMERIC,
    total_charged NUMERIC,
    wallet_balance NUMERIC
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
    v_consultation RECORD;
    v_wallet RECORD;
    v_elapsed_seconds INT;
    v_elapsed_minutes INT;
    v_minutes_to_bill INT;
    v_incremental_charge NUMERIC(12, 2);
    v_platform_fee NUMERIC(12, 2);
    v_astrologer_earnings NUMERIC(12, 2);
    v_new_wallet_balance NUMERIC(12, 2);
    v_wallet_tx_id UUID;
    v_effective_start TIMESTAMPTZ;
BEGIN
    SELECT * INTO v_consultation
    FROM consultations
    WHERE id = p_consultation_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN QUERY SELECT 'NOT_FOUND'::VARCHAR, p_consultation_id, NULL::UUID, NULL::UUID, 0.00::NUMERIC, 0, 0, 0.00::NUMERIC, 0.00::NUMERIC, 0.00::NUMERIC;
        RETURN;
    END IF;

    v_effective_start := v_consultation.astrologer_joined_at;

    IF v_consultation.state != 'ACTIVE' OR v_effective_start IS NULL THEN
        RETURN QUERY SELECT 'NOT_ACTIVE'::VARCHAR, p_consultation_id, v_consultation.user_id, v_consultation.astrologer_id, COALESCE(v_consultation.rate_per_minute, 0.00), 0, COALESCE(v_consultation.last_billed_minute, 0), 0.00::NUMERIC, COALESCE(v_consultation.total_amount, 0.00), 0.00::NUMERIC;
        RETURN;
    END IF;

    -- Do not bill while consultation is paused for in-session wallet recharge
    IF v_consultation.billing_paused_at IS NOT NULL THEN
        SELECT balance INTO v_new_wallet_balance FROM wallets WHERE wallets.user_id = v_consultation.user_id;
        v_elapsed_seconds := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_consultation.billing_paused_at - v_effective_start)))::INT - COALESCE(v_consultation.total_paused_seconds, 0));
        RETURN QUERY SELECT 'PAUSED'::VARCHAR, p_consultation_id, v_consultation.user_id, v_consultation.astrologer_id, v_consultation.rate_per_minute, v_elapsed_seconds, COALESCE(v_consultation.last_billed_minute, 0), 0.00::NUMERIC, COALESCE(v_consultation.total_amount, 0.00), COALESCE(v_new_wallet_balance, 0.00);
        RETURN;
    END IF;

    v_elapsed_seconds := GREATEST(
        0,
        FLOOR(EXTRACT(EPOCH FROM (NOW() - v_effective_start)))::INT - COALESCE(v_consultation.total_paused_seconds, 0)
    );
    v_elapsed_minutes := FLOOR(v_elapsed_seconds / 60.0)::INT;

    IF v_elapsed_minutes <= COALESCE(v_consultation.last_billed_minute, 0) THEN
        SELECT balance INTO v_new_wallet_balance FROM wallets WHERE wallets.user_id = v_consultation.user_id;
        RETURN QUERY SELECT 'NO_TICK'::VARCHAR, p_consultation_id, v_consultation.user_id, v_consultation.astrologer_id, v_consultation.rate_per_minute, v_elapsed_seconds, COALESCE(v_consultation.last_billed_minute, 0), 0.00::NUMERIC, COALESCE(v_consultation.total_amount, 0.00), COALESCE(v_new_wallet_balance, 0.00);
        RETURN;
    END IF;

    v_minutes_to_bill := v_elapsed_minutes - COALESCE(v_consultation.last_billed_minute, 0);
    v_incremental_charge := ROUND((v_minutes_to_bill * v_consultation.rate_per_minute)::NUMERIC, 2);

    SELECT * INTO v_wallet
    FROM wallets
    WHERE wallets.user_id = v_consultation.user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN QUERY SELECT 'WALLET_NOT_FOUND'::VARCHAR, p_consultation_id, v_consultation.user_id, v_consultation.astrologer_id, v_consultation.rate_per_minute, v_elapsed_seconds, COALESCE(v_consultation.last_billed_minute, 0), 0.00::NUMERIC, COALESCE(v_consultation.total_amount, 0.00), 0.00::NUMERIC;
        RETURN;
    END IF;

    IF v_wallet.balance < v_incremental_charge THEN
        RETURN QUERY SELECT 'INSUFFICIENT_BALANCE'::VARCHAR, p_consultation_id, v_consultation.user_id, v_consultation.astrologer_id, v_consultation.rate_per_minute, v_elapsed_seconds, COALESCE(v_consultation.last_billed_minute, 0), v_incremental_charge, COALESCE(v_consultation.total_amount, 0.00), v_wallet.balance;
        RETURN;
    END IF;

    UPDATE wallets
    SET balance = balance - v_incremental_charge,
        updated_at = NOW()
    WHERE wallets.user_id = v_consultation.user_id
    RETURNING wallets.balance INTO v_new_wallet_balance;

    v_platform_fee := ROUND((v_incremental_charge * (p_platform_commission_rate / 100.0))::NUMERIC, 2);
    v_astrologer_earnings := v_incremental_charge - v_platform_fee;

    INSERT INTO wallet_transactions (
        wallet_id, amount, type, balance_after, reference_type, reference_id, description
    ) VALUES (
        v_consultation.user_id,
        v_incremental_charge,
        'debit',
        v_new_wallet_balance,
        'consultation_tick',
        v_consultation.id,
        'Continuous per-minute charge for consultation (Minute ' || v_elapsed_minutes || ')'
    ) RETURNING id INTO v_wallet_tx_id;

    UPDATE consultations
    SET last_billed_minute = v_elapsed_minutes,
        total_duration_seconds = v_elapsed_seconds,
        duration_seconds = v_elapsed_seconds,
        total_amount = total_amount + v_incremental_charge,
        astrologer_earnings = astrologer_earnings + v_astrologer_earnings,
        platform_fee = platform_fee + v_platform_fee,
        updated_at = NOW()
    WHERE id = p_consultation_id;

    RETURN QUERY SELECT
        'SUCCESS'::VARCHAR,
        p_consultation_id,
        v_consultation.user_id,
        v_consultation.astrologer_id,
        v_consultation.rate_per_minute,
        v_elapsed_seconds,
        v_elapsed_minutes,
        v_incremental_charge,
        ROUND((v_consultation.total_amount + v_incremental_charge)::NUMERIC, 2),
        v_new_wallet_balance;
END;
$$;
