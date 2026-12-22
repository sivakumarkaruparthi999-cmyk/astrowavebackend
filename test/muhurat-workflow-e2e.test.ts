import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'crypto';
import { Server as SocketIOServer } from 'socket.io';
import app from '../src/app.js';
import { queryPostgres, queryPostgresSingle, pgPool } from '../src/config/db.js';
import { closeRedis } from '../src/config/redis.js';
import { signAccessToken } from '../src/auth/jwt.js';
import { initSocketServer } from '../src/websocket/socket.server.js';
import { WalletService } from '../src/services/wallet.service.js';
import { BillingService } from '../src/services/billing.service.js';
import { MuhuratWorkflowService } from '../src/services/muhurat-workflow.service.js';

let server: http.Server;
let ioServer: SocketIOServer;
let baseUrl = '';

let customerId = '';
let astroId = '';
let adminId = '';

let customerToken = '';
let astroToken = '';
let adminToken = '';

const createdMuhuratOrderIds: string[] = [];
const createdConsultationIds: string[] = [];
const createdPaymentDbIds: string[] = [];

const RAZORPAY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'test_secret_for_razorpay';

function makeSignature(orderId: string, paymentId: string): string {
  return crypto.createHmac('sha256', RAZORPAY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
}

async function apiJson(path: string, options: RequestInit = {}, token?: string): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, { ...options, headers });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

before(async () => {
  server = http.createServer(app);
  ioServer = new SocketIOServer(server, { cors: { origin: '*' } });
  initSocketServer(ioServer);

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  const cust = await queryPostgresSingle(
    `INSERT INTO users (email, phone, password_hash, role, status)
     VALUES ($1, $2, 'hash', 'customer', 'active') RETURNING id`,
    [`muh_wf_cust_${suffix}@test.com`, `+9195${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  customerId = cust.id;
  await queryPostgres(
    `INSERT INTO profiles (id, full_name, date_of_birth, time_of_birth, place_of_birth)
     VALUES ($1, 'Muhurat Workflow Seeker', '1992-08-15', '06:30:00', 'Tirupati, AP')`,
    [customerId]
  );
  // Ensure customer wallet balance starts at ₹0.00 to prove complimentary 5-min call needs NO wallet balance
  await WalletService.getWallet(customerId);
  await queryPostgres('UPDATE wallets SET balance = 0.00 WHERE user_id = $1', [customerId]);

  const astro = await queryPostgresSingle(
    `INSERT INTO users (email, phone, password_hash, role, status, is_verified)
     VALUES ($1, $2, 'hash', 'astrologer', 'active', true) RETURNING id`,
    [`muh_wf_astro_${suffix}@test.com`, `+9194${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  astroId = astro.id;
  await queryPostgres(`INSERT INTO profiles (id, full_name) VALUES ($1, 'Pandit Muhurat Expert')`, [astroId]);
  await queryPostgres(
    `INSERT INTO astrologer_profiles (
       id, display_name, is_verified, verification_status, is_online, availability_state,
       is_busy, is_call_enabled, is_chat_enabled, is_muhurat_eligible,
       per_minute_rate, call_per_minute_rate, hourly_rate, last_heartbeat_at
     ) VALUES ($1, 'Pandit Muhurat Expert', true, 'approved', true, 'ONLINE', false, true, true, true, 20, 25, 1500, NOW())`,
    [astroId]
  );
  await WalletService.getWallet(astroId);

  const adm = await queryPostgresSingle(
    `INSERT INTO users (email, phone, password_hash, role, status)
     VALUES ($1, $2, 'hash', 'admin', 'active') RETURNING id`,
    [`muh_wf_adm_${suffix}@test.com`, `+9196${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  adminId = adm.id;
  await queryPostgres(`INSERT INTO profiles (id, full_name) VALUES ($1, 'Muhurat Admin')`, [adminId]);

  customerToken = signAccessToken({ userId: customerId, email: `muh_wf_cust_${suffix}@test.com`, role: 'customer' });
  astroToken = signAccessToken({ userId: astroId, email: `muh_wf_astro_${suffix}@test.com`, role: 'astrologer' });
  adminToken = signAccessToken({ userId: adminId, email: `muh_wf_adm_${suffix}@test.com`, role: 'admin' });
});

after(async () => {
  try {
    for (const mId of createdMuhuratOrderIds) {
      await queryPostgres('DELETE FROM provider_wallet_transactions WHERE reference_type = $1 AND reference_id = $2', ['muhurat', mId]).catch(() => {});
      await queryPostgres('DELETE FROM commissions WHERE reference_type = $1 AND reference_id = $2', ['muhurat', mId]).catch(() => {});
      await queryPostgres('DELETE FROM muhurat_booking_history WHERE order_id = $1', [mId]).catch(() => {});
    }
    for (const cId of createdConsultationIds) {
      await queryPostgres('DELETE FROM chat_messages WHERE consultation_id = $1', [cId]).catch(() => {});
      await queryPostgres('DELETE FROM consultation_billing WHERE consultation_id = $1', [cId]).catch(() => {});
      await queryPostgres('DELETE FROM commissions WHERE reference_type = $1 AND reference_id = $2', ['consultation', cId]).catch(() => {});
      await queryPostgres('DELETE FROM wallet_transactions WHERE reference_id = $1', [cId]).catch(() => {});
    }
    for (const pId of createdPaymentDbIds) {
      await queryPostgres('DELETE FROM payment_attempts WHERE payment_id = $1', [pId]).catch(() => {});
      await queryPostgres('DELETE FROM invoices WHERE reference_id = $1', [pId]).catch(() => {});
      await queryPostgres('DELETE FROM payments WHERE id = $1', [pId]).catch(() => {});
    }
    for (const mId of createdMuhuratOrderIds) {
      await queryPostgres('DELETE FROM muhurat_orders WHERE id = $1', [mId]).catch(() => {});
    }
    for (const cId of createdConsultationIds) {
      await queryPostgres('DELETE FROM consultations WHERE id = $1', [cId]).catch(() => {});
    }
    for (const uId of [customerId, astroId, adminId].filter(Boolean)) {
      await queryPostgres('DELETE FROM notifications WHERE user_id = $1', [uId]).catch(() => {});
      await queryPostgres('DELETE FROM provider_wallet_transactions WHERE provider_id = $1', [uId]).catch(() => {});
      await queryPostgres('DELETE FROM provider_earnings WHERE provider_id = $1', [uId]).catch(() => {});
      await queryPostgres('DELETE FROM astrologer_profiles WHERE id = $1', [uId]).catch(() => {});
      await queryPostgres('DELETE FROM wallet_transactions WHERE wallet_id = $1', [uId]).catch(() => {});
      await queryPostgres('DELETE FROM wallets WHERE user_id = $1', [uId]).catch(() => {});
      await queryPostgres('DELETE FROM profiles WHERE id = $1', [uId]).catch(() => {});
      await queryPostgres('DELETE FROM users WHERE id = $1', [uId]).catch(() => {});
    }
  } finally {
    BillingService.stopBillingScheduler();
    await new Promise<void>((resolve) => ioServer.close(() => server.close(() => resolve())));
    await closeRedis();
    await pgPool.end();
  }
});

test('1. Marriage Muhurat is removed from active services & rejected on new booking while historical bookings remain', async () => {
  // Verify public catalog does NOT contain marriage
  const svcRes = await apiJson('/api/muhurat/services');
  assert.equal(svcRes.status, 200);
  assert.ok(Array.isArray(svcRes.body.data));
  assert.ok(
    !svcRes.body.data.some((s: any) => String(s.slug).toLowerCase() === 'marriage'),
    'marriage must be hidden from customer service listing'
  );

  // Verify attempting new Marriage Muhurat booking via backend API fails with 400
  const rejectedRes = await apiJson(
    '/api/muhurat/orders',
    {
      method: 'POST',
      body: JSON.stringify({
        eventType: 'marriage',
        startDate: '2026-12-28',
        place: 'Vijayawada, AP',
        astrologerId: astroId,
      }),
    },
    customerToken
  );
  assert.equal(rejectedRes.status, 400);
  assert.equal(rejectedRes.body.code, 'SERVICE_DISCONTINUED');

  // Verify historical marriage Muhurat order (inserted directly as pre-existing historical record) remains queryable
  const histOrder = await queryPostgresSingle(
    `INSERT INTO muhurat_orders (
       user_id, astrologer_id, event_type, event_name, telugu_name,
       start_date, end_date, place, amount, status, payment_status
     ) VALUES ($1, $2, 'marriage', 'Marriage Muhurat', 'వివాహ ముహూర్తం', '2026-11-01', '2026-11-01', 'Hyderabad', 2116.00, 'COMPLETED', 'paid')
     RETURNING id`,
    [customerId, astroId]
  );
  createdMuhuratOrderIds.push(histOrder.id);

  const custHistory = await apiJson('/api/muhurat/my-orders', {}, customerToken);
  assert.equal(custHistory.status, 200);
  assert.ok(
    custHistory.body.data.some((o: any) => o.id === histOrder.id && o.event_type === 'marriage'),
    'Historical Marriage Muhurat bookings must remain visible'
  );
});

test('2. Full E2E Muhurat workflow: astrologer selection -> pay ₹1,116 -> included 5-min call (₹0 wallet/no per-min earnings/reconnect) -> submit details -> chat box & booking history -> exact 50/50 split -> admin dashboard', async () => {
  // Verify astrologer selection endpoint shows verified astrologer details
  const astroListRes = await apiJson('/api/muhurat/astrologers');
  assert.equal(astroListRes.status, 200);
  const picked = astroListRes.body.data.find((a: any) => a.id === astroId);
  assert.ok(picked, 'Verified astrologer must appear in /api/muhurat/astrologers');
  assert.equal(picked.display_name, 'Pandit Muhurat Expert');

  // Step 1-2: Book House Warming Muhurat (₹1,116) selecting astroId; confirm client price tampering is ignored
  const bookingRes = await apiJson(
    '/api/muhurat/orders',
    {
      method: 'POST',
      body: JSON.stringify({
        eventType: 'house_warming',
        amount: 1, // ignored
        startDate: '2026-12-30',
        requestedTime: '08:15',
        place: 'Tirupati, AP',
        astrologerId: astroId,
        birthDate: '1992-08-15',
        birthTime: '06:30',
        notes: 'Griha Pravesh for new east-facing house',
      }),
    },
    customerToken
  );
  assert.equal(bookingRes.status, 201);
  const mOrder = bookingRes.body.data;
  const pOrderId = bookingRes.body.paymentOrder.orderId;
  createdMuhuratOrderIds.push(mOrder.id);

  const pRow = await queryPostgresSingle('SELECT id FROM payments WHERE order_id = $1', [pOrderId]);
  if (pRow) createdPaymentDbIds.push(pRow.id);
  assert.equal(Number(mOrder.amount), 1116);
  assert.equal(Number(mOrder.vendor_commission), 558);
  assert.equal(Number(mOrder.platform_commission), 558);

  // Step 3: Complete payment via verify endpoint -> auto-assigns astrologer & generates ONE linked included consultation
  const payId = `pay_muh_wf_${Date.now()}`;
  const verifyRes = await apiJson(
    '/api/payments/verify',
    {
      method: 'POST',
      body: JSON.stringify({
        orderId: pOrderId,
        paymentId: payId,
        signature: makeSignature(pOrderId, payId),
      }),
    },
    customerToken
  );
  assert.equal(verifyRes.status, 200);

  // Step 4: Verify booking appears in vendor dashboard /api/muhurat/astrologer-orders
  const vendorList = await apiJson('/api/muhurat/astrologer-orders', {}, astroToken);
  assert.equal(vendorList.status, 200);
  const vendorBooking = vendorList.body.data.find((o: any) => o.id === mOrder.id);
  assert.ok(vendorBooking, 'Paid & assigned booking must appear in vendor dashboard');
  assert.equal(vendorBooking.status, 'ASSIGNED');
  assert.equal(Number(vendorBooking.vendor_commission), 558);
  assert.ok(vendorBooking.consultation_id, 'Complimentary 5-minute consultation must be linked automatically');
  const includedConsultationId = vendorBooking.consultation_id;
  createdConsultationIds.push(includedConsultationId);

  // Verify linked consultation properties
  const consRow = await queryPostgresSingle('SELECT * FROM consultations WHERE id = $1', [includedConsultationId]);
  assert.equal(consRow.billing_mode, 'MUHURAT_INCLUDED_CONSULTATION');
  assert.equal(Number(consRow.included_duration_seconds), 300);
  assert.equal(Number(consRow.rate_per_minute), 0);

  // Step 5: Customer with ₹0 wallet balance initiates the complimentary 5-minute call
  const startCallRes = await apiJson(
    `/api/muhurat/orders/${mOrder.id}/consultation/start`,
    { method: 'POST' },
    customerToken
  );
  assert.equal(startCallRes.status, 200);
  assert.equal(startCallRes.body.data.consultation.id, includedConsultationId);
  assert.equal(startCallRes.body.data.remainingIncludedSeconds, 300);

  // Astrologer accepts & call connects 95 seconds ago, then disconnects early (technical interruption)
  const acceptRes = await apiJson(`/api/consultations/${includedConsultationId}/accept`, { method: 'POST' }, astroToken);
  assert.equal(acceptRes.status, 200);
  await queryPostgres(
    `UPDATE consultations
     SET state = 'ACTIVE',
         astrologer_joined_at = NOW() - INTERVAL '95 seconds',
         start_time = NOW() - INTERVAL '95 seconds'
     WHERE id = $1`,
    [includedConsultationId]
  );

  // Billing tick runs on active complimentary call -> must NOT deduct customer wallet or credit per-minute earnings
  await BillingService.processBillingCycle();
  const billingStatusDuring = await apiJson(`/api/consultations/${includedConsultationId}/billing-status`, {}, customerToken);
  assert.equal(billingStatusDuring.status, 200);
  assert.equal(billingStatusDuring.body.data.billingMode, 'MUHURAT_INCLUDED_CONSULTATION');
  assert.equal(billingStatusDuring.body.data.totalCharged, 0);
  assert.ok(billingStatusDuring.body.data.remainingSeconds <= 206 && billingStatusDuring.body.data.remainingSeconds >= 195);

  const partialEndRes = await apiJson(
    `/api/consultations/${includedConsultationId}/end`,
    { method: 'POST', body: JSON.stringify({ durationSeconds: 95 }) },
    customerToken
  );
  assert.equal(partialEndRes.status, 200);
  assert.equal(partialEndRes.body.billing.grossAmount, 0);
  assert.equal(partialEndRes.body.billing.astrologerEarnings, 0);

  // Reconnect after interruption -> reopens SAME consultation row with ~205s remaining (no second 5-min gift!)
  const reconnectRes = await apiJson(
    `/api/muhurat/orders/${mOrder.id}/consultation/start`,
    { method: 'POST' },
    customerToken
  );
  assert.equal(reconnectRes.status, 200);
  assert.equal(reconnectRes.body.data.consultation.id, includedConsultationId);
  assert.ok(
    reconnectRes.body.data.remainingIncludedSeconds < 210 && reconnectRes.body.data.remainingIncludedSeconds >= 200,
    `Expected ~205s remaining after 95s used, got ${reconnectRes.body.data.remainingIncludedSeconds}`
  );

  // Simulate remaining 205+ seconds elapsing -> server billing cycle auto-ends when 300s is reached
  await queryPostgres(
    `UPDATE consultations
     SET state = 'ACTIVE',
         astrologer_joined_at = NOW() - INTERVAL '210 seconds',
         start_time = NOW() - INTERVAL '210 seconds'
     WHERE id = $1`,
    [includedConsultationId]
  );
  await BillingService.processBillingCycle();

  const finishedCons = await queryPostgresSingle('SELECT * FROM consultations WHERE id = $1', [includedConsultationId]);
  assert.equal(finishedCons.state, 'ENDED');
  assert.equal(Number(finishedCons.consumed_duration_seconds), 300);
  assert.equal(Number(finishedCons.total_amount), 0);
  assert.equal(Number(finishedCons.astrologer_earnings), 0);
  assert.equal(Number(finishedCons.platform_fee), 0);

  // Verify customer cannot start a duplicate 5-min free call after 300s exhausted
  const exhaustedRes = await apiJson(
    `/api/muhurat/orders/${mOrder.id}/consultation/start`,
    { method: 'POST' },
    customerToken
  );
  assert.equal(exhaustedRes.status, 400);
  assert.equal(exhaustedRes.body.code, 'INCLUDED_CONSULTATION_EXHAUSTED');

  // Verify ZERO wallet deduction and ZERO wallet transactions occurred for customer
  const custWalletAfter = await WalletService.getWallet(customerId);
  assert.equal(Number(custWalletAfter.balance), 0);
  const custTx = await queryPostgres('SELECT * FROM wallet_transactions WHERE wallet_id = $1', [customerId]);
  assert.equal(custTx.length, 0, 'Complimentary call must NOT create any wallet debit transactions');

  // Verify vendor has ₹0 earnings before Muhurat submission (no per-minute call earnings added)
  const earnBeforeSubmit = await apiJson('/api/astrologers/me/earnings', {}, astroToken);
  assert.equal(earnBeforeSubmit.status, 200);
  assert.equal(Number(earnBeforeSubmit.body.data.summary.total_earned), 0);

  // Step 8-9: Astrologer submits finalized Muhurat details -> saved + sent to customer's chat box
  const submitRes = await apiJson(
    `/api/muhurat/astrologer-orders/${mOrder.id}/submit-details`,
    {
      method: 'POST',
      body: JSON.stringify({
        recommendedDate: '2026-12-30',
        recommendedTime: '07:15 AM - 08:45 AM IST',
        tithi: 'Shukla Paksha Dashami',
        nakshatra: 'Rohini',
        suitableTimings: 'Amrit Kalam 07:15 AM - 08:45 AM, Abhijit 11:50 AM - 12:35 PM',
        additionalInstructions: 'Keep Kalash facing East and perform Ganapati Puja before entry.',
        astrologerRemarks: 'Highly auspicious Pushya/Rohini yoga for family harmony.',
      }),
    },
    astroToken
  );
  assert.equal(submitRes.status, 200);
  const chatId = submitRes.body.data.chatConsultationId;
  createdConsultationIds.push(chatId);

  // Step 9-10: Verify structured Muhurat message is inside customer's chat box AND visible in booking history later
  const chatMsgsRes = await apiJson(`/api/chat/messages/${chatId}`, {}, customerToken);
  assert.equal(chatMsgsRes.status, 200);
  const muhuratMsg = chatMsgsRes.body.data.find((m: any) => m.messageType === 'muhurat_result');
  assert.ok(muhuratMsg, 'Structured finalized Muhurat message must exist in customer chat box');
  assert.equal(muhuratMsg.metadata?.tithi, 'Shukla Paksha Dashami');
  assert.equal(muhuratMsg.metadata?.nakshatra, 'Rohini');
  assert.equal(muhuratMsg.metadata?.recommendedTime, '07:15 AM - 08:45 AM IST');

  const custOrdersAfter = await apiJson('/api/muhurat/my-orders', {}, customerToken);
  assert.equal(custOrdersAfter.status, 200);
  const updatedCustOrder = custOrdersAfter.body.data.find((o: any) => o.id === mOrder.id);
  assert.equal(updatedCustOrder.muhurat_submission_status, 'SUBMITTED');
  assert.equal(updatedCustOrder.tithi, 'Shukla Paksha Dashami');
  assert.equal(updatedCustOrder.muhurat_chat_consultation_id, chatId);

  // Step 11-12: Verify exact 50/50 split (₹558 vendor / ₹558 platform for ₹1,116 booking) and zero duplicate credits
  const earnAfterSubmit = await apiJson('/api/astrologers/me/earnings', {}, astroToken);
  assert.equal(earnAfterSubmit.status, 200);
  assert.equal(Number(earnAfterSubmit.body.data.summary.total_earned), 558);
  assert.equal(Number(earnAfterSubmit.body.data.summary.available_balance), 558);
  assert.equal(Number(earnAfterSubmit.body.data.summary.muhurat_earnings), 558);
  assert.equal(Number(earnAfterSubmit.body.data.summary.consultation_earnings), 0);

  // Re-invoking commission credit & re-submitting details MUST NOT credit vendor twice!
  const dupCreditCheck = await MuhuratWorkflowService.creditMuhuratCommissionAtomic(mOrder.id);
  assert.equal(dupCreditCheck.alreadyCredited, true);
  await apiJson(
    `/api/muhurat/astrologer-orders/${mOrder.id}/submit-details`,
    {
      method: 'POST',
      body: JSON.stringify({
        recommendedDate: '2026-12-30',
        recommendedTime: '07:20 AM - 08:50 AM IST',
        tithi: 'Shukla Paksha Dashami',
        nakshatra: 'Rohini',
        suitableTimings: 'Amrit Kalam 07:20 AM - 08:50 AM',
      }),
    },
    astroToken
  );
  const earnAfterResubmit = await apiJson('/api/astrologers/me/earnings', {}, astroToken);
  assert.equal(earnAfterResubmit.status, 200);
  assert.equal(Number(earnAfterResubmit.body.data.summary.available_balance), 558, 'Duplicate commission credit is forbidden');

  // Verify ₹516 booking yields exact 50/50 (₹258 vendor / ₹258 platform) helper & DB check
  const p516Order = await apiJson(
    '/api/muhurat/orders',
    {
      method: 'POST',
      body: JSON.stringify({
        eventType: 'travel',
        startDate: '2026-12-31',
        place: 'Chennai, TN',
        astrologerId: astroId,
      }),
    },
    customerToken
  );
  assert.equal(p516Order.status, 201);
  createdMuhuratOrderIds.push(p516Order.body.data.id);
  const p516Row = await queryPostgresSingle('SELECT id FROM payments WHERE order_id = $1', [p516Order.body.paymentOrder.orderId]);
  if (p516Row) createdPaymentDbIds.push(p516Row.id);
  assert.equal(Number(p516Order.body.data.amount), 516);
  assert.equal(Number(p516Order.body.data.vendor_commission), 258);
  assert.equal(Number(p516Order.body.data.platform_commission), 258);

  // Verify Admin Dashboard /api/admin/muhurat/bookings & /api/admin/stats expose all required Muhurat & 50/50 data
  const [admBookingsRes, admStatsRes] = await Promise.all([
    apiJson('/api/admin/muhurat/bookings', {}, adminToken),
    apiJson('/api/admin/stats', {}, adminToken),
  ]);
  assert.equal(admBookingsRes.status, 200);
  const admRow = admBookingsRes.body.data.find((b: any) => b.id === mOrder.id);
  assert.ok(admRow);
  assert.equal(admRow.astrologer_id, astroId);
  assert.equal(admRow.payment_status, 'paid');
  assert.equal(admRow.consultation_status, 'COMPLETED');
  assert.equal(Number(admRow.consumed_duration_seconds), 300);
  assert.equal(admRow.muhurat_submission_status, 'SUBMITTED');
  assert.equal(admRow.tithi, 'Shukla Paksha Dashami');
  assert.equal(Number(admRow.vendor_commission), 558);
  assert.equal(Number(admRow.platform_commission), 558);

  assert.equal(admStatsRes.status, 200);
  assert.ok(Number(admStatsRes.body.data.muhuratPlatformRevenue) >= 558);
  assert.ok(Number(admStatsRes.body.data.muhuratVendorCommission) >= 558);

  // Regular per-minute consultation commission structure (75% platform / 25% vendor) remains completely unchanged!
  await WalletService.creditWallet(customerId, 100, 'test_credit', undefined, 'Regular call test credit');
  const regConsRes = await apiJson(
    '/api/consultations',
    { method: 'POST', body: JSON.stringify({ astrologerId: astroId, type: 'call' }) },
    customerToken
  );
  assert.equal(regConsRes.status, 201);
  const regConsId = regConsRes.body.data.id;
  createdConsultationIds.push(regConsId);
  await queryPostgres(
    `UPDATE consultations SET state = 'ACTIVE', astrologer_joined_at = NOW() - INTERVAL '60 seconds' WHERE id = $1`,
    [regConsId]
  );
  const regBilling = await BillingService.endAndBillConsultation({
    consultationId: regConsId,
    callerUserId: customerId,
    durationSeconds: 60,
  });
  assert.equal(regBilling.grossAmount, 25);
  assert.equal(regBilling.platformFee, 18.75);
  assert.equal(regBilling.astrologerEarnings, 6.25);
});
