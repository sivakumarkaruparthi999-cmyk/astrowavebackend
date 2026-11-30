-- Migration 019: Persistent uploaded files storage in PostgreSQL
-- Ensures photos, certificates, identity proofs, and documents survive Railway container redeployments.

CREATE TABLE IF NOT EXISTS uploaded_files (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    filename VARCHAR(255) UNIQUE NOT NULL,
    subfolder VARCHAR(50) NOT NULL,
    mime_type VARCHAR(100) NOT NULL,
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_uploaded_files_filename ON uploaded_files(filename);
CREATE INDEX IF NOT EXISTS idx_uploaded_files_subfolder ON uploaded_files(subfolder);
