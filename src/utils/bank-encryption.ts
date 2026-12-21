import crypto from 'crypto';

function getEncryptionKey(): Buffer {
  const secret =
    process.env.BANK_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    'astrowave_bank_encryption_dev_fallback_key';
  return crypto.createHash('sha256').update(String(secret)).digest();
}

export function getLast4Digits(value?: string | null): string | null {
  if (!value) return null;
  const cleaned = String(value).replace(/\s+/g, '');
  if (!cleaned) return null;
  return cleaned.length <= 4 ? cleaned : cleaned.slice(-4);
}

export function maskBankAccountNumber(value?: string | null, precomputedMasked?: string | null): string | null {
  if (precomputedMasked && precomputedMasked.trim()) {
    return precomputedMasked.trim();
  }
  if (!value) return null;
  const cleaned = String(value).replace(/\s+/g, '');
  if (!cleaned) return null;
  if (cleaned.length <= 4) {
    return '•'.repeat(Math.max(4, cleaned.length));
  }
  const maskLen = Math.max(4, cleaned.length - 4);
  return `${'•'.repeat(maskLen)}${cleaned.slice(-4)}`;
}

export function maskSensitiveIdentifier(value?: string | null, visibleTail = 4): string | null {
  if (!value) return null;
  const cleaned = String(value).trim();
  if (!cleaned) return null;
  if (cleaned.length <= visibleTail) return '•'.repeat(cleaned.length);
  return `${'•'.repeat(cleaned.length - visibleTail)}${cleaned.slice(-visibleTail)}`;
}

export function encryptBankAccountNumber(plainAccountNumber: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainAccountNumber, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptBankAccountNumber(encryptedPayload?: string | null): string | null {
  if (!encryptedPayload) return null;
  const raw = String(encryptedPayload).trim();
  if (!raw.startsWith('v1:')) {
    return raw;
  }
  const parts = raw.split(':');
  if (parts.length !== 4) return null;
  try {
    const key = getEncryptionKey();
    const iv = Buffer.from(parts[1], 'hex');
    const authTag = Buffer.from(parts[2], 'hex');
    const encrypted = Buffer.from(parts[3], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}
