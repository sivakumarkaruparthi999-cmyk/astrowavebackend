-- 035_payment_call_muhurat_availability.sql
-- Comprehensive schema upgrades for:
--  1. Payment lifecycle states, wallet credit auditability & duplicate detection (Module 1)
--  2. Muhurat astrologer selection, assignment history & booking status lifecycle (Module 3)
--  3. Vendor availability state (ONLINE/OFFLINE/BUSY/UNAVAILABLE), heartbeat tracking,
--     missed/failed calls tracking & callback requests (Modules 2 & 4)

-- ---------------------------------------------------------------------------
-- 1. Payment Lifecycle & Wallet Credit Reconciliation Tracking (Module 1)
-- ---------------------------------------------------------------------------
ALTER TABLE payments
    ADD COLUMN IF NOT EXISTS lifecycle_status VARCHAR(40) NOT NULL DEFAULT 'PENDING',
    ADD COLUMN IF NOT EXISTS wallet_credited BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS wallet_credited_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS wallet_credit_tx_id UUID,
    ADD COLUMN IF NOT EXISTS credited_amount NUMERIC(12,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS duplicate_of_payment_id UUID REFERENCES payments(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS reconciliation_reason TEXT,
    ADD COLUMN IF NOT EXISTS reconciled_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS reconciled_by UUID REFERENCES users(id) ON DELETE SET NULL;

-- Safe non-destructive backfill for historical payments & wallet credit matching
UPDATE payments p
SET wallet_credited = true,
    wallet_credited_at = COALESCE(p.wallet_credited_at, wt.created_at),
    wallet_credit_tx_id = COALESCE(p.wallet_credit_tx_id, wt.id),
    credited_amount = CASE WHEN COALESCE(p.credited_amount, 0) = 0 THEN wt.amount ELSE p.credited_amount END
FROM wallet_transactions wt
WHERE wt.reference_id = p.id
  AND wt.type = 'credit'
  AND wt.reference_type IN ('wallet_recharge', 'wallet_topup');

UPDATE payments p
SET lifecycle_status = CASE
    WHEN p.status = 'refunded' THEN 'REFUNDED'
    WHEN p.status = 'failed' THEN 'FAILED'
    WHEN p.status = 'paid' AND COALESCE(p.purpose, 'wallet_topup') IN ('wallet_topup', 'wallet_recharge') AND p.wallet_credited = false
        THEN 'RECONCILIATION_REQUIRED'
    WHEN p.status = 'paid' THEN 'SUCCESS'
    ELSE 'PENDING'
END;

CREATE INDEX IF NOT EXISTS idx_payments_lifecycle_status
    ON payments(lifecycle_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_reconciliation
    ON payments(status, wallet_credited, created_at DESC);

-- ---------------------------------------------------------------------------
-- 2. Muhurat Astrologer Selection & Booking Audit History (Module 3)
-- ---------------------------------------------------------------------------
ALTER TABLE muhurat_orders
    ADD COLUMN IF NOT EXISTS requested_time VARCHAR(20),
    ADD COLUMN IF NOT EXISTS assignment_mode VARCHAR(30) NOT NULL DEFAULT 'UNASSIGNED',
    ADD COLUMN IF NOT EXISTS assigned_by UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS vendor_response_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS vendor_rejection_reason TEXT;

UPDATE muhurat_orders
SET assignment_mode = CASE
    WHEN astrologer_id IS NOT NULL THEN 'ADMIN_ASSIGNED'
    ELSE 'UNASSIGNED'
END
WHERE assignment_mode = 'UNASSIGNED' AND astrologer_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS muhurat_booking_history (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES muhurat_orders(id) ON DELETE CASCADE,
    previous_status VARCHAR(50),
    new_status VARCHAR(50) NOT NULL,
    previous_astrologer_id UUID REFERENCES users(id) ON DELETE SET NULL,
    new_astrologer_id UUID REFERENCES users(id) ON DELETE SET NULL,
    actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
    actor_role VARCHAR(30),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_muhurat_booking_history_order
    ON muhurat_booking_history(order_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 3. Vendor Availability, Heartbeat Monitoring & Missed/Callback Tracking (M2/M4)
-- ---------------------------------------------------------------------------
ALTER TABLE astrologer_profiles
    ADD COLUMN IF NOT EXISTS availability_state VARCHAR(20) NOT NULL DEFAULT 'OFFLINE',
    ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS active_socket_count INT NOT NULL DEFAULT 0;

UPDATE astrologer_profiles
SET availability_state = CASE
        WHEN is_online = true AND is_busy = true THEN 'BUSY'
        WHEN is_online = true THEN 'ONLINE'
        ELSE 'OFFLINE'
    END,
    last_heartbeat_at = CASE
        WHEN is_online = true AND last_heartbeat_at IS NULL THEN NOW()
        ELSE last_heartbeat_at
    END;

CREATE INDEX IF NOT EXISTS idx_astrologers_availability_heartbeat
    ON astrologer_profiles(availability_state, is_online, last_heartbeat_at);

ALTER TABLE consultations
    ADD COLUMN IF NOT EXISTS call_failure_reason TEXT,
    ADD COLUMN IF NOT EXISTS missed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS missed_by UUID REFERENCES users(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS callback_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    astrologer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel VARCHAR(20) NOT NULL DEFAULT 'call',
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CALLED_BACK', 'CANCELLED', 'EXPIRED')),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_callback_requests_astrologer
    ON callback_requests(astrologer_id, status, created_at DESC);
