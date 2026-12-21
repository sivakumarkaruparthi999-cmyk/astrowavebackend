-- 033_platform_upgrades_and_fixes.sql
-- Comprehensive, idempotent upgrades for:
--  1. Fixed-price Muhurat services catalog & payment-linked Muhurat orders (Module 2)
--  2. Wallet recharge deduplication, package tracking & GST-aware refund safety (Modules 1 & 6)
--  3. Kundali explicit unknown birth time & timezone persistence (Module 3)
--  4. Secure masked/encrypted vendor bank accounts & Razorpay verification tracking (Module 4)
--  5. Authoritative vendor wallet ledger & atomic withdrawal state machine (Module 5)

-- ---------------------------------------------------------------------------
-- 1. Muhurat Services & Payment-Linked Bookings (Module 2)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS muhurat_services (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug VARCHAR(80) UNIQUE NOT NULL,
    name VARCHAR(150) NOT NULL,
    telugu_name VARCHAR(200) NOT NULL,
    description TEXT,
    fixed_price NUMERIC(10,2) NOT NULL CHECK (fixed_price > 0),
    icon VARCHAR(20),
    display_order INT NOT NULL DEFAULT 0,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO muhurat_services (slug, name, telugu_name, description, fixed_price, icon, display_order, is_active)
VALUES
    ('marriage', 'Marriage Muhurat', 'వివాహ ముహూర్తం', 'Auspicious Vivaha Muhurtham aligned with Nakshatra, Lagna, and Ashtakoot compatibility.', 2116.00, '💍', 1, true),
    ('house_warming', 'House Warming', 'గృహప్రవేశం', 'Sacred Griha Pravesh Muhurat for entering your new home with peace and prosperity.', 1116.00, '🏡', 2, true),
    ('travel', 'Travel Muhurat', 'ప్రయాణ ముహూర్తం', 'Safe Yatra departure timing avoiding Disha Shool and inauspicious yogas.', 516.00, '✈️', 3, true),
    ('vehicle', 'Vehicle Opening', 'వాహన ముహూర్తం', 'Vahan Puja and delivery Muhurat for safety and longevity of your new vehicle.', 516.00, '🚗', 4, true),
    ('religious', 'Religious Ceremony', 'పూజలు, వ్రతాలు', 'Havan, Satyanarayan Vratam, and sacred family ritual timings.', 516.00, '🕉️', 5, true),
    ('naming', 'Naming Ceremony', 'నామకరణం', 'Namkaran Muhurat and Nakshatra-based auspicious syllables for your newborn.', 1116.00, '👶', 6, true),
    ('childbirth', 'Childbirth Muhurat', 'సంతాన సంబంధిత శుభకార్య ముహూర్తం', 'Auspicious planetary windows for childbirth and pediatric samskaras.', 1116.00, '🍼', 7, true),
    ('education', 'Education Muhurat', 'విద్యారంభం', 'Vidyarambham and academic milestone timing for wisdom and focus.', 516.00, '🎓', 8, true),
    ('job_business', 'Job / Business Muhurat', 'ఉద్యోగం / వ్యాపారం', 'Shubh Muhurat for new venture launch, office opening, or career joining.', 1116.00, '💼', 9, true),
    ('other_special', 'Other Special Muhurat', 'ఇతర ప్రత్యేక ముహూర్తాలు', 'Bespoke Vedic Muhurat for bhoomi puja, agreements, and life milestones.', 1116.00, '✨', 10, true)
ON CONFLICT (slug) DO UPDATE SET
    name = EXCLUDED.name,
    telugu_name = EXCLUDED.telugu_name,
    description = EXCLUDED.description,
    fixed_price = EXCLUDED.fixed_price,
    icon = EXCLUDED.icon,
    display_order = EXCLUDED.display_order,
    is_active = true,
    updated_at = NOW();

ALTER TABLE muhurat_orders
    ADD COLUMN IF NOT EXISTS service_id UUID REFERENCES muhurat_services(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS telugu_name VARCHAR(200),
    ADD COLUMN IF NOT EXISTS payment_id UUID REFERENCES payments(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS razorpay_order_id VARCHAR(255),
    ADD COLUMN IF NOT EXISTS razorpay_payment_id VARCHAR(255),
    ADD COLUMN IF NOT EXISTS payment_status VARCHAR(50) NOT NULL DEFAULT 'pending',
    ADD COLUMN IF NOT EXISTS customer_name VARCHAR(255),
    ADD COLUMN IF NOT EXISTS customer_phone VARCHAR(50),
    ADD COLUMN IF NOT EXISTS customer_email VARCHAR(255),
    ADD COLUMN IF NOT EXISTS birth_date DATE,
    ADD COLUMN IF NOT EXISTS birth_time TIME,
    ADD COLUMN IF NOT EXISTS birth_place VARCHAR(255),
    ADD COLUMN IF NOT EXISTS details JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;

UPDATE muhurat_orders
SET payment_status = 'paid',
    paid_at = COALESCE(paid_at, updated_at)
WHERE status IN ('paid', 'confirmed', 'assigned', 'completed')
  AND payment_status = 'pending';

CREATE INDEX IF NOT EXISTS idx_muhurat_orders_astrologer ON muhurat_orders(astrologer_id);
CREATE INDEX IF NOT EXISTS idx_muhurat_orders_status ON muhurat_orders(status, payment_status);

-- ---------------------------------------------------------------------------
-- 2. Wallet Recharge Deduplication & Package Tracking (Modules 1 & 6)
-- ---------------------------------------------------------------------------
ALTER TABLE payments
    ADD COLUMN IF NOT EXISTS package_id VARCHAR(50),
    ADD COLUMN IF NOT EXISTS muhurat_order_id UUID REFERENCES muhurat_orders(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS tax_inclusive BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_tx_unique_recharge_credit
    ON wallet_transactions(wallet_id, reference_type, reference_id)
    WHERE reference_id IS NOT NULL
      AND reference_type IN ('wallet_recharge', 'wallet_topup');

-- ---------------------------------------------------------------------------
-- 3. Kundali Explicit Unknown Birth Time & Timezone (Module 3)
-- ---------------------------------------------------------------------------
ALTER TABLE profiles
    ADD COLUMN IF NOT EXISTS birth_time_unknown BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS timezone VARCHAR(100) NOT NULL DEFAULT 'Asia/Kolkata';

ALTER TABLE user_kundli_profiles
    ADD COLUMN IF NOT EXISTS birth_time_unknown BOOLEAN NOT NULL DEFAULT false;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'user_kundli_profiles'
          AND column_name = 'birth_time'
          AND is_nullable = 'NO'
    ) THEN
        ALTER TABLE user_kundli_profiles ALTER COLUMN birth_time DROP NOT NULL;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Secure Vendor Bank Account Linking & Verification Status (Module 4)
-- ---------------------------------------------------------------------------
ALTER TABLE payout_accounts
    ADD COLUMN IF NOT EXISTS account_number_encrypted TEXT,
    ADD COLUMN IF NOT EXISTS account_number_masked VARCHAR(50),
    ADD COLUMN IF NOT EXISTS account_number_last4 VARCHAR(4),
    ADD COLUMN IF NOT EXISTS verification_status VARCHAR(40) NOT NULL DEFAULT 'verification_pending',
    ADD COLUMN IF NOT EXISTS verification_provider VARCHAR(50),
    ADD COLUMN IF NOT EXISTS razorpay_contact_id VARCHAR(100),
    ADD COLUMN IF NOT EXISTS razorpay_fund_account_id VARCHAR(100),
    ADD COLUMN IF NOT EXISTS razorpay_validation_id VARCHAR(100),
    ADD COLUMN IF NOT EXISTS failure_reason TEXT,
    ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_verification_attempt_at TIMESTAMPTZ;

-- Safely populate masked & last4 metadata for existing payout accounts
UPDATE payout_accounts
SET account_number_last4 = RIGHT(REGEXP_REPLACE(account_number, '[^0-9A-Za-z]', '', 'g'), 4),
    account_number_masked = CASE
        WHEN LENGTH(REGEXP_REPLACE(account_number, '[^0-9A-Za-z]', '', 'g')) > 4
            THEN REPEAT('•', GREATEST(4, LENGTH(REGEXP_REPLACE(account_number, '[^0-9A-Za-z]', '', 'g')) - 4))
                 || RIGHT(REGEXP_REPLACE(account_number, '[^0-9A-Za-z]', '', 'g'), 4)
        ELSE account_number
    END
WHERE account_number IS NOT NULL
  AND account_number != ''
  AND (account_number_masked IS NULL OR account_number_last4 IS NULL);

UPDATE payout_accounts
SET verification_status = CASE
        WHEN is_verified = true THEN 'verified'
        ELSE 'verification_pending'
    END,
    verified_at = CASE WHEN is_verified = true THEN COALESCE(verified_at, updated_at) ELSE verified_at END
WHERE verification_status IS NULL
   OR (is_verified = true AND verification_status = 'verification_pending' AND verification_provider IS NULL);

-- ---------------------------------------------------------------------------
-- 5. Authoritative Vendor Wallet Ledger & Withdrawal State Machine (Module 5)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS provider_wallet_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_uid VARCHAR(64) UNIQUE NOT NULL,
    provider_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
    type VARCHAR(40) NOT NULL CHECK (
        type IN (
            'earning_credit',
            'withdrawal_reserve',
            'withdrawal_completed',
            'withdrawal_reversal',
            'admin_adjustment'
        )
    ),
    balance_after NUMERIC(12,2) NOT NULL CHECK (balance_after >= 0),
    pending_after NUMERIC(12,2) NOT NULL DEFAULT 0.00 CHECK (pending_after >= 0),
    reference_type VARCHAR(60) NOT NULL,
    reference_id UUID,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_provider_wallet_tx_provider
    ON provider_wallet_transactions(provider_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_wallet_tx_unique_ref
    ON provider_wallet_transactions(provider_id, type, reference_type, reference_id)
    WHERE reference_id IS NOT NULL;

ALTER TABLE payout_requests
    ADD COLUMN IF NOT EXISTS transaction_uid VARCHAR(64),
    ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(255),
    ADD COLUMN IF NOT EXISTS failure_reason TEXT,
    ADD COLUMN IF NOT EXISTS gateway_payout_id VARCHAR(100),
    ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payout_req_tx_uid
    ON payout_requests(transaction_uid)
    WHERE transaction_uid IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payout_req_idempotency
    ON payout_requests(idempotency_key)
    WHERE idempotency_key IS NOT NULL;

UPDATE payout_requests
SET transaction_uid = 'WD-' || UPPER(SUBSTRING(REPLACE(id::TEXT, '-', ''), 1, 12))
WHERE transaction_uid IS NULL;

-- Safe non-destructive backfill of existing commissions into vendor wallet ledger
INSERT INTO provider_wallet_transactions (
    transaction_uid, provider_id, amount, type, balance_after, pending_after,
    reference_type, reference_id, description, created_at
)
SELECT
    'EARN-' || UPPER(SUBSTRING(REPLACE(c.id::TEXT, '-', ''), 1, 12)),
    c.provider_id,
    c.provider_net_amount,
    'earning_credit',
    COALESCE(pe.available_balance, 0.00),
    COALESCE(pe.pending_payout_amount, 0.00),
    c.reference_type,
    c.reference_id,
    'Consultation earning credit (25% practitioner share)',
    c.created_at
FROM commissions c
LEFT JOIN provider_earnings pe ON pe.provider_id = c.provider_id
WHERE c.provider_id IS NOT NULL
  AND c.provider_net_amount > 0
  AND c.reference_id IS NOT NULL
ON CONFLICT DO NOTHING;

-- Updated atomic payout approval state machine (prevents double-complete/double-reversal)
CREATE OR REPLACE FUNCTION process_payout_approval(
    p_payout_request_id UUID,
    p_admin_id UUID,
    p_action VARCHAR(20), -- 'APPROVE', 'PROCESSING', 'COMPLETE', 'REJECT', 'FAIL'
    p_notes TEXT DEFAULT NULL,
    p_bank_reference TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
    v_request RECORD;
    v_earnings RECORD;
    v_new_available NUMERIC(12, 2);
    v_new_pending NUMERIC(12, 2);
    v_tx_uid VARCHAR(64);
    v_upper_action VARCHAR(20);
BEGIN
    v_upper_action := UPPER(TRIM(p_action));

    SELECT * INTO v_request
    FROM payout_requests
    WHERE id = p_payout_request_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payout request % not found', p_payout_request_id;
    END IF;

    IF v_request.status IN ('COMPLETED', 'REJECTED', 'FAILED', 'CANCELLED') THEN
        RAISE EXCEPTION 'Payout request % is already finalized with status %', p_payout_request_id, v_request.status;
    END IF;

    SELECT * INTO v_earnings
    FROM provider_earnings
    WHERE provider_id = v_request.provider_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Provider earnings record not found for %', v_request.provider_id;
    END IF;

    IF v_upper_action = 'APPROVE' THEN
        IF v_request.status NOT IN ('REQUESTED', 'UNDER_REVIEW') THEN
            RAISE EXCEPTION 'Cannot approve payout request in status %', v_request.status;
        END IF;
        UPDATE payout_requests
        SET status = 'APPROVED',
            admin_notes = COALESCE(p_notes, admin_notes),
            processed_by = p_admin_id,
            updated_at = NOW()
        WHERE id = p_payout_request_id;

    ELSIF v_upper_action = 'PROCESSING' THEN
        IF v_request.status NOT IN ('REQUESTED', 'UNDER_REVIEW', 'APPROVED') THEN
            RAISE EXCEPTION 'Cannot mark payout request PROCESSING from status %', v_request.status;
        END IF;
        UPDATE payout_requests
        SET status = 'PROCESSING',
            admin_notes = COALESCE(p_notes, admin_notes),
            processed_by = p_admin_id,
            updated_at = NOW()
        WHERE id = p_payout_request_id;

    ELSIF v_upper_action = 'COMPLETE' THEN
        IF v_request.status NOT IN ('REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'PROCESSING') THEN
            RAISE EXCEPTION 'Cannot complete payout request in status %', v_request.status;
        END IF;
        IF v_earnings.pending_payout_amount < v_request.amount THEN
            RAISE EXCEPTION 'Pending payout amount (%) is less than request amount (%)', v_earnings.pending_payout_amount, v_request.amount;
        END IF;

        v_new_pending := v_earnings.pending_payout_amount - v_request.amount;
        v_new_available := v_earnings.available_balance;

        UPDATE provider_earnings
        SET pending_payout_amount = v_new_pending,
            withdrawn_amount = withdrawn_amount + v_request.amount,
            updated_at = NOW()
        WHERE provider_id = v_request.provider_id;

        UPDATE payout_requests
        SET status = 'COMPLETED',
            bank_reference_id = COALESCE(NULLIF(TRIM(p_bank_reference), ''), bank_reference_id, 'REF_' || UPPER(SUBSTRING(REPLACE(p_payout_request_id::TEXT, '-', ''), 1, 10))),
            admin_notes = COALESCE(p_notes, admin_notes),
            completed_at = NOW(),
            processed_by = p_admin_id,
            updated_at = NOW()
        WHERE id = p_payout_request_id;

        v_tx_uid := 'WDC-' || UPPER(SUBSTRING(REPLACE(p_payout_request_id::TEXT, '-', ''), 1, 12));
        INSERT INTO provider_wallet_transactions (
            transaction_uid, provider_id, amount, type, balance_after, pending_after,
            reference_type, reference_id, description, created_at
        ) VALUES (
            v_tx_uid,
            v_request.provider_id,
            v_request.amount,
            'withdrawal_completed',
            v_new_available,
            v_new_pending,
            'payout_request',
            p_payout_request_id,
            COALESCE(p_notes, 'Withdrawal settled to verified bank account'),
            NOW()
        ) ON CONFLICT DO NOTHING;

    ELSIF v_upper_action IN ('REJECT', 'FAIL') THEN
        IF v_request.status NOT IN ('REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'PROCESSING') THEN
            RAISE EXCEPTION 'Cannot % payout request in status %', v_upper_action, v_request.status;
        END IF;

        v_new_pending := GREATEST(0.00, v_earnings.pending_payout_amount - v_request.amount);
        v_new_available := v_earnings.available_balance + v_request.amount;

        UPDATE provider_earnings
        SET pending_payout_amount = v_new_pending,
            available_balance = v_new_available,
            updated_at = NOW()
        WHERE provider_id = v_request.provider_id;

        UPDATE payout_requests
        SET status = CASE WHEN v_upper_action = 'FAIL' THEN 'FAILED'::payout_request_status ELSE 'REJECTED'::payout_request_status END,
            admin_notes = COALESCE(p_notes, admin_notes),
            failure_reason = COALESCE(p_notes, failure_reason, CASE WHEN v_upper_action = 'FAIL' THEN 'Bank payout failed and reversed to wallet' ELSE 'Withdrawal request rejected and reversed to wallet' END),
            failed_at = NOW(),
            processed_by = p_admin_id,
            updated_at = NOW()
        WHERE id = p_payout_request_id;

        v_tx_uid := 'WDR-' || UPPER(SUBSTRING(REPLACE(p_payout_request_id::TEXT, '-', ''), 1, 12));
        INSERT INTO provider_wallet_transactions (
            transaction_uid, provider_id, amount, type, balance_after, pending_after,
            reference_type, reference_id, description, created_at
        ) VALUES (
            v_tx_uid,
            v_request.provider_id,
            v_request.amount,
            'withdrawal_reversal',
            v_new_available,
            v_new_pending,
            'payout_request',
            p_payout_request_id,
            COALESCE(p_notes, 'Withdrawal failed/rejected - amount reversed to available balance'),
            NOW()
        ) ON CONFLICT DO NOTHING;

    ELSE
        RAISE EXCEPTION 'Invalid payout action: %', p_action;
    END IF;
END;
$$;

-- Updated consultation settlement procedure: also logs provider_wallet_transactions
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
    v_pe RECORD;
BEGIN
    IF p_idempotency_key IS NOT NULL THEN
        SELECT id INTO v_existing_billing
        FROM consultation_billing
        WHERE idempotency_key = p_idempotency_key;
        IF FOUND THEN RETURN v_existing_billing; END IF;
    END IF;

    SELECT id INTO v_existing_billing
    FROM consultation_billing
    WHERE consultation_id = p_consultation_id;
    IF FOUND THEN RETURN v_existing_billing; END IF;

    SELECT * INTO v_consultation
    FROM consultations
    WHERE id = p_consultation_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Consultation % not found', p_consultation_id;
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
                updated_at = NOW()
            RETURNING * INTO v_pe;

            INSERT INTO provider_wallet_transactions (
                transaction_uid, provider_id, amount, type, balance_after, pending_after,
                reference_type, reference_id, description, created_at
            ) VALUES (
                'EARN-' || UPPER(SUBSTRING(REPLACE(p_consultation_id::TEXT, '-', ''), 1, 12)),
                v_consultation.astrologer_id,
                v_earnings_to_credit,
                'earning_credit',
                COALESCE(v_pe.available_balance, v_earnings_to_credit),
                COALESCE(v_pe.pending_payout_amount, 0.00),
                'consultation',
                p_consultation_id,
                'Consultation earning credit (25% practitioner share)',
                NOW()
            ) ON CONFLICT DO NOTHING;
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

-- Updated refund procedure: reverse only the credited wallet base_amount (excluding GST) on wallet recharges
CREATE OR REPLACE FUNCTION process_refund_atomic(
    p_payment_id UUID,
    p_amount NUMERIC(12, 2),
    p_reason TEXT,
    p_processed_by UUID DEFAULT NULL,
    p_idempotency_key VARCHAR(255) DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
    v_payment RECORD;
    v_wallet RECORD;
    v_existing_refund UUID;
    v_refund_id UUID;
    v_new_balance NUMERIC(12, 2);
    v_wallet_debit_cap NUMERIC(12, 2);
BEGIN
    IF p_idempotency_key IS NOT NULL THEN
        SELECT id INTO v_existing_refund
        FROM refunds
        WHERE idempotency_key = p_idempotency_key;
        IF FOUND THEN RETURN v_existing_refund; END IF;
    END IF;

    SELECT * INTO v_payment
    FROM payments
    WHERE id = p_payment_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payment % not found', p_payment_id;
    END IF;

    IF v_payment.status NOT IN ('paid', 'partially_refunded') THEN
        RAISE EXCEPTION 'Payment % cannot be refunded because status is %', p_payment_id, v_payment.status;
    END IF;

    IF p_amount <= 0 OR p_amount > v_payment.amount THEN
        RAISE EXCEPTION 'Invalid refund amount: % (original payment: %)', p_amount, v_payment.amount;
    END IF;

    -- Cap wallet reversal to the base credit amount (never debit GST from user wallet)
    IF COALESCE(v_payment.base_amount, v_payment.amount) < v_payment.amount AND v_payment.amount > 0 THEN
        v_wallet_debit_cap := LEAST(
            COALESCE(v_payment.base_amount, p_amount),
            ROUND((p_amount * (COALESCE(v_payment.base_amount, v_payment.amount) / v_payment.amount))::NUMERIC, 2)
        );
    ELSE
        v_wallet_debit_cap := p_amount;
    END IF;

    SELECT * INTO v_wallet
    FROM wallets
    WHERE user_id = v_payment.user_id
    FOR UPDATE;

    IF FOUND AND v_wallet_debit_cap > 0 AND v_wallet.balance >= v_wallet_debit_cap AND COALESCE(v_payment.purpose, 'wallet_topup') IN ('wallet_topup', 'wallet_recharge') THEN
        v_new_balance := v_wallet.balance - v_wallet_debit_cap;
        UPDATE wallets
        SET balance = v_new_balance,
            updated_at = NOW()
        WHERE user_id = v_payment.user_id;

        INSERT INTO wallet_transactions (
            wallet_id, amount, type, balance_after, reference_type, reference_id, description, created_at
        ) VALUES (
            v_payment.user_id,
            v_wallet_debit_cap,
            'debit',
            v_new_balance,
            'refund',
            p_payment_id,
            'Refund reversal: ' || p_reason,
            NOW()
        );
    END IF;

    INSERT INTO refunds (
        payment_id, user_id, amount, currency, status, reason,
        gateway_refund_id, processed_by, processed_at, idempotency_key, created_at, updated_at
    ) VALUES (
        p_payment_id, v_payment.user_id, p_amount, v_payment.currency, 'processed', p_reason,
        'rfnd_' || SUBSTRING(REPLACE(gen_random_uuid()::TEXT, '-', ''), 1, 12),
        p_processed_by, NOW(), p_idempotency_key, NOW(), NOW()
    ) RETURNING id INTO v_refund_id;

    UPDATE payments
    SET status = CASE WHEN p_amount >= v_payment.amount THEN 'refunded'::payment_status ELSE 'partially_refunded'::payment_status END,
        updated_at = NOW()
    WHERE id = p_payment_id;

    RETURN v_refund_id;
END;
$$;
