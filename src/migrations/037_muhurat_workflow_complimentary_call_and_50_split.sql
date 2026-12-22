-- 037_muhurat_workflow_complimentary_call_and_50_split.sql
-- Complete Muhurat Booking Workflow Update:
--  1. Remove Marriage Muhurat from customer-facing service catalog (preserving historical bookings)
--  2. Link each Muhurat booking to a dedicated complimentary 5-minute voice consultation (MUHURAT_INCLUDED_CONSULTATION)
--  3. Store finalized Muhurat calculation details submitted by the astrologer
--  4. Enforce 50/50 Muhurat revenue split with idempotent, duplicate-proof commission accounting
--  5. Ensure complimentary 5-minute consultations NEVER debit customer wallet or add per-minute vendor earnings

-- ---------------------------------------------------------------------------
-- 1. Deactivate Marriage Muhurat from new customer bookings (preserve history)
-- ---------------------------------------------------------------------------
UPDATE muhurat_services
SET is_active = false,
    updated_at = NOW()
WHERE slug = 'marriage';

-- ---------------------------------------------------------------------------
-- 2. Complimentary 5-Minute Consultation Tracking on consultations
-- ---------------------------------------------------------------------------
ALTER TABLE consultations
    ADD COLUMN IF NOT EXISTS billing_mode VARCHAR(40) NOT NULL DEFAULT 'PER_MINUTE',
    ADD COLUMN IF NOT EXISTS muhurat_order_id UUID REFERENCES muhurat_orders(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS included_duration_seconds INT,
    ADD COLUMN IF NOT EXISTS consumed_duration_seconds INT NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_consultations_muhurat_order_unique
    ON consultations(muhurat_order_id)
    WHERE muhurat_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_consultations_billing_mode
    ON consultations(billing_mode, state)
    WHERE billing_mode = 'MUHURAT_INCLUDED_CONSULTATION';

-- ---------------------------------------------------------------------------
-- 3. Finalized Muhurat Details, Consultation Link & 50/50 Commission Columns
-- ---------------------------------------------------------------------------
ALTER TABLE muhurat_orders
    ADD COLUMN IF NOT EXISTS consultation_id UUID REFERENCES consultations(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS consultation_status VARCHAR(40) NOT NULL DEFAULT 'NOT_STARTED',
    ADD COLUMN IF NOT EXISTS consultation_duration_seconds INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS recommended_muhurat_date DATE,
    ADD COLUMN IF NOT EXISTS recommended_time VARCHAR(120),
    ADD COLUMN IF NOT EXISTS tithi VARCHAR(120),
    ADD COLUMN IF NOT EXISTS nakshatra VARCHAR(120),
    ADD COLUMN IF NOT EXISTS suitable_timings TEXT,
    ADD COLUMN IF NOT EXISTS additional_instructions TEXT,
    ADD COLUMN IF NOT EXISTS astrologer_remarks TEXT,
    ADD COLUMN IF NOT EXISTS muhurat_submission_status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
    ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS submitted_by UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS muhurat_chat_consultation_id UUID REFERENCES consultations(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS vendor_commission NUMERIC(12,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS platform_commission NUMERIC(12,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS commission_credited BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS commission_credited_at TIMESTAMPTZ;

-- Backfill 50/50 expected split for existing paid Muhurat orders (no duplicate wallet credit side effects)
UPDATE muhurat_orders
SET vendor_commission = ROUND((amount * 0.50)::NUMERIC, 2),
    platform_commission = ROUND((amount - ROUND((amount * 0.50)::NUMERIC, 2))::NUMERIC, 2)
WHERE payment_status = 'paid'
  AND vendor_commission = 0.00
  AND platform_commission = 0.00
  AND amount > 0;

-- Guard commissions table against duplicate Muhurat booking commission rows
CREATE UNIQUE INDEX IF NOT EXISTS idx_commissions_unique_muhurat
    ON commissions(reference_type, reference_id)
    WHERE reference_type = 'muhurat';

CREATE INDEX IF NOT EXISTS idx_muhurat_orders_submission
    ON muhurat_orders(muhurat_submission_status, status, payment_status);

-- ---------------------------------------------------------------------------
-- 4. Update Continuous Tick Function to Enforce Zero Billing on Included Calls
-- ---------------------------------------------------------------------------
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
    v_total_included_used INT;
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

    -- Complimentary Muhurat included 5-minute consultation: NEVER deduct customer wallet or credit per-minute vendor earnings
    IF COALESCE(v_consultation.billing_mode, 'PER_MINUTE') = 'MUHURAT_INCLUDED_CONSULTATION' THEN
        SELECT balance INTO v_new_wallet_balance FROM wallets WHERE wallets.user_id = v_consultation.user_id;
        v_elapsed_seconds := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - v_effective_start)))::INT - COALESCE(v_consultation.total_paused_seconds, 0));
        v_total_included_used := COALESCE(v_consultation.consumed_duration_seconds, 0) + v_elapsed_seconds;

        UPDATE consultations
        SET total_duration_seconds = v_total_included_used,
            duration_seconds = v_total_included_used,
            total_amount = 0.00,
            astrologer_earnings = 0.00,
            platform_fee = 0.00,
            updated_at = NOW()
        WHERE id = p_consultation_id;

        IF v_consultation.included_duration_seconds IS NOT NULL AND v_total_included_used >= v_consultation.included_duration_seconds THEN
            RETURN QUERY SELECT 'INCLUDED_LIMIT_REACHED'::VARCHAR, p_consultation_id, v_consultation.user_id, v_consultation.astrologer_id, 0.00::NUMERIC, v_total_included_used, 0, 0.00::NUMERIC, 0.00::NUMERIC, COALESCE(v_new_wallet_balance, 0.00);
            RETURN;
        END IF;

        RETURN QUERY SELECT 'INCLUDED_FREE'::VARCHAR, p_consultation_id, v_consultation.user_id, v_consultation.astrologer_id, 0.00::NUMERIC, v_total_included_used, 0, 0.00::NUMERIC, 0.00::NUMERIC, COALESCE(v_new_wallet_balance, 0.00);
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

-- ---------------------------------------------------------------------------
-- 5. Update Final Settlement Function to Respect MUHURAT_INCLUDED_CONSULTATION
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION settle_consultation_billing_atomic(
    p_consultation_id UUID,
    p_duration_seconds INT,
    p_platform_commission_rate NUMERIC(5, 2) DEFAULT 75.00,
    p_idempotency_key VARCHAR(255) DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
    v_consultation RECORD;
    v_wallet RECORD;
    v_existing_billing UUID;
    v_billed_minutes NUMERIC(10, 2);
    v_final_gross_amount NUMERIC(12, 2);
    v_already_charged NUMERIC(12, 2);
    v_remaining_charge NUMERIC(12, 2);
    v_total_platform_fee NUMERIC(12, 2);
    v_total_astrologer_earnings NUMERIC(12, 2);
    v_already_credited_earnings NUMERIC(12, 2);
    v_already_recorded_fee NUMERIC(12, 2);
    v_already_recorded_gross NUMERIC(12, 2);
    v_earnings_to_credit NUMERIC(12, 2);
    v_fee_to_record NUMERIC(12, 2);
    v_gross_to_record NUMERIC(12, 2);
    v_new_wallet_balance NUMERIC(12, 2);
    v_wallet_tx_id UUID;
    v_billing_id UUID;
    v_invoice_number VARCHAR(100);
    v_capped_included_secs INT;
BEGIN
    SELECT * INTO v_consultation
    FROM consultations
    WHERE id = p_consultation_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Consultation % not found', p_consultation_id;
    END IF;

    -- Dedicated branch for complimentary 5-minute Muhurat voice consultation
    IF COALESCE(v_consultation.billing_mode, 'PER_MINUTE') = 'MUHURAT_INCLUDED_CONSULTATION' THEN
        v_capped_included_secs := LEAST(
            COALESCE(v_consultation.included_duration_seconds, 300),
            GREATEST(0, COALESCE(p_duration_seconds, 0))
        );
        v_billed_minutes := ROUND((v_capped_included_secs / 60.0)::NUMERIC, 2);

        SELECT id INTO v_existing_billing
        FROM consultation_billing
        WHERE consultation_id = p_consultation_id;

        IF FOUND THEN
            UPDATE consultation_billing
            SET billed_duration_seconds = GREATEST(billed_duration_seconds, v_capped_included_secs),
                billed_minutes = ROUND((GREATEST(billed_duration_seconds, v_capped_included_secs) / 60.0)::NUMERIC, 2),
                gross_amount = 0.00,
                platform_commission_rate = 0.00,
                platform_fee = 0.00,
                astrologer_earnings = 0.00,
                payment_source = 'muhurat_included',
                status = 'settled'
            WHERE id = v_existing_billing;
            v_billing_id := v_existing_billing;
        ELSE
            INSERT INTO consultation_billing (
                consultation_id, user_id, astrologer_id, rate_per_minute,
                billed_duration_seconds, billed_minutes, gross_amount,
                platform_commission_rate, platform_fee, astrologer_earnings,
                currency, payment_source, wallet_transaction_id, status,
                idempotency_key, created_at
            ) VALUES (
                p_consultation_id, v_consultation.user_id, v_consultation.astrologer_id, 0.00,
                v_capped_included_secs, v_billed_minutes, 0.00,
                0.00, 0.00, 0.00,
                'INR', 'muhurat_included', NULL, 'settled',
                p_idempotency_key, NOW()
            ) RETURNING id INTO v_billing_id;
        END IF;

        UPDATE consultations
        SET state = 'ENDED',
            end_time = NOW(),
            consumed_duration_seconds = v_capped_included_secs,
            total_duration_seconds = v_capped_included_secs,
            duration_seconds = v_capped_included_secs,
            total_amount = 0.00,
            platform_fee = 0.00,
            astrologer_earnings = 0.00,
            updated_at = NOW()
        WHERE id = p_consultation_id;

        IF v_consultation.muhurat_order_id IS NOT NULL THEN
            UPDATE muhurat_orders
            SET consultation_duration_seconds = GREATEST(consultation_duration_seconds, v_capped_included_secs),
                consultation_status = CASE
                    WHEN GREATEST(consultation_duration_seconds, v_capped_included_secs) >= COALESCE(v_consultation.included_duration_seconds, 300)
                        THEN 'COMPLETED'
                    WHEN GREATEST(consultation_duration_seconds, v_capped_included_secs) > 0
                        THEN 'PARTIAL_ENDED'
                    ELSE 'ENDED'
                END,
                updated_at = NOW()
            WHERE id = v_consultation.muhurat_order_id;
        END IF;

        RETURN v_billing_id;
    END IF;

    -- Standard PER_MINUTE consultation settlement (unchanged 75/25 split)
    IF p_idempotency_key IS NOT NULL THEN
        SELECT id INTO v_existing_billing
        FROM consultation_billing
        WHERE idempotency_key = p_idempotency_key;

        IF FOUND THEN
            RETURN v_existing_billing;
        END IF;
    END IF;

    SELECT id INTO v_existing_billing
    FROM consultation_billing
    WHERE consultation_id = p_consultation_id;

    IF FOUND THEN
        RETURN v_existing_billing;
    END IF;

    IF p_duration_seconds <= 0 THEN
        v_billed_minutes := 0.00;
        v_final_gross_amount := 0.00;
    ELSE
        v_billed_minutes := ROUND((p_duration_seconds / 60.0)::NUMERIC, 2);
        v_final_gross_amount := ROUND(((p_duration_seconds / 60.0) * v_consultation.rate_per_minute)::NUMERIC, 2);
    END IF;

    v_already_charged := COALESCE(v_consultation.total_amount, 0.00);
    IF v_already_charged > v_final_gross_amount THEN
        v_final_gross_amount := v_already_charged;
    END IF;
    v_remaining_charge := GREATEST(0.00, v_final_gross_amount - v_already_charged);

    SELECT * INTO v_wallet
    FROM wallets
    WHERE user_id = v_consultation.user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Wallet not found for customer %', v_consultation.user_id;
    END IF;

    IF v_remaining_charge > 0 THEN
        IF v_wallet.balance < v_remaining_charge THEN
            v_remaining_charge := GREATEST(0.00, v_wallet.balance);
            v_final_gross_amount := v_already_charged + v_remaining_charge;
        END IF;

        IF v_remaining_charge > 0 THEN
            v_new_wallet_balance := v_wallet.balance - v_remaining_charge;

            UPDATE wallets
            SET balance = v_new_wallet_balance,
                updated_at = NOW()
            WHERE wallets.user_id = v_consultation.user_id;

            INSERT INTO wallet_transactions (
                wallet_id, amount, type, balance_after, reference_type, reference_id, description, created_at
            ) VALUES (
                v_consultation.user_id,
                v_remaining_charge,
                'debit',
                v_new_wallet_balance,
                'consultation',
                p_consultation_id,
                'Final consultation reconciliation charge (' || v_consultation.type || ')',
                NOW()
            ) RETURNING id INTO v_wallet_tx_id;
        ELSE
            v_new_wallet_balance := v_wallet.balance;
        END IF;
    ELSE
        v_new_wallet_balance := v_wallet.balance;
    END IF;

    -- Authoritative 75% Admin / 25% Astrologer split across entire consultation gross
    v_total_platform_fee := ROUND((v_final_gross_amount * (p_platform_commission_rate / 100.0))::NUMERIC, 2);
    v_total_astrologer_earnings := v_final_gross_amount - v_total_platform_fee;

    SELECT
        COALESCE(SUM(provider_net_amount), 0.00),
        COALESCE(SUM(platform_fee), 0.00),
        COALESCE(SUM(gross_amount), 0.00)
    INTO v_already_credited_earnings, v_already_recorded_fee, v_already_recorded_gross
    FROM commissions
    WHERE reference_type = 'consultation' AND reference_id = p_consultation_id;

    v_earnings_to_credit := GREATEST(0.00, v_total_astrologer_earnings - v_already_credited_earnings);
    v_fee_to_record := GREATEST(0.00, v_total_platform_fee - v_already_recorded_fee);
    v_gross_to_record := GREATEST(0.00, v_final_gross_amount - v_already_recorded_gross);

    IF v_gross_to_record > 0 OR v_earnings_to_credit > 0 OR v_fee_to_record > 0 THEN
        INSERT INTO commissions (
            reference_type, reference_id, customer_id, provider_id,
            gross_amount, commission_rate, platform_fee, provider_net_amount, currency, created_at
        ) VALUES (
            'consultation', p_consultation_id, v_consultation.user_id, v_consultation.astrologer_id,
            v_gross_to_record, p_platform_commission_rate, v_fee_to_record, v_earnings_to_credit, 'INR', NOW()
        );

        IF v_earnings_to_credit > 0 THEN
            INSERT INTO provider_earnings (
                provider_id, total_earned, available_balance, withdrawn_amount, pending_payout_amount, currency, updated_at
            ) VALUES (
                v_consultation.astrologer_id, v_earnings_to_credit, v_earnings_to_credit, 0.00, 0.00, 'INR', NOW()
            )
            ON CONFLICT (provider_id) DO UPDATE
            SET total_earned = provider_earnings.total_earned + v_earnings_to_credit,
                available_balance = provider_earnings.available_balance + v_earnings_to_credit,
                updated_at = NOW();
        END IF;
    END IF;

    INSERT INTO consultation_billing (
        consultation_id, user_id, astrologer_id, rate_per_minute,
        billed_duration_seconds, billed_minutes, gross_amount,
        platform_commission_rate, platform_fee, astrologer_earnings,
        currency, payment_source, wallet_transaction_id, status,
        idempotency_key, created_at
    ) VALUES (
        p_consultation_id, v_consultation.user_id, v_consultation.astrologer_id, v_consultation.rate_per_minute,
        p_duration_seconds, v_billed_minutes, v_final_gross_amount,
        p_platform_commission_rate, v_total_platform_fee, v_total_astrologer_earnings,
        'INR', 'wallet', v_wallet_tx_id, 'settled',
        p_idempotency_key, NOW()
    ) RETURNING id INTO v_billing_id;

    v_invoice_number := 'INV-' || TO_CHAR(NOW(), 'YYYYMMDD') || '-' || SUBSTRING(REPLACE(p_consultation_id::TEXT, '-', ''), 1, 8);
    INSERT INTO invoices (
        invoice_number, user_id, reference_type, reference_id,
        subtotal, tax_amount, total_amount, currency, status, created_at, updated_at
    ) VALUES (
        v_invoice_number, v_consultation.user_id, 'consultation', p_consultation_id,
        v_final_gross_amount, 0.00, v_final_gross_amount, 'INR', 'paid', NOW(), NOW()
    )
    ON CONFLICT (invoice_number) DO NOTHING;

    UPDATE consultations
    SET state = 'ENDED',
        end_time = NOW(),
        total_duration_seconds = p_duration_seconds,
        duration_seconds = p_duration_seconds,
        total_amount = v_final_gross_amount,
        platform_fee = v_total_platform_fee,
        astrologer_earnings = v_total_astrologer_earnings,
        updated_at = NOW()
    WHERE id = p_consultation_id;

    RETURN v_billing_id;
END;
$$;
