import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'crypto';
import app from '../src/app.js';
import { queryPostgres, queryPostgresSingle } from '../src/config/db.js';
import { signAccessToken } from '../src/auth/jwt.js';
import { WalletService } from '../src/services/wallet.service.js';
import { PaymentsService } from '../src/services/payments.service.js';
import { resolveWalletRechargePricing, PREDEFINED_RECHARGE_BASE_AMOUNTS } from '../src/services/recharge-packages.js';
import { encryptBankAccountNumber, decryptBankAccountNumber } from '../src/utils/bank-encryption.js';
import { formatPgDateIso, normalizeBirthTime24h, formatBirthTime12hStrict } from '../src/utils/birth-time.js';

let server: http.Server;
let baseUrl = '';

let customerId = '';
let astrologerUserId = '';
let astrologerProfileId = '';
let adminUserId = '';
let supportUserId = '';

let customerToken = '';
let astrologerToken = '';
let adminToken = '';
let supportToken = '';

const createdConsultationIds: string[] = [];
const createdPaymentIds: string[] = [];
const createdMuhuratOrderIds: string[] = [];

const RAZORPAY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'test_secret_for_razorpay';

function makeSignature(orderId: string, paymentId: string): string {
  return crypto
    .createHmac('sha256', RAZORPAY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
}

async function apiJson(path: string, options: RequestInit = {}, token?: string): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const res = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers,
  });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

before(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  const cust = await queryPostgresSingle(
    `INSERT INTO users (email, phone, password_hash, role)
     VALUES ($1, $2, 'hash', 'customer') RETURNING id`,
    [`e2e_cust_${suffix}@test.com`, `+9198${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  customerId = cust.id;
  await queryPostgres(
    `INSERT INTO profiles (id, full_name, date_of_birth, time_of_birth, place_of_birth, latitude, longitude, timezone)
     VALUES ($1, 'E2E Seeker', '1994-06-15', '06:30:00', 'Hyderabad, India', 17.3850, 78.4867, 'Asia/Kolkata')`,
    [customerId]
  );
  await WalletService.getWallet(customerId);

  const astro = await queryPostgresSingle(
    `INSERT INTO users (email, phone, password_hash, role)
     VALUES ($1, $2, 'hash', 'astrologer') RETURNING id`,
    [`e2e_astro_${suffix}@test.com`, `+9197${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  astrologerUserId = astro.id;
  await queryPostgres(`INSERT INTO profiles (id, full_name) VALUES ($1, 'Acharya E2E')`, [astrologerUserId]);
  const ap = await queryPostgresSingle(
    `INSERT INTO astrologer_profiles (id, display_name, per_minute_rate, is_verified, is_online)
     VALUES ($1, 'Acharya E2E', 20.00, true, true) RETURNING id`,
    [astrologerUserId]
  );
  astrologerProfileId = ap.id;
  await queryPostgres(
    `INSERT INTO provider_earnings (provider_id, total_earned, available_balance, pending_payout_amount, withdrawn_amount)
     VALUES ($1, 2000.00, 2000.00, 0.00, 0.00)
     ON CONFLICT (provider_id) DO UPDATE SET total_earned = 2000.00, available_balance = 2000.00, pending_payout_amount = 0.00, withdrawn_amount = 0.00`,
    [astrologerUserId]
  );

  const admin = await queryPostgresSingle(
    `INSERT INTO users (email, phone, password_hash, role)
     VALUES ($1, $2, 'hash', 'admin') RETURNING id`,
    [`e2e_admin_${suffix}@test.com`, `+9196${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  adminUserId = admin.id;
  await queryPostgres(`INSERT INTO profiles (id, full_name) VALUES ($1, 'Admin E2E')`, [adminUserId]);

  const support = await queryPostgresSingle(
    `INSERT INTO users (email, phone, password_hash, role)
     VALUES ($1, $2, 'hash', 'support') RETURNING id`,
    [`e2e_support_${suffix}@test.com`, `+9195${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  supportUserId = support.id;
  await queryPostgres(`INSERT INTO profiles (id, full_name) VALUES ($1, 'Support E2E')`, [supportUserId]);

  customerToken = signAccessToken({ userId: customerId, role: 'customer', email: `e2e_cust_${suffix}@test.com` });
  astrologerToken = signAccessToken({ userId: astrologerUserId, role: 'astrologer', email: `e2e_astro_${suffix}@test.com` });
  adminToken = signAccessToken({ userId: adminUserId, role: 'admin', email: `e2e_admin_${suffix}@test.com` });
  supportToken = signAccessToken({ userId: supportUserId, role: 'support', email: `e2e_support_${suffix}@test.com` });
});

after(async () => {
  try {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const allUserIds = [customerId, astrologerUserId, adminUserId, supportUserId].filter(Boolean);
    if (allUserIds.length > 0) {
      await queryPostgres(`DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[])`, [allUserIds]);
      await queryPostgres(`DELETE FROM provider_wallet_transactions WHERE provider_id = ANY($1::uuid[])`, [allUserIds]);
      await queryPostgres(`DELETE FROM payout_requests WHERE provider_id = ANY($1::uuid[])`, [allUserIds]);
      await queryPostgres(`DELETE FROM payout_accounts WHERE provider_id = ANY($1::uuid[])`, [allUserIds]);
      await queryPostgres(`DELETE FROM provider_earnings WHERE provider_id = ANY($1::uuid[])`, [allUserIds]);
      await queryPostgres(`DELETE FROM invoices WHERE user_id = ANY($1::uuid[])`, [allUserIds]);
      if (createdMuhuratOrderIds.length > 0) {
        await queryPostgres(`DELETE FROM muhurat_orders WHERE id = ANY($1::uuid[])`, [createdMuhuratOrderIds]);
      }
      await queryPostgres(`DELETE FROM muhurat_orders WHERE user_id = ANY($1::uuid[])`, [allUserIds]);
      if (createdConsultationIds.length > 0) {
        await queryPostgres(`DELETE FROM consultations WHERE id = ANY($1::uuid[])`, [createdConsultationIds]);
      }
      await queryPostgres(`DELETE FROM consultations WHERE user_id = ANY($1::uuid[])`, [allUserIds]);
      await queryPostgres(
        `DELETE FROM payment_attempts WHERE payment_id IN (SELECT id FROM payments WHERE user_id = ANY($1::uuid[]))`,
        [allUserIds]
      );
      await queryPostgres(`DELETE FROM refunds WHERE user_id = ANY($1::uuid[])`, [allUserIds]);
      await queryPostgres(`DELETE FROM payments WHERE user_id = ANY($1::uuid[])`, [allUserIds]);
      await queryPostgres(`DELETE FROM wallet_transactions WHERE wallet_id = ANY($1::uuid[])`, [allUserIds]);
      await queryPostgres(`DELETE FROM wallets WHERE user_id = ANY($1::uuid[])`, [allUserIds]);
      await queryPostgres(`DELETE FROM user_kundli_profiles WHERE user_id = ANY($1::uuid[])`, [allUserIds]);
      await queryPostgres(`DELETE FROM astrologer_profiles WHERE id = ANY($1::uuid[])`, [allUserIds]);
      await queryPostgres(`DELETE FROM profiles WHERE id = ANY($1::uuid[])`, [allUserIds]);
      await queryPostgres(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [allUserIds]);
    }
  } finally {
    setTimeout(() => process.exit(0), 100);
  }
});

// -----------------------------------------------------------------------------
// MODULE 1 & 6: Wallet Packages, Single 18% GST, Idempotency & Refunds
// -----------------------------------------------------------------------------
test('M1/M6.1: Fixed 5 recharge packages return exact single 18% GST breakdowns', async () => {
  const { status, body } = await apiJson('/api/wallet/packages');
  assert.equal(status, 200);
  assert.equal(body.success, true);
  assert.equal(body.data.length, 5);

  const expected = [
    { base: 100, gst: 18, total: 118 },
    { base: 200, gst: 36, total: 236 },
    { base: 300, gst: 54, total: 354 },
    { base: 500, gst: 90, total: 590 },
    { base: 1000, gst: 180, total: 1180 },
  ];

  expected.forEach((exp, idx) => {
    const pkg = body.data[idx];
    assert.equal(pkg.id, `pack_${exp.base}`);
    assert.equal(pkg.baseAmount, exp.base);
    assert.equal(pkg.gstAmount, exp.gst);
    assert.equal(pkg.totalAmount, exp.total);
    assert.equal(pkg.gstRatePercent, 18);
  });
});

test('M1/M6.2: All 5 recharge packages credit base amount once and reject GST double-taxation', async () => {
  for (const baseAmt of PREDEFINED_RECHARGE_BASE_AMOUNTS) {
    const beforeWallet = await WalletService.getWallet(customerId);
    const { status: createStatus, body: createBody } = await apiJson(
      '/api/payments/create-order',
      {
        method: 'POST',
        body: JSON.stringify({
          packageId: `pack_${baseAmt}`,
          purpose: 'wallet_topup',
          amount: 9999, // Must be ignored when packageId is passed
        }),
      },
      customerToken
    );

    assert.equal(createStatus, 200);
    assert.equal(createBody.data.baseAmount, baseAmt);
    assert.equal(createBody.data.gstAmount, Number((baseAmt * 0.18).toFixed(2)));
    assert.equal(createBody.data.amount, Number((baseAmt * 1.18).toFixed(2)));
    createdPaymentIds.push(createBody.data.paymentId);

    const rzPayId = `pay_test_${baseAmt}_${Date.now()}`;
    const sig = makeSignature(createBody.data.orderId, rzPayId);

    // First verify
    const verify1 = await apiJson(
      '/api/payments/verify',
      {
        method: 'POST',
        body: JSON.stringify({
          orderId: createBody.data.orderId,
          paymentId: rzPayId,
          signature: sig,
        }),
      },
      customerToken
    );
    assert.equal(verify1.status, 200);
    assert.equal(verify1.body.data.alreadyPaid, false);

    // Duplicate callback/verify must NOT credit wallet a second time
    const verify2 = await apiJson(
      '/api/payments/verify',
      {
        method: 'POST',
        body: JSON.stringify({
          orderId: createBody.data.orderId,
          paymentId: rzPayId,
          signature: sig,
        }),
      },
      customerToken
    );
    assert.equal(verify2.status, 200);
    assert.equal(verify2.body.data.alreadyPaid, true);

    const afterWallet = await WalletService.getWallet(customerId);
    assert.equal(
      Number((afterWallet.balance - beforeWallet.balance).toFixed(2)),
      baseAmt,
      `Expected wallet to increase strictly by ₹${baseAmt}, not GST-inflated or double-credited`
    );

    // Verify receipt endpoint returns full GST breakdown
    const receiptRes = await apiJson(`/api/payments/receipt/${createBody.data.paymentId}`, {}, customerToken);
    assert.equal(receiptRes.status, 200);
    assert.equal(receiptRes.body.data.baseAmount, baseAmt);
    assert.equal(receiptRes.body.data.gstAmount, Number((baseAmt * 0.18).toFixed(2)));
    assert.equal(receiptRes.body.data.totalAmount, Number((baseAmt * 1.18).toFixed(2)));
  }

  // Test taxInclusive extraction (₹118 tax-inclusive => ₹100 base + ₹18 GST, zero double-tax)
  const inclusive = resolveWalletRechargePricing({ amountInr: 118, taxInclusive: true });
  assert.equal(inclusive.baseAmount, 100);
  assert.equal(inclusive.gstAmount, 18);
  assert.equal(inclusive.totalAmount, 118);
  assert.equal(inclusive.taxInclusiveExtracted, true);
});

// -----------------------------------------------------------------------------
// MODULE 2: Muhurat Fixed Service Pricing & Backend Order Enforcement
// -----------------------------------------------------------------------------
test('M2.1: Muhurat catalog returns all 9 active English/Telugu services (with Marriage Muhurat removed)', async () => {
  const { status, body } = await apiJson('/api/muhurat/services');
  assert.equal(status, 200);
  assert.equal(body.data.length, 9);
  assert.ok(!body.data.some((s: any) => s.slug === 'marriage'), 'Marriage Muhurat must not be listed');

  const expectedPrices: Record<string, { price: number; te: string }> = {
    house_warming: { price: 1116, te: 'గృహప్రవేశం' },
    travel: { price: 516, te: 'ప్రయాణ ముహూర్తం' },
    vehicle: { price: 516, te: 'వాహన ముహూర్తం' },
    religious: { price: 516, te: 'పూజలు, వ్రతాలు' },
    naming: { price: 1116, te: 'నామకరణం' },
    childbirth: { price: 1116, te: 'సంతాన సంబంధిత శుభకార్య ముహూర్తం' },
    education: { price: 516, te: 'విద్యారంభం' },
    job_business: { price: 1116, te: 'ఉద్యోగం / వ్యాపారం' },
    other_special: { price: 1116, te: 'ఇతర ప్రత్యేక ముహూర్తాలు' },
  };

  for (const [slug, exp] of Object.entries(expectedPrices)) {
    const svc = body.data.find((s: any) => s.slug === slug);
    assert.ok(svc, `Missing service ${slug}`);
    assert.equal(svc.fixed_price, exp.price);
    assert.equal(svc.telugu_name, exp.te);
  }
});

test('M2.2: Booking all 9 active Muhurat services ignores client price tampering and confirms order upon payment', async () => {
  const servicesRes = await apiJson('/api/muhurat/services');
  const services = servicesRes.body.data;

  for (let i = 0; i < services.length; i++) {
    const svc = services[i];
    const { status, body } = await apiJson(
      '/api/muhurat/orders',
      {
        method: 'POST',
        body: JSON.stringify({
          serviceId: svc.id,
          eventType: svc.slug,
          startDate: '2026-12-28',
          place: 'Vijayawada, Andhra Pradesh',
          customerName: 'E2E Seeker',
          customerPhone: '+919876543210',
          amount: 1, // Attacker tamper attempt must be ignored
          price: 1,
          fixedPrice: 1,
        }),
      },
      customerToken
    );
    assert.equal(status, 201);
    assert.equal(Number(body.data.amount), Number(svc.fixed_price));
    assert.equal(Number(body.data.paymentOrder.amount), Number(svc.fixed_price));
    createdMuhuratOrderIds.push(body.data.id);
    createdPaymentIds.push(body.data.paymentOrder.paymentId);

    // Complete Razorpay verification for first service to verify confirmed booking + dashboards
    if (i === 0) {
      const rzPayId = `pay_test_muh_${Date.now()}`;
      const sig = makeSignature(body.data.paymentOrder.orderId, rzPayId);
      const verify = await apiJson(
        '/api/payments/verify',
        {
          method: 'POST',
          body: JSON.stringify({
            orderId: body.data.paymentOrder.orderId,
            paymentId: rzPayId,
            signature: sig,
          }),
        },
        customerToken
      );
      assert.equal(verify.status, 200);
      assert.equal(Number(verify.body.data.amount), Number(svc.fixed_price));

      const custOrders = await apiJson('/api/muhurat/orders', {}, customerToken);
      assert.equal(custOrders.status, 200);
      const confirmed = custOrders.body.data.find((o: any) => o.id === body.data.id);
      assert.equal(confirmed.payment_status, 'paid');
      assert.equal(confirmed.status, 'CONFIRMED');
    }
  }
});

// -----------------------------------------------------------------------------
// MODULE 3: Kundali Birth Time Validation, Timezones & Vendor Updates
// -----------------------------------------------------------------------------
test('M3.1: Kundali endpoint rejects missing/unknown birth_time and NEVER substitutes 12:00', async () => {
  const missingTime = await apiJson(
    '/api/astrology/kundli/generate',
    {
      method: 'POST',
      body: JSON.stringify({
        name: 'No Time',
        birth_date: '1994-06-15',
        birth_place: 'Hyderabad',
        latitude: 17.385,
        longitude: 78.4867,
      }),
    },
    customerToken
  );
  assert.equal(missingTime.status, 400);

  const unknownTime = await apiJson(
    '/api/astrology/kundli/generate',
    {
      method: 'POST',
      body: JSON.stringify({
        name: 'Unknown Time',
        birth_date: '1994-06-15',
        birth_time_unknown: true,
        birth_place: 'Hyderabad',
        latitude: 17.385,
        longitude: 78.4867,
      }),
    },
    customerToken
  );
  assert.equal(unknownTime.status, 400);
});

test('M3.2: Kundali validates all 5 required times (06:30 AM, 09:45 AM, 12:15 PM, 06:45 PM, 11:30 PM) with exact Lagna shifts', async () => {
  const cases = [
    { input: '06:30 AM', expected24: '06:30' },
    { input: '09:45 AM', expected24: '09:45' },
    { input: '12:15 PM', expected24: '12:15' },
    { input: '06:45 PM', expected24: '18:45' },
    { input: '11:30 PM', expected24: '23:30' },
  ];

  const ascendantSigns = new Set<string>();
  for (const c of cases) {
    const { status, body } = await apiJson(
      '/api/astrology/kundli/generate',
      {
        method: 'POST',
        body: JSON.stringify({
          name: `Test ${c.input}`,
          birth_date: '1994-06-15',
          birth_time: c.input,
          birth_place: 'Hyderabad, India',
          latitude: 17.385,
          longitude: 78.4867,
          timezone: 'Asia/Kolkata',
        }),
      },
      customerToken
    );
    assert.equal(status, 200);
    assert.equal(body.data.birthInputMeta.birthTime24, c.expected24);
    assert.equal(body.data.birthInputMeta.birthTime12, c.input);
    ascendantSigns.add(body.data.lagna.rashiEnglish);
  }
  assert.ok(ascendantSigns.size >= 4, 'Different birth times across the day must produce distinct Lagna signs');

  // Verify formatPgDateIso never shifts date backwards in UTC+5:30 local Date parsing
  const localMidnight = new Date(1994, 5, 15, 0, 0, 0);
  assert.equal(formatPgDateIso(localMidnight), '1994-06-15');
  assert.equal(normalizeBirthTime24h('06:45 PM', true), '18:45:00');
  assert.equal(formatBirthTime12hStrict('18:45:00'), '06:45 PM');
});

test('M3.3: Consultation Kundali preserves exact time without 12:00 fallback and lets vendor save updated time', async () => {
  const consult = await queryPostgresSingle(
    `INSERT INTO consultations (user_id, astrologer_id, type, state, rate_per_minute)
     VALUES ($1, $2, 'chat', 'ACTIVE', 20.00) RETURNING id`,
    [customerId, astrologerProfileId]
  );
  createdConsultationIds.push(consult.id);

  // Set user profile time_of_birth to NULL to verify missing time stays missing (NOT '12:00')
  await queryPostgres(`UPDATE profiles SET time_of_birth = NULL, birth_time_unknown = true WHERE id = $1`, [customerId]);

  const missingResp = await apiJson(`/api/consultations/${consult.id}/kundli`, {}, astrologerToken);
  assert.equal(missingResp.status, 200);
  assert.equal(missingResp.body.data.birthTimeMissing, true);
  assert.equal(missingResp.body.data.birthTime24, null);
  assert.equal(missingResp.body.data.hasBirthTime, false);

  // Now vendor updates customer birth time to 06:45 PM
  const saveResp = await apiJson(
    `/api/consultations/${consult.id}/kundli/birth-details`,
    {
      method: 'POST',
      body: JSON.stringify({
        birthDate: '1994-06-15',
        birthTime: '06:45 PM',
        birthPlace: 'Vijayawada, India',
        latitude: 16.5062,
        longitude: 80.6480,
        timezone: 'Asia/Kolkata',
      }),
    },
    astrologerToken
  );
  assert.equal(saveResp.status, 200);
  assert.equal(saveResp.body.data.birthTime24, '18:45');
  assert.equal(saveResp.body.data.birthTime, '06:45 PM');
  assert.ok(saveResp.body.data.lagna && saveResp.body.data.lagna !== 'Pending Time');
});

// -----------------------------------------------------------------------------
// MODULE 4 & 5: Bank Account Security, Verification & Authoritative Ledger
// -----------------------------------------------------------------------------
test('M4/M5.1: Bank account encrypts at rest, masks in all responses, blocks unverified withdrawals, and reconciles ledger on fail/complete', async () => {
  const rawAcct = '50100998877661';
  const enc = encryptBankAccountNumber(rawAcct);
  assert.ok(enc.startsWith('v1:'));
  assert.equal(decryptBankAccountNumber(enc), rawAcct);

  const addRes = await apiJson(
    '/api/payouts/accounts',
    {
      method: 'POST',
      body: JSON.stringify({
        accountType: 'bank_account',
        accountHolderName: 'Acharya E2E',
        accountNumber: rawAcct,
        ifscCode: 'HDFC0001234',
        bankName: 'HDFC Bank',
      }),
    },
    astrologerToken
  );
  assert.equal(addRes.status, 201);
  const acct = addRes.body.data;
  assert.ok(acct.id);
  // Raw number must NEVER appear in API JSON
  assert.equal(JSON.stringify(acct).includes(rawAcct), false);
  assert.equal(acct.account_number_last4, '7661');
  assert.ok(['verification_pending', 'verified'].includes(acct.verification_status));

  // Force verification_pending state to verify withdrawal guard blocks unverified accounts
  await queryPostgres(
    `UPDATE payout_accounts SET verification_status = 'verification_pending', is_verified = false WHERE id = $1`,
    [acct.id]
  );

  const blockedWithdraw = await apiJson(
    '/api/payouts/request',
    {
      method: 'POST',
      body: JSON.stringify({ amount: 500, payoutAccountId: acct.id }),
    },
    astrologerToken
  );
  assert.equal(blockedWithdraw.status, 400);

  // Admin verifies bank account
  const verifyAcct = await apiJson(
    `/api/admin/bank-accounts/${acct.id}/verify`,
    {
      method: 'PUT',
      body: JSON.stringify({ status: 'verified' }),
    },
    adminToken
  );
  assert.equal(verifyAcct.status, 200);
  assert.equal(verifyAcct.body.data.verification_status, 'verified');
  assert.equal(verifyAcct.body.data.is_verified, true);
  assert.equal(JSON.stringify(verifyAcct.body.data).includes(rawAcct), false);

  // Astrologer submits withdrawal #1 for ₹600
  const withdrawRes = await apiJson(
    '/api/payouts/request',
    {
      method: 'POST',
      body: JSON.stringify({ amount: 600, payoutAccountId: acct.id }),
    },
    astrologerToken
  );
  assert.equal(withdrawRes.status, 201);
  const payoutId1 = withdrawRes.body.data.id;

  // Duplicate withdrawal request within cooldown/pending window must be blocked
  const dupWithdraw = await apiJson(
    '/api/payouts/request',
    {
      method: 'POST',
      body: JSON.stringify({ amount: 600, payoutAccountId: acct.id }),
    },
    astrologerToken
  );
  assert.equal(dupWithdraw.status, 409);

  // Balance consistency check between Astrologer Earnings API & Admin Earnings API
  const astroEarn1 = await apiJson('/api/astrologers/me/earnings', {}, astrologerToken);
  const adminEarn1 = await apiJson(`/api/admin/astrologers/${astrologerProfileId}/earnings`, {}, adminToken);
  assert.equal(astroEarn1.status, 200);
  assert.equal(adminEarn1.status, 200);
  assert.equal(Number(astroEarn1.body.data.earnings.available_balance), 1400);
  assert.equal(Number(astroEarn1.body.data.earnings.pending_payout_amount), 600);
  assert.equal(Number(adminEarn1.body.data.available_balance), 1400);
  assert.equal(Number(adminEarn1.body.data.pending_payout_amount), 600);

  // Admin FAILS payout #1 -> ₹600 must reverse back to available_balance (2000)
  const failRes = await apiJson(
    `/api/admin/payouts/${payoutId1}/process`,
    {
      method: 'POST',
      body: JSON.stringify({ action: 'FAIL', notes: 'NEFT timeout test' }),
    },
    adminToken
  );
  assert.equal(failRes.status, 200);

  const astroAfterFail = await apiJson('/api/astrologers/me/earnings', {}, astrologerToken);
  assert.equal(Number(astroAfterFail.body.data.earnings.available_balance), 2000);
  assert.equal(Number(astroAfterFail.body.data.earnings.pending_payout_amount), 0);
  assert.equal(Number(astroAfterFail.body.data.earnings.failed_withdrawals), 600);

  // Submit second payout of ₹500 and COMPLETE it
  const withdraw2 = await apiJson(
    '/api/payouts/request',
    {
      method: 'POST',
      body: JSON.stringify({ amount: 500, payoutAccountId: acct.id }),
    },
    astrologerToken
  );
  assert.equal(withdraw2.status, 201);
  const payoutId2 = withdraw2.body.data.id;

  const completeRes = await apiJson(
    `/api/admin/payouts/${payoutId2}/process`,
    {
      method: 'POST',
      body: JSON.stringify({ action: 'COMPLETE', bankReference: 'UTR123456789' }),
    },
    adminToken
  );
  assert.equal(completeRes.status, 200);

  // Second COMPLETE attempt on terminal payout must fail cleanly (prevent double completion)
  const doubleComplete = await apiJson(
    `/api/admin/payouts/${payoutId2}/process`,
    {
      method: 'POST',
      body: JSON.stringify({ action: 'COMPLETE', bankReference: 'UTR123456789' }),
    },
    adminToken
  );
  assert.equal(doubleComplete.status, 400);

  const astroAfterComplete = await apiJson('/api/astrologers/me/earnings', {}, astrologerToken);
  assert.equal(Number(astroAfterComplete.body.data.earnings.available_balance), 1500);
  assert.equal(Number(astroAfterComplete.body.data.earnings.withdrawn_amount), 500);
  assert.equal(Number(astroAfterComplete.body.data.earnings.pending_payout_amount), 0);
  assert.ok(astroAfterComplete.body.data.ledger.length >= 3);
});

// -----------------------------------------------------------------------------
// MODULE 7: Admin Monitoring & Role-Based Access Control
// -----------------------------------------------------------------------------
test('M7.1: Admin financial endpoints enforce RBAC and mask sensitive account numbers', async () => {
  // Customer cannot access admin routes
  const custAdmin = await apiJson('/api/admin/recharges', {}, customerToken);
  assert.equal(custAdmin.status, 403);

  // Support role can view Muhurat bookings & consultations, but NOT financial endpoints
  const supportBookings = await apiJson('/api/admin/muhurat/bookings', {}, supportToken);
  assert.equal(supportBookings.status, 200);

  const supportRecharges = await apiJson('/api/admin/recharges', {}, supportToken);
  assert.equal(supportRecharges.status, 403);

  const supportBank = await apiJson('/api/admin/bank-accounts', {}, supportToken);
  assert.equal(supportBank.status, 403);

  // Admin can inspect recharges (with GST summary), bank accounts (masked), and payouts
  const adminRecharges = await apiJson('/api/admin/recharges', {}, adminToken);
  assert.equal(adminRecharges.status, 200);
  assert.ok(adminRecharges.body.summary.totalGstAmount >= 0);

  const adminBanks = await apiJson('/api/admin/bank-accounts', {}, adminToken);
  assert.equal(adminBanks.status, 200);
  assert.equal(JSON.stringify(adminBanks.body.data).includes('50100998877661'), false);

  const adminPayouts = await apiJson('/api/admin/payouts', {}, adminToken);
  assert.equal(adminPayouts.status, 200);
  assert.ok(Array.isArray(adminPayouts.body.data));
});
