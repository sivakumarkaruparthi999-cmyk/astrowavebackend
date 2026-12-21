import { getRazorpayKeyId, getRazorpayKeySecret, getRazorpayMode } from '../config/razorpay.js';

export type BankVerificationStatus =
  | 'not_connected'
  | 'verification_pending'
  | 'verified'
  | 'verification_failed';

export interface IfscLookupResult {
  valid: boolean;
  ifsc: string;
  bankName?: string;
  branch?: string;
  city?: string;
  state?: string;
  error?: string;
}

export interface RazorpayBankVerificationResult {
  status: BankVerificationStatus;
  isVerified: boolean;
  bankName?: string;
  branch?: string;
  verificationProvider: 'razorpay_ifsc' | 'razorpayx';
  razorpayContactId?: string | null;
  razorpayFundAccountId?: string | null;
  razorpayValidationId?: string | null;
  failureReason?: string | null;
}

const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const ACCOUNT_NUMBER_REGEX = /^\d{9,18}$/;
const UPI_REGEX = /^[a-zA-Z0-9.\-_]{2,64}@[a-zA-Z]{2,32}$/;

export function validateBankAccountInputs(params: {
  accountType: string;
  accountHolderName?: string;
  accountNumber?: string;
  ifscCode?: string;
  upiId?: string;
}): { valid: boolean; error?: string; normalizedIfsc?: string; normalizedAccount?: string; normalizedUpi?: string } {
  const holder = String(params.accountHolderName || '').trim();
  if (holder.length < 2 || holder.length > 120) {
    return { valid: false, error: 'Account holder name must be between 2 and 120 characters' };
  }

  if (params.accountType === 'upi') {
    const upi = String(params.upiId || '').trim();
    if (!UPI_REGEX.test(upi)) {
      return { valid: false, error: 'Invalid UPI ID format (expected format: name@bank)' };
    }
    return { valid: true, normalizedUpi: upi.toLowerCase() };
  }

  const normalizedAccount = String(params.accountNumber || '').replace(/\s+/g, '');
  if (!ACCOUNT_NUMBER_REGEX.test(normalizedAccount)) {
    return { valid: false, error: 'Bank account number must contain 9 to 18 digits' };
  }

  const normalizedIfsc = String(params.ifscCode || '').trim().toUpperCase();
  if (!IFSC_REGEX.test(normalizedIfsc)) {
    return { valid: false, error: 'Invalid IFSC code format (expected 11 characters, e.g. HDFC0001234)' };
  }

  return { valid: true, normalizedAccount, normalizedIfsc };
}

/**
 * Validates an IFSC code via Razorpay's official IFSC directory API (https://ifsc.razorpay.com/{IFSC}).
 */
export async function validateIfscWithRazorpay(ifsc: string): Promise<IfscLookupResult> {
  const cleanIfsc = String(ifsc || '').trim().toUpperCase();
  if (!IFSC_REGEX.test(cleanIfsc)) {
    return { valid: false, ifsc: cleanIfsc, error: 'Invalid IFSC code format' };
  }

  // Skip external network calls only in isolated NODE_ENV=test runs unless explicitly requested
  if (process.env.NODE_ENV === 'test' && process.env.ALLOW_LIVE_IFSC_IN_TEST !== 'true') {
    return {
      valid: true,
      ifsc: cleanIfsc,
      bankName: `${cleanIfsc.slice(0, 4)} Bank`,
      branch: 'Test Branch',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`https://ifsc.razorpay.com/${encodeURIComponent(cleanIfsc)}`, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });

    if (res.status === 404) {
      return { valid: false, ifsc: cleanIfsc, error: `IFSC code ${cleanIfsc} not found in Razorpay IFSC directory` };
    }
    if (!res.ok) {
      return { valid: false, ifsc: cleanIfsc, error: `Razorpay IFSC lookup returned HTTP ${res.status}` };
    }

    const data: any = await res.json();
    return {
      valid: true,
      ifsc: cleanIfsc,
      bankName: data.BANK ? String(data.BANK).trim() : undefined,
      branch: data.BRANCH ? String(data.BRANCH).trim() : undefined,
      city: data.CITY ? String(data.CITY).trim() : undefined,
      state: data.STATE ? String(data.STATE).trim() : undefined,
    };
  } catch (err: any) {
    return {
      valid: false,
      ifsc: cleanIfsc,
      error: `Unable to validate IFSC with Razorpay: ${err?.message || 'network timeout'}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function razorpayApiRequest(path: string, method: 'GET' | 'POST', body?: Record<string, any>) {
  const keyId = getRazorpayKeyId();
  const keySecret = getRazorpayKeySecret();
  if (!keyId || !keySecret) {
    throw new Error('Razorpay credentials are not configured');
  }
  const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`https://api.razorpay.com/v1${path}`, {
      method,
      signal: controller.signal,
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data: any = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verifies a bank account via official Razorpay APIs:
 * 1. Validates IFSC via https://ifsc.razorpay.com/{ifsc}
 * 2. When RazorpayX credentials & RAZORPAYX_ACCOUNT_NUMBER are configured, creates a RazorpayX Contact,
 *    Fund Account, and Fund Account Validation (penny drop).
 * 3. Never simulates or fakes verification success: returns 'verification_pending' if RazorpayX
 *    penny drop is awaiting activation or webhook completion, or 'verification_failed' if Razorpay rejects it.
 */
export async function verifyBankAccountWithRazorpay(params: {
  providerId: string;
  accountHolderName: string;
  accountNumber?: string;
  ifscCode?: string;
  bankName?: string;
  accountType: 'bank_account' | 'upi';
  upiId?: string;
  email?: string | null;
  phone?: string | null;
  existingContactId?: string | null;
  existingFundAccountId?: string | null;
}): Promise<RazorpayBankVerificationResult> {
  let resolvedBankName = params.bankName ? String(params.bankName).trim() : undefined;
  let branch: string | undefined;

  // 1. Validate IFSC for bank accounts using official Razorpay IFSC API
  if (params.accountType === 'bank_account' && params.ifscCode) {
    const ifscLookup = await validateIfscWithRazorpay(params.ifscCode);
    if (!ifscLookup.valid) {
      return {
        status: 'verification_failed',
        isVerified: false,
        verificationProvider: 'razorpay_ifsc',
        failureReason: ifscLookup.error || 'IFSC validation failed with Razorpay',
      };
    }
    resolvedBankName = resolvedBankName || ifscLookup.bankName;
    branch = ifscLookup.branch;
  }

  // In automated unit tests or when RazorpayX payout source account isn't enabled,
  // honestly keep verification_pending (never fake a verified bank account).
  const razorpayxAccountNumber = (process.env.RAZORPAYX_ACCOUNT_NUMBER || '').trim();
  const keyId = getRazorpayKeyId();
  const keySecret = getRazorpayKeySecret();

  if (process.env.NODE_ENV === 'test' || !keyId || !keySecret) {
    return {
      status: 'verification_pending',
      isVerified: false,
      bankName: resolvedBankName,
      branch,
      verificationProvider: 'razorpay_ifsc',
      failureReason: !keyId || !keySecret
        ? 'IFSC verified. Awaiting Razorpay gateway credentials or admin verification.'
        : 'IFSC validated. Bank penny-drop validation pending.',
    };
  }

  // 2. Attempt official RazorpayX Contact + Fund Account + Validation APIs
  let contactId = params.existingContactId || null;
  let fundAccountId = params.existingFundAccountId || null;

  try {
    if (!contactId) {
      const contactRes = await razorpayApiRequest('/contacts', 'POST', {
        name: params.accountHolderName,
        email: params.email || undefined,
        contact: params.phone || undefined,
        type: 'vendor',
        reference_id: params.providerId,
      });

      if (!contactRes.ok || !contactRes.data?.id) {
        const desc = contactRes.data?.error?.description || `RazorpayX Contacts API HTTP ${contactRes.status}`;
        const razorpayXDisabled =
          contactRes.status === 401 ||
          contactRes.status === 403 ||
          contactRes.status === 404 ||
          String(desc).toLowerCase().includes('not enabled') ||
          String(desc).toLowerCase().includes('access denied');

        return {
          status: razorpayXDisabled ? 'verification_pending' : 'verification_failed',
          isVerified: false,
          bankName: resolvedBankName,
          branch,
          verificationProvider: razorpayXDisabled ? 'razorpay_ifsc' : 'razorpayx',
          failureReason: razorpayXDisabled
            ? `IFSC verified (${resolvedBankName || params.ifscCode}). RazorpayX Contacts/Penny-Drop is not enabled on this ${getRazorpayMode()} key — pending admin review.`
            : desc,
        };
      }
      contactId = contactRes.data.id;
    }

    if (!fundAccountId) {
      const faPayload =
        params.accountType === 'upi'
          ? {
              contact_id: contactId,
              account_type: 'vpa',
              vpa: { address: params.upiId },
            }
          : {
              contact_id: contactId,
              account_type: 'bank_account',
              bank_account: {
                name: params.accountHolderName,
                ifsc: params.ifscCode,
                account_number: params.accountNumber,
              },
            };

      const faRes = await razorpayApiRequest('/fund_accounts', 'POST', faPayload);
      if (!faRes.ok || !faRes.data?.id) {
        const desc = faRes.data?.error?.description || `RazorpayX Fund Account API HTTP ${faRes.status}`;
        return {
          status: 'verification_failed',
          isVerified: false,
          bankName: resolvedBankName,
          branch,
          verificationProvider: 'razorpayx',
          razorpayContactId: contactId,
          failureReason: desc,
        };
      }
      fundAccountId = faRes.data.id;
    }

    if (!razorpayxAccountNumber) {
      return {
        status: 'verification_pending',
        isVerified: false,
        bankName: resolvedBankName,
        branch,
        verificationProvider: 'razorpayx',
        razorpayContactId: contactId,
        razorpayFundAccountId: fundAccountId,
        failureReason: 'Fund account registered with Razorpay. Configure RAZORPAYX_ACCOUNT_NUMBER to enable automated penny-drop or verify via Admin.',
      };
    }

    const valRes = await razorpayApiRequest('/fund_accounts/validations', 'POST', {
      account_number: razorpayxAccountNumber,
      fund_account: { id: fundAccountId },
      amount: 100,
      currency: 'INR',
      notes: { provider_id: params.providerId },
    });

    if (!valRes.ok || !valRes.data?.id) {
      const desc = valRes.data?.error?.description || `Razorpay Fund Account Validation HTTP ${valRes.status}`;
      return {
        status: 'verification_failed',
        isVerified: false,
        bankName: resolvedBankName,
        branch,
        verificationProvider: 'razorpayx',
        razorpayContactId: contactId,
        razorpayFundAccountId: fundAccountId,
        failureReason: desc,
      };
    }

    const valStatus = String(valRes.data.status || '').toLowerCase();
    const accountActive = valRes.data?.results?.account_status === 'active';

    if (valStatus === 'completed' && accountActive) {
      return {
        status: 'verified',
        isVerified: true,
        bankName: resolvedBankName,
        branch,
        verificationProvider: 'razorpayx',
        razorpayContactId: contactId,
        razorpayFundAccountId: fundAccountId,
        razorpayValidationId: valRes.data.id,
        failureReason: null,
      };
    }

    if (valStatus === 'failed') {
      return {
        status: 'verification_failed',
        isVerified: false,
        bankName: resolvedBankName,
        branch,
        verificationProvider: 'razorpayx',
        razorpayContactId: contactId,
        razorpayFundAccountId: fundAccountId,
        razorpayValidationId: valRes.data.id,
        failureReason: valRes.data?.results?.error_reason || 'Bank account validation failed at RazorpayX',
      };
    }

    return {
      status: 'verification_pending',
      isVerified: false,
      bankName: resolvedBankName,
      branch,
      verificationProvider: 'razorpayx',
      razorpayContactId: contactId,
      razorpayFundAccountId: fundAccountId,
      razorpayValidationId: valRes.data.id,
      failureReason: null,
    };
  } catch (err: any) {
    return {
      status: 'verification_pending',
      isVerified: false,
      bankName: resolvedBankName,
      branch,
      verificationProvider: 'razorpay_ifsc',
      razorpayContactId: contactId,
      razorpayFundAccountId: fundAccountId,
      failureReason: `IFSC verified; RazorpayX validation request deferred (${err?.message || 'network timeout'}). Retry verification or contact admin.`,
    };
  }
}
