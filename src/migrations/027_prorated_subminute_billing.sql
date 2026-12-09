-- Prorated per-second billing for sub-minute and fractional consultation durations
-- Replaces CEIL(p_duration_seconds / 60.0) full-minute rounding with exact fractional billing

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_name = 'consultation_billing'
          AND column_name = 'billed_minutes'
          AND data_type = 'integer'
    ) THEN
        ALTER TABLE consultation_billing
        ALTER COLUMN billed_minutes TYPE NUMERIC(10, 2)
        USING billed_minutes::NUMERIC(10, 2);
    END IF;
END $$;

CREATE OR REPLACE FUNCTION settle_consultation_billing_atomic(
    p_consultation_id UUID,
    p_duration_seconds INT,
    p_platform_commission_rate NUMERIC(5, 2) DEFAULT 20.00,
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
    v_remaining_platform_fee NUMERIC(12, 2);
    v_remaining_astrologer_earnings NUMERIC(12, 2);
    v_total_platform_fee NUMERIC(12, 2);
    v_total_astrologer_earnings NUMERIC(12, 2);
    v_new_wallet_balance NUMERIC(12, 2);
    v_wallet_tx_id UUID;
    v_billing_id UUID;
    v_invoice_number VARCHAR(100);
BEGIN
    -- Idempotency check 1: by idempotency key
    IF p_idempotency_key IS NOT NULL THEN
        SELECT id INTO v_existing_billing
        FROM consultation_billing
        WHERE idempotency_key = p_idempotency_key;

        IF FOUND THEN
            RETURN v_existing_billing;
        END IF;
    END IF;

    -- Idempotency check 2: by consultation ID if already billed
    SELECT id INTO v_existing_billing
    FROM consultation_billing
    WHERE consultation_id = p_consultation_id;

    IF FOUND THEN
        RETURN v_existing_billing;
    END IF;

    -- Row lock consultation
    SELECT * INTO v_consultation
    FROM consultations
    WHERE id = p_consultation_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Consultation % not found', p_consultation_id;
    END IF;

    -- Calculate total duration & prorated final gross amount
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

    -- Row lock customer wallet
    SELECT * INTO v_wallet
    FROM wallets
    WHERE user_id = v_consultation.user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Wallet not found for customer %', v_consultation.user_id;
    END IF;

    -- If remaining charge is needed, debit the remaining amount
    IF v_remaining_charge > 0 THEN
        IF v_wallet.balance < v_remaining_charge THEN
            v_remaining_charge := GREATEST(0.00, v_wallet.balance);
            v_final_gross_amount := v_already_charged + v_remaining_charge;
        END IF;

        IF v_remaining_charge > 0 THEN
            v_new_wallet_balance := v_wallet.balance - v_remaining_charge;
            v_remaining_platform_fee := ROUND((v_remaining_charge * (p_platform_commission_rate / 100.0))::NUMERIC, 2);
            v_remaining_astrologer_earnings := v_remaining_charge - v_remaining_platform_fee;

            -- 1. Deduct wallet
            UPDATE wallets
            SET balance = v_new_wallet_balance,
                updated_at = NOW()
            WHERE wallets.user_id = v_consultation.user_id;

            -- 2. Insert wallet transaction ledger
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

            -- 3. Credit platform commissions
            INSERT INTO commissions (
                reference_type, reference_id, customer_id, provider_id,
                gross_amount, commission_rate, platform_fee, provider_net_amount, currency, created_at
            ) VALUES (
                'consultation', p_consultation_id, v_consultation.user_id, v_consultation.astrologer_id,
                v_remaining_charge, p_platform_commission_rate, v_remaining_platform_fee, v_remaining_astrologer_earnings, 'INR', NOW()
            );

            -- 4. Credit astrologer earnings
            INSERT INTO provider_earnings (
                provider_id, total_earned, available_balance, withdrawn_amount, pending_payout_amount, currency, updated_at
            ) VALUES (
                v_consultation.astrologer_id, v_remaining_astrologer_earnings, v_remaining_astrologer_earnings, 0.00, 0.00, 'INR', NOW()
            )
            ON CONFLICT (provider_id) DO UPDATE
            SET total_earned = provider_earnings.total_earned + v_remaining_astrologer_earnings,
                available_balance = provider_earnings.available_balance + v_remaining_astrologer_earnings,
                updated_at = NOW();
        ELSE
            v_new_wallet_balance := v_wallet.balance;
        END IF;
    ELSE
        v_new_wallet_balance := v_wallet.balance;
    END IF;

    v_total_platform_fee := ROUND((v_final_gross_amount * (p_platform_commission_rate / 100.0))::NUMERIC, 2);
    v_total_astrologer_earnings := v_final_gross_amount - v_total_platform_fee;

    -- 5. Insert consultation billing summary record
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

    -- 6. Generate sequential invoice
    v_invoice_number := 'INV-' || TO_CHAR(NOW(), 'YYYYMMDD') || '-' || SUBSTRING(REPLACE(p_consultation_id::TEXT, '-', ''), 1, 8);
    INSERT INTO invoices (
        invoice_number, user_id, reference_type, reference_id,
        subtotal, tax_amount, total_amount, currency, status, created_at, updated_at
    ) VALUES (
        v_invoice_number, v_consultation.user_id, 'consultation', p_consultation_id,
        v_final_gross_amount, 0.00, v_final_gross_amount, 'INR', 'paid', NOW(), NOW()
    )
    ON CONFLICT (invoice_number) DO NOTHING;

    -- 7. Update consultation status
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
