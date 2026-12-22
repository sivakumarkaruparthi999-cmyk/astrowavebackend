import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'crypto';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import app from '../src/app.js';
import { queryPostgres, queryPostgresSingle, pgPool } from '../src/config/db.js';
import { closeRedis } from '../src/config/redis.js';
import { BillingService } from '../src/services/billing.service.js';
import { signAccessToken } from '../src/auth/jwt.js';
import { initSocketServer } from '../src/websocket/socket.server.js';
import { WalletService } from '../src/services/wallet.service.js';
import { PaymentsService } from '../src/services/payments.service.js';
import { runAstrologerAvailabilitySweep } from '../src/controllers/astrologers.controller.js';

let server: http.Server;
let ioServer: SocketIOServer;
let baseUrl = '';

let customerId = '';
let astro1Id = '';
let astro2Id = '';
let adminId = '';

let customerToken = '';
let astro1Token = '';
let astro2Token = '';
let adminToken = '';

const createdOrderIds: string[] = [];
const createdPaymentDbIds: string[] = [];
const createdMuhuratOrderIds: string[] = [];
const createdConsultationIds: string[] = [];
const createdCallbackIds: string[] = [];

const RAZORPAY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'test_secret_for_razorpay';
const WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'whsec_test_secret_for_razorpay';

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
    [`pcm_cust_${suffix}@test.com`, `+9197${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  customerId = cust.id;
  await queryPostgres(
    `INSERT INTO profiles (id, full_name, date_of_birth, time_of_birth, place_of_birth)
     VALUES ($1, 'PCM Test Customer', '1995-04-12', '08:15:00', 'Hyderabad, India')`,
    [customerId]
  );
  await WalletService.getWallet(customerId);

  const a1 = await queryPostgresSingle(
    `INSERT INTO users (email, phone, password_hash, role, status, is_verified)
     VALUES ($1, $2, 'hash', 'astrologer', 'active', true) RETURNING id`,
    [`pcm_a1_${suffix}@test.com`, `+9196${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  astro1Id = a1.id;
  await queryPostgres(`INSERT INTO profiles (id, full_name) VALUES ($1, 'Pandit One')`, [astro1Id]);
  await queryPostgres(
    `INSERT INTO astrologer_profiles (id, display_name, is_verified, verification_status, is_online, availability_state, is_busy, is_call_enabled, is_chat_enabled, is_muhurat_eligible, per_minute_rate, call_per_minute_rate, hourly_rate, last_heartbeat_at)
     VALUES ($1, 'Pandit One', true, 'approved', true, 'ONLINE', false, true, true, true, 25, 25, 1500, NOW())`,
    [astro1Id]
  );
  await WalletService.getWallet(astro1Id);

  const a2 = await queryPostgresSingle(
    `INSERT INTO users (email, phone, password_hash, role, status, is_verified)
     VALUES ($1, $2, 'hash', 'astrologer', 'active', true) RETURNING id`,
    [`pcm_a2_${suffix}@test.com`, `+9195${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  astro2Id = a2.id;
  await queryPostgres(`INSERT INTO profiles (id, full_name) VALUES ($1, 'Pandit Two')`, [astro2Id]);
  await queryPostgres(
    `INSERT INTO astrologer_profiles (id, display_name, is_verified, verification_status, is_online, availability_state, is_busy, is_call_enabled, is_chat_enabled, is_muhurat_eligible, per_minute_rate, call_per_minute_rate, hourly_rate, last_heartbeat_at)
     VALUES ($1, 'Pandit Two', true, 'approved', false, 'OFFLINE', false, true, true, true, 30, 30, 1800, NOW())`,
    [astro2Id]
  );
  await WalletService.getWallet(astro2Id);

  const adm = await queryPostgresSingle(
    `INSERT INTO users (email, phone, password_hash, role, status)
     VALUES ($1, $2, 'hash', 'admin', 'active') RETURNING id`,
    [`pcm_adm_${suffix}@test.com`, `+9194${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  adminId = adm.id;
  await queryPostgres(`INSERT INTO profiles (id, full_name) VALUES ($1, 'PCM Admin')`, [adminId]);

  customerToken = signAccessToken({ userId: customerId, email: `pcm_cust_${suffix}@test.com`, role: 'customer' });
  astro1Token = signAccessToken({ userId: astro1Id, email: `pcm_a1_${suffix}@test.com`, role: 'astrologer' });
  astro2Token = signAccessToken({ userId: astro2Id, email: `pcm_a2_${suffix}@test.com`, role: 'astrologer' });
  adminToken = signAccessToken({ userId: adminId, email: `pcm_adm_${suffix}@test.com`, role: 'admin' });
});

after(async () => {
  for (const cid of createdConsultationIds) {
    await queryPostgres('DELETE FROM consultation_billing WHERE consultation_id = $1', [cid]).catch(() => {});
    await queryPostgres('DELETE FROM consultations WHERE id = $1', [cid]).catch(() => {});
  }
  await queryPostgres('DELETE FROM consultations WHERE user_id = $1', [customerId]).catch(() => {});
  for (const cbId of createdCallbackIds) {
    await queryPostgres('DELETE FROM callback_requests WHERE id = $1', [cbId]).catch(() => {});
  }
  await queryPostgres('DELETE FROM callback_requests WHERE user_id = $1', [customerId]).catch(() => {});
  for (const mId of createdMuhuratOrderIds) {
    await queryPostgres('DELETE FROM muhurat_booking_history WHERE muhurat_order_id = $1', [mId]).catch(() => {});
    await queryPostgres('DELETE FROM muhurat_orders WHERE id = $1', [mId]).catch(() => {});
  }
  for (const pId of createdPaymentDbIds) {
    await queryPostgres('DELETE FROM refunds WHERE payment_id = $1', [pId]).catch(() => {});
    await queryPostgres('DELETE FROM payment_attempts WHERE payment_id = $1', [pId]).catch(() => {});
    await queryPostgres('DELETE FROM payments WHERE id = $1', [pId]).catch(() => {});
  }
  await queryPostgres('DELETE FROM wallet_transactions WHERE user_id = $1', [customerId]).catch(() => {});
  await queryPostgres('DELETE FROM invoices WHERE user_id = $1', [customerId]).catch(() => {});
  await queryPostgres('DELETE FROM wallets WHERE user_id = ANY($1)', [[customerId, astro1Id, astro2Id]]).catch(() => {});
  await queryPostgres('DELETE FROM notifications WHERE user_id = ANY($1)', [[customerId, astro1Id, astro2Id]]).catch(() => {});
  await queryPostgres('DELETE FROM astrologer_profiles WHERE id = ANY($1)', [[astro1Id, astro2Id]]).catch(() => {});
  await queryPostgres('DELETE FROM profiles WHERE id = ANY($1)', [[customerId, astro1Id, astro2Id, adminId]]).catch(() => {});
  await queryPostgres('DELETE FROM users WHERE id = ANY($1)', [[customerId, astro1Id, astro2Id, adminId]]).catch(() => {});

  BillingService.stopBillingScheduler();
  ioServer.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeRedis().catch(() => {});
  await pgPool.end().catch(() => {});
});

// -----------------------------------------------------------------------------
// MODULE 1: Payment Lifecycle, Recovery Reconciliation, Duplicates, Webhook, Refunds
// -----------------------------------------------------------------------------
test('M1: Payment verification, missing credit recovery, duplicate detection, webhook idempotency & refund', async () => {
  // 1. Standard recharge create -> verify -> single wallet credit
  const create1 = await apiJson(
    '/api/create-order',
    { method: 'POST', body: JSON.stringify({ packageId: 'pack_100', purpose: 'wallet_recharge' }) },
    customerToken
  );
  assert.equal(create1.status, 200);
  const order1 = create1.body.order_id;
  createdOrderIds.push(order1);
  const pRow1 = await queryPostgresSingle('SELECT * FROM payments WHERE order_id = $1', [order1]);
  createdPaymentDbIds.push(pRow1.id);
  assert.equal(pRow1.lifecycle_status, 'CREATED');

  const pay1 = `pay_m1_1_${Date.now()}`;
  const verify1 = await apiJson(
    '/api/verify-payment',
    {
      method: 'POST',
      body: JSON.stringify({
        razorpay_order_id: order1,
        razorpay_payment_id: pay1,
        razorpay_signature: makeSignature(order1, pay1),
      }),
    },
    customerToken
  );
  assert.equal(verify1.status, 200);
  assert.equal(verify1.body.wallet_credited, 100);
  assert.equal(Number(verify1.body.wallet_balance), 100);

  // 2. Duplicate recharge within 10 minutes detects duplicate_of_payment_id & credits once
  const createDup = await apiJson(
    '/api/create-order',
    { method: 'POST', body: JSON.stringify({ packageId: 'pack_100', purpose: 'wallet_recharge' }) },
    customerToken
  );
  assert.equal(createDup.status, 200);
  const orderDup = createDup.body.order_id;
  const pRowDup = await queryPostgresSingle('SELECT * FROM payments WHERE order_id = $1', [orderDup]);
  createdPaymentDbIds.push(pRowDup.id);

  const payDup = `pay_m1_dup_${Date.now()}`;
  const verifyDup = await apiJson(
    '/api/verify-payment',
    {
      method: 'POST',
      body: JSON.stringify({
        razorpay_order_id: orderDup,
        razorpay_payment_id: payDup,
        razorpay_signature: makeSignature(orderDup, payDup),
      }),
    },
    customerToken
  );
  assert.equal(verifyDup.status, 200);
  assert.equal(verifyDup.body.duplicate_of_payment_id, pRow1.id);
  assert.equal(Number(verifyDup.body.wallet_balance), 200);

  // 3. Simulated paid order with missing wallet credit -> customer Recheck / Reconcile recovers balance cleanly ONCE
  const uncredOrder = `order_uncred_${Date.now()}`;
  const uncredPayId = `pay_uncred_${Date.now()}`;
  const uncredInsert = await queryPostgresSingle(
    `INSERT INTO payments (user_id, order_id, payment_id, amount, base_amount, gst_amount, purpose, package_id, currency, status, lifecycle_status, wallet_credited, gateway)
     VALUES ($1, $2, $3, 236.00, 200.00, 36.00, 'wallet_recharge', 'pack_200', 'INR', 'paid', 'RECONCILIATION_REQUIRED', false, 'razorpay')
     RETURNING id`,
    [customerId, uncredOrder, uncredPayId]
  );
  createdPaymentDbIds.push(uncredInsert.id);

  const admUncred = await apiJson('/api/admin/recharges?filter=uncredited_success', {}, adminToken);
  assert.equal(admUncred.status, 200);
  assert.ok(admUncred.body.data.some((r: any) => r.order_id === uncredOrder));

  const rec1 = await apiJson(
    '/api/reconcile-payment',
    { method: 'POST', body: JSON.stringify({ razorpay_order_id: uncredOrder }) },
    customerToken
  );
  assert.equal(rec1.status, 200);
  assert.equal(rec1.body.settled, true);
  assert.equal(rec1.body.wallet_credited, true);
  assert.equal(Number(rec1.body.wallet_balance), 400);

  // Second reconcile call MUST NOT double-credit
  const rec2 = await apiJson(
    `/api/payments/reconcile/${uncredOrder}`,
    { method: 'POST', body: JSON.stringify({}) },
    customerToken
  );
  assert.equal(rec2.status, 200);
  assert.equal(Number(rec2.body.data.walletBalance), 400);

  // 4. Webhook idempotency on pending order (double webhook delivery)
  const whCreate = await apiJson(
    '/api/create-order',
    { method: 'POST', body: JSON.stringify({ packageId: 'pack_300', purpose: 'wallet_recharge' }) },
    customerToken
  );
  const whOrder = whCreate.body.order_id;
  const whRow = await queryPostgresSingle('SELECT * FROM payments WHERE order_id = $1', [whOrder]);
  createdPaymentDbIds.push(whRow.id);
  const whPayload = JSON.stringify({
    event: 'payment.captured',
    event_id: `evt_${Date.now()}`,
    payload: { payment: { entity: { id: `pay_wh_${Date.now()}`, order_id: whOrder, amount: 35400 } } },
  });
  const whSig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(whPayload).digest('hex');

  const w1 = await apiJson('/api/payments/webhook', { method: 'POST', headers: { 'x-razorpay-signature': whSig }, body: whPayload });
  const w2 = await apiJson('/api/payments/webhook', { method: 'POST', headers: { 'x-razorpay-signature': whSig }, body: whPayload });
  assert.equal(w1.status, 200);
  assert.equal(w2.status, 200);

  const wAfter = await WalletService.getWallet(customerId);
  assert.equal(Number(wAfter.balance), 700); // 400 + 300 once!

  // 5. Admin Refund workflow on duplicate payment
  const refundRes = await apiJson(
    `/api/admin/payments/${pRowDup.id}/refund`,
    { method: 'POST', body: JSON.stringify({ reason: 'Duplicate charge refunded cleanly' }) },
    adminToken
  );
  assert.equal(refundRes.status, 200);
  const refundedRow = await queryPostgresSingle('SELECT status, lifecycle_status FROM payments WHERE id = $1', [pRowDup.id]);
  assert.equal(refundedRow.status, 'refunded');
  assert.equal(refundedRow.lifecycle_status, 'REFUNDED');
});

// -----------------------------------------------------------------------------
// MODULE 2 & 4: Voice Calling, Offline / Switched-Off / Timeout, & Callbacks
// -----------------------------------------------------------------------------
test('M2/M4: Offline & stale-heartbeat vendors blocked without charge; ring timeout logs missed zero-charge call; callback works', async () => {
  const walletBefore = await WalletService.getWallet(customerId);

  // 1. Verify ICE servers endpoint returns valid STUN/TURN configuration
  const ice = await apiJson('/api/calls/ice-servers', {}, customerToken);
  assert.equal(ice.status, 200);
  const iceList = ice.body?.iceServers || ice.body?.data?.iceServers || [];
  assert.ok(Array.isArray(iceList) && iceList.length >= 1);

  // 2. Call to OFFLINE vendor (astro2) fails immediately with 400 ASTROLOGER_OFFLINE and ₹0 deducted
  const offlineCall = await apiJson(
    '/api/consultations',
    { method: 'POST', body: JSON.stringify({ astrologerId: astro2Id, type: 'call' }) },
    customerToken
  );
  assert.equal(offlineCall.status, 400);
  assert.equal(offlineCall.body.code, 'ASTROLOGER_OFFLINE');
  assert.equal(offlineCall.body.availabilityState, 'OFFLINE');

  // 3. Stale heartbeat (switched off device): astro1 marked online with 0 sockets and heartbeat 5m ago
  await queryPostgres(
    `UPDATE astrologer_profiles
     SET is_online = true, is_busy = false, availability_state = 'ONLINE',
         active_socket_count = 0, last_heartbeat_at = NOW() - INTERVAL '5 minutes'
     WHERE id = $1`,
    [astro1Id]
  );
  const staleCall = await apiJson(
    '/api/consultations',
    { method: 'POST', body: JSON.stringify({ astrologerId: astro1Id, type: 'call' }) },
    customerToken
  );
  assert.equal(staleCall.status, 400);
  assert.equal(staleCall.body.code, 'ASTROLOGER_OFFLINE');

  const astro1AfterStale = await queryPostgresSingle(
    'SELECT is_online, availability_state FROM astrologer_profiles WHERE id = $1',
    [astro1Id]
  );
  assert.equal(astro1AfterStale.is_online, false);
  assert.equal(astro1AfterStale.availability_state, 'OFFLINE');

  // Verify availability sweep also detects stale vendors reliably
  await queryPostgres(
    `UPDATE astrologer_profiles
     SET is_online = true, availability_state = 'ONLINE', active_socket_count = 0, last_heartbeat_at = NOW() - INTERVAL '10 minutes'
     WHERE id = $1`,
    [astro1Id]
  );
  const swept = await runAstrologerAvailabilitySweep(60);
  assert.ok(swept.includes(astro1Id));

  // 4. Turn astro1 back ONLINE + send heartbeat -> create voice call -> emit call_timeout -> missed call ₹0 charge
  await apiJson('/api/astrologers/status', { method: 'PUT', body: JSON.stringify({ isOnline: true }) }, astro1Token);
  const hb = await apiJson('/api/astrologers/heartbeat', { method: 'POST', body: JSON.stringify({}) }, astro1Token);
  assert.equal(hb.status, 200);
  assert.equal(hb.body.data.availability_state, 'ONLINE');

  const callCreate = await apiJson(
    '/api/consultations',
    { method: 'POST', body: JSON.stringify({ astrologerId: astro1Id, type: 'call' }) },
    customerToken
  );
  assert.equal(callCreate.status, 201);
  const consId = callCreate.body.data.id;
  createdConsultationIds.push(consId);

  const custSocket: ClientSocket = ioClient(baseUrl, { auth: { token: customerToken }, transports: ['websocket'] });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Socket connect timeout')), 5000);
    custSocket.on('connect', () => {
      clearTimeout(t);
      resolve();
    });
  });

  const missedPromise = new Promise<any>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('call_missed socket event timeout')), 4000);
    custSocket.once('call_missed', (payload) => {
      clearTimeout(t);
      resolve(payload);
    });
  });
  custSocket.emit('join_consultation', { consultationId: consId });
  await new Promise((r) => setTimeout(r, 100));
  custSocket.emit('call_timeout', { consultationId: consId, sessionId: `cses_${consId}` });
  const missedEvent = await missedPromise;
  custSocket.disconnect();

  assert.equal(missedEvent.consultationId, consId);
  const consAfter = await queryPostgresSingle(
    'SELECT state, call_failure_reason, total_amount FROM consultations WHERE id = $1',
    [consId]
  );
  assert.equal(consAfter.state, 'ENDED');
  assert.equal(consAfter.call_failure_reason, 'NO_ANSWER_TIMEOUT');
  assert.equal(Number(consAfter.total_amount), 0);

  // 5. Customer Callback Request -> Astrologer lists & marks completed
  const cbCreate = await apiJson(
    '/api/consultations/callback-request',
    { method: 'POST', body: JSON.stringify({ astrologerId: astro2Id, consultationType: 'call', preferredTime: '06:00 PM' }) },
    customerToken
  );
  assert.equal(cbCreate.status, 201);
  createdCallbackIds.push(cbCreate.body.data.id);

  const a2Cbs = await apiJson('/api/consultations/callbacks/me', {}, astro2Token);
  assert.equal(a2Cbs.status, 200);
  assert.ok(a2Cbs.body.data.some((c: any) => c.id === cbCreate.body.data.id));

  const cbDone = await apiJson(
    `/api/consultations/callbacks/${cbCreate.body.data.id}`,
    { method: 'PATCH', body: JSON.stringify({ status: 'completed' }) },
    astro2Token
  );
  assert.equal(cbDone.status, 200);
  assert.equal(cbDone.body.data.status, 'CALLED_BACK');

  // Verify customer wallet remained completely untouched throughout failed/missed calls!
  const walletAfter = await WalletService.getWallet(customerId);
  assert.equal(Number(walletAfter.balance), Number(walletBefore.balance));

  // Verify Admin Monitoring captures failedCalls, missedCalls, vendorAvailability, callbackRequests
  const admCons = await apiJson('/api/admin/consultations', {}, adminToken);
  assert.equal(admCons.status, 200);
  assert.ok(admCons.body.monitoring.failedCalls.length >= 2);
  assert.ok(admCons.body.monitoring.missedCalls.some((m: any) => m.id === consId));
  assert.ok(admCons.body.monitoring.vendorAvailability.length >= 2);
  assert.ok(admCons.body.monitoring.callbackRequests.some((c: any) => c.id === cbCreate.body.data.id));
});

// -----------------------------------------------------------------------------
// MODULE 3, 5 & 6: Muhurat Customer Selection, Admin Reassignment, Vendor Accept/Reject & Isolation
// -----------------------------------------------------------------------------
test('M3/M5/M6: Customer selects astrologer -> paid -> strict vendor isolation -> reject -> admin reassign -> accept -> complete', async () => {
  // 1. Customer books House Warming Muhurat choosing astro1Id + requestedTime
  const booking = await apiJson(
    '/api/muhurat/orders',
    {
      method: 'POST',
      body: JSON.stringify({
        eventType: 'house_warming',
        startDate: '2026-12-25',
        requestedTime: '09:30',
        place: 'Vijayawada, AP',
        astrologerId: astro1Id,
      }),
    },
    customerToken
  );
  assert.equal(booking.status, 201);
  const mOrder = booking.body.data;
  const pOrderId = booking.body.paymentOrder.orderId;
  createdMuhuratOrderIds.push(mOrder.id);

  const pRow = await queryPostgresSingle('SELECT id FROM payments WHERE order_id = $1', [pOrderId]);
  if (pRow) createdPaymentDbIds.push(pRow.id);
  assert.equal(mOrder.status, 'PAYMENT_PENDING');
  assert.equal(mOrder.astrologer_id, astro1Id);

  // Pay & verify order -> transitions automatically to ASSIGNED
  const mPayId = `pay_muh_${Date.now()}`;
  const mVerify = await apiJson(
    '/api/payments/verify',
    {
      method: 'POST',
      body: JSON.stringify({
        orderId: pOrderId,
        paymentId: mPayId,
        signature: makeSignature(pOrderId, mPayId),
      }),
    },
    customerToken
  );
  assert.equal(mVerify.status, 200);

  // 2. Astro1 sees assigned booking; Astro2 does NOT see it & gets 403 on respond
  const a1Orders = await apiJson('/api/muhurat/astrologer-orders', {}, astro1Token);
  assert.equal(a1Orders.status, 200);
  const foundA1 = a1Orders.body.data.find((o: any) => o.id === mOrder.id);
  assert.ok(foundA1);
  assert.equal(foundA1.status, 'ASSIGNED');

  const a2Orders = await apiJson('/api/muhurat/astrologer-orders', {}, astro2Token);
  assert.equal(a2Orders.status, 200);
  assert.ok(!a2Orders.body.data.some((o: any) => o.id === mOrder.id));

  const unauthorizedRespond = await apiJson(
    `/api/muhurat/astrologer-orders/${mOrder.id}/respond`,
    { method: 'POST', body: JSON.stringify({ action: 'ACCEPT' }) },
    astro2Token
  );
  assert.equal(unauthorizedRespond.status, 403);

  // 3. Astro1 rejects booking -> Admin reassigns to Astro2 -> Astro2 accepts, starts, completes
  const rejectRes = await apiJson(
    `/api/muhurat/astrologer-orders/${mOrder.id}/respond`,
    { method: 'POST', body: JSON.stringify({ action: 'REJECT', reason: 'Festival rush conflict' }) },
    astro1Token
  );
  assert.equal(rejectRes.status, 200);
  assert.equal(rejectRes.body.data.status, 'REJECTED');

  const reassignRes = await apiJson(
    `/api/admin/muhurat/bookings/${mOrder.id}`,
    { method: 'PUT', body: JSON.stringify({ astrologerId: astro2Id, status: 'ASSIGNED' }) },
    adminToken
  );
  assert.equal(reassignRes.status, 200);
  assert.equal(reassignRes.body.data.astrologer_id, astro2Id);
  assert.equal(reassignRes.body.data.assignment_mode, 'ADMIN_REASSIGNED');

  const acceptRes = await apiJson(
    `/api/muhurat/astrologer-orders/${mOrder.id}/respond`,
    { method: 'POST', body: JSON.stringify({ action: 'ACCEPT' }) },
    astro2Token
  );
  assert.equal(acceptRes.status, 200);
  assert.equal(acceptRes.body.data.status, 'ACCEPTED');

  const startRes = await apiJson(
    `/api/muhurat/astrologer-orders/${mOrder.id}/respond`,
    { method: 'POST', body: JSON.stringify({ action: 'START' }) },
    astro2Token
  );
  assert.equal(startRes.status, 200);
  assert.equal(startRes.body.data.status, 'IN_PROGRESS');

  const completeRes = await apiJson(
    `/api/muhurat/astrologer-orders/${mOrder.id}/respond`,
    { method: 'POST', body: JSON.stringify({ action: 'COMPLETE', note: 'Shubh Muhurat delivered' }) },
    astro2Token
  );
  assert.equal(completeRes.status, 200);
  assert.equal(completeRes.body.data.status, 'COMPLETED');

  // 4. Customer sees completed booking & Astro2 name; Admin sees full audit trail history
  const custOrders = await apiJson('/api/muhurat/my-orders', {}, customerToken);
  assert.equal(custOrders.status, 200);
  const custFound = custOrders.body.data.find((o: any) => o.id === mOrder.id);
  assert.equal(custFound.status, 'COMPLETED');
  assert.equal(custFound.astrologer_name, 'Pandit Two');

  const histRes = await apiJson(`/api/admin/muhurat/bookings/${mOrder.id}/history`, {}, adminToken);
  assert.equal(histRes.status, 200);
  assert.ok(histRes.body.data.length >= 6);
});
