-- 020_astrologer_kyc_and_bank_details.sql
-- Adds mandatory KYC (Aadhaar, PAN, Document Names) and Bank Settlement Details
-- (Bank Name, Account Holder Name, Account Number, IFSC Code) to astrologer applications and payout accounts.

ALTER TABLE astrologer_applications
    ADD COLUMN IF NOT EXISTS aadhaar_number VARCHAR(20),
    ADD COLUMN IF NOT EXISTS pan_number VARCHAR(20),
    ADD COLUMN IF NOT EXISTS document_names TEXT[] DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS certificate_names TEXT[] DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS bank_name VARCHAR(255),
    ADD COLUMN IF NOT EXISTS account_holder_name VARCHAR(255),
    ADD COLUMN IF NOT EXISTS account_number VARCHAR(100),
    ADD COLUMN IF NOT EXISTS ifsc_code VARCHAR(50),
    ADD COLUMN IF NOT EXISTS upi_id VARCHAR(100);

ALTER TABLE payout_accounts
    ADD COLUMN IF NOT EXISTS bank_name VARCHAR(255);
