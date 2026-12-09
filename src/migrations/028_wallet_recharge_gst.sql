-- Add base_amount, gst_amount, and purpose to payments table for 18% GST wallet recharges
ALTER TABLE payments ADD COLUMN IF NOT EXISTS base_amount NUMERIC(12,2);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS gst_amount NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS purpose VARCHAR(50);

-- Backfill existing paid/pending rows safely
UPDATE payments
SET base_amount = amount
WHERE base_amount IS NULL;
