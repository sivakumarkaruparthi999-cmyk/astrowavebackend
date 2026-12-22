import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'crypto';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import app from '../src/app.js';
import { queryPostgres, queryPostgresSingle, pgPool } from '../src/config/db.js';
import { closeRedis } from '../src/config/redis.js';
import { signAccessToken } from '../src/auth/jwt.js';
import { initSocketServer } from '../src/websocket/socket.server.js';
import { WalletService } from '../src/services/wallet.service.js';
import { BillingService } from '../src/services/billing.service.js';
import { invalidatePlatformConfigCache } from '../src/services/platform-config.service.js';

let server: http.Server;
let ioServer: SocketIOServer;
let baseUrl = '';

let customerId = '';
let astroId = '';
let adminId = '';

let customerToken = '';
let astroToken = '';
let adminToken = '';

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
    [`isr_cust_${suffix}@test.com`, `+9193${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  customerId = cust.id;
  await queryPostgres(
    `INSERT INTO profiles (id, full_name, date_of_birth, time_of_birth, place_of_birth)
     VALUES ($1, 'ISR Test Customer', '1994-05-10', '07:30:00', 'Hyderabad, India')`,
    [customerId]
  );
  await WalletService.getWallet(customerId);

  const astro = await queryPostgresSingle(
    `INSERT INTO users (email, phone, password_hash, role, status, is_verified)
     VALUES ($1, $2, 'hash', 'astrologer', 'active', true) RETURNING id`,
    [`isr_astro_${suffix}@test.com`, `+9192${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  astroId = astro.id;
  await queryPostgres(`INSERT INTO profiles (id, full_name) VALUES ($1, 'Acharya Billing')`, [astroId]);
  await queryPostgres(
    `INSERT INTO astrologer_profiles (id, display_name, is_verified, verification_status, is_online, availability_state, is_busy, is_call_enabled, is_chat_enabled, per_minute_rate, call_per_minute_rate, hourly_rate, last_heartbeat_at)
     VALUES ($1, 'Acharya Billing', true, 'approved', true, 'ONLINE', false, true, true, 20, 25, 1500, NOW())`,
    [astroId]
  );
  await WalletService.getWallet(astroId);

  const adm = await queryPostgresSingle(
    `INSERT INTO users (email, phone, password_hash, role, status)
     VALUES ($1, $2, 'hash', 'admin', 'active') RETURNING id`,
    [`isr_adm_${suffix}@test.com`, `+9191${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  adminId = adm.id;
  await queryPostgres(`INSERT INTO profiles (id, full_name) VALUES ($1, 'ISR Admin')`, [adminId]);

  customerToken = signAccessToken({ userId: customerId, email: `isr_cust_${suffix}@test.com`, role: 'customer' });
  astroToken = signAccessToken({ userId: astroId, email: `isr_astro_${suffix}@test.com`, role: 'astrologer' });
  adminToken = signAccessToken({ userId: adminId, email: `isr_adm_${suffix}@test.com`, role: 'admin' });
});

after(async () => {
  // Restore default platform_settings so production/local defaults stay intact
  await queryPostgres(
    `UPDATE platform_settings
     SET low_balance_warning_seconds = 120,
         recharge_trigger_seconds = 60,
         payment_grace_seconds = 120,
         min_consultation_minutes = 1,
         recharge_packages = '[100, 200, 300, 500, 1000]'::jsonb,
         default_chat_rate = 20.00,
         default_call_rate = 25.00
     WHERE key = 'default'`
  ).catch(() => {});
  invalidatePlatformConfigCache();

  for (const cid of createdConsultationIds) {
    await queryPostgres('DELETE FROM consultation_billing WHERE consultation_id = $1', [cid]).catch(() => {});
    await queryPostgres('DELETE FROM commissions WHERE reference_id = $1', [cid]).catch(() => {});
    await queryPostgres('DELETE FROM consultations WHERE id = $1', [cid]).catch(() => {});
  }
  for (const pId of createdPaymentDbIds) {
    await queryPostgres('DELETE FROM payment_attempts WHERE payment_id = $1', [pId]).catch(() => {});
    await queryPostgres('DELETE FROM payments WHERE id = $1', [pId]).catch(() => {});
  }
  await queryPostgres('DELETE FROM provider_earnings WHERE provider_id = $1', [astroId]).catch(() => {});
  await queryPostgres('DELETE FROM wallet_transactions WHERE user_id = $1', [customerId]).catch(() => {});
  await queryPostgres('DELETE FROM invoices WHERE user_id = $1', [customerId]).catch(() => {});
  await queryPostgres('DELETE FROM wallets WHERE user_id = ANY($1)', [[customerId, astroId]]).catch(() => {});
  await queryPostgres('DELETE FROM audit_logs WHERE user_id = ANY($1)', [[customerId, adminId]]).catch(() => {});
  await queryPostgres('DELETE FROM astrologer_profiles WHERE id = $1', [astroId]).catch(() => {});
  await queryPostgres('DELETE FROM profiles WHERE id = ANY($1)', [[customerId, astroId, adminId]]).catch(() => {});
  await queryPostgres('DELETE FROM users WHERE id = ANY($1)', [[customerId, astroId, adminId]]).catch(() => {});

  BillingService.stopBillingScheduler();
  ioServer.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeRedis().catch(() => {});
  await pgPool.end().catch(() => {});
});

test('1. Admin Settings Configuration & Dynamic Wallet Packages/Thresholds', async () => {
  const getRes = await apiJson('/api/admin/settings', {}, adminToken);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.data.paymentGraceSeconds, 120);

  const putRes = await apiJson(
    '/api/admin/settings',
    {
      method: 'PUT',
      body: JSON.stringify({
        lowBalanceWarningSeconds: 150,
        rechargeTriggerSeconds: 70,
        paymentGraceSeconds: 90,
        minConsultationMinutes: 1,
        rechargePackages: [100, 200, 300, 500, 1000],
        defaultChatRate: 20,
        defaultCallRate: 25,
      }),
    },
    adminToken
  );
  assert.equal(putRes.status, 200);
  assert.equal(putRes.body.data.lowBalanceWarningSeconds, 150);
  assert.equal(putRes.body.data.rechargeTriggerSeconds, 70);
  assert.equal(putRes.body.data.paymentGraceSeconds, 90);

  const packRes = await apiJson('/api/wallet/packages');
  assert.equal(packRes.status, 200);
  assert.equal(packRes.body.config.lowBalanceWarningSeconds, 150);
  assert.equal(packRes.body.config.rechargeTriggerSeconds, 70);
  assert.equal(packRes.body.config.paymentGraceSeconds, 90);
  assert.equal(packRes.body.data.length, 5);
});

test('2. Voice Call 3-Stage Monitoring: Low Warning -> Pause/Grace -> Pending & Fail -> Paid Resume without Disconnect', async () => {
  // Credit ₹45 so customer can start call (₹25/min -> ~108s remaining: inside 150s Stage 1 warning)
  await WalletService.creditWallet(customerId, 45, 'admin_credit', crypto.randomUUID(), 'Initial call balance');

  const callCreate = await apiJson(
    '/api/consultations',
    { method: 'POST', body: JSON.stringify({ astrologerId: astroId, type: 'call' }) },
    customerToken
  );
  assert.equal(callCreate.status, 201);
  const callId = callCreate.body.data.id;
  createdConsultationIds.push(callId);

  const custSock: ClientSocket = ioClient(baseUrl, { auth: { token: customerToken }, transports: ['websocket'] });
  const astroSock: ClientSocket = ioClient(baseUrl, { auth: { token: astroToken }, transports: ['websocket'] });
  await Promise.all([
    new Promise<void>((resolve) => custSock.once('connect', resolve)),
    new Promise<void>((resolve) => astroSock.once('connect', resolve)),
  ]);

  custSock.emit('join_consultation', { consultationId: callId });
  astroSock.emit('join_consultation', { consultationId: callId });
  await new Promise((r) => setTimeout(r, 60));

  // Accept + simulate astrologer joined 65 seconds ago so 1st minute becomes billable
  await apiJson(`/api/consultations/${callId}/accept`, { method: 'POST' }, astroToken);
  await queryPostgres(
    `UPDATE consultations SET state = 'ACTIVE', astrologer_joined_at = NOW() - INTERVAL '65 seconds' WHERE id = $1`,
    [callId]
  );

  // Minute 1 tick bills ₹25 -> wallet = ₹20 (48s remaining < 70s rechargeTriggerSeconds!)
  const stage2Events: any[] = [];
  custSock.on('wallet_recharge_required', (p) => stage2Events.push(p));

  await BillingService.processBillingCycle(ioServer);
  await new Promise((r) => setTimeout(r, 80));

  const wAfterMin1 = await WalletService.getWallet(customerId);
  assert.equal(Number(wAfterMin1.balance), 20);
  assert.ok(stage2Events.length >= 1);
  assert.equal(stage2Events[0].stage, 'RECHARGE_REQUIRED');
  assert.equal(stage2Events[0].remainingSeconds, 48);

  // Pause session for in-call Razorpay payment -> Astrologer receives consultation_recharge_paused
  const astroPausedPromise = new Promise<any>((resolve) => astroSock.once('consultation_recharge_paused', resolve));
  const pauseRes = await apiJson(`/api/consultations/${callId}/recharge-pause`, { method: 'POST' }, customerToken);
  assert.equal(pauseRes.status, 200);
  assert.equal(pauseRes.body.data.isPaused, true);
  const astroPausedPayload = await astroPausedPromise;
  assert.equal(astroPausedPayload.consultationId, callId);

  // Even if elapsed passes 125 seconds while paused, billing tick MUST return PAUSED and charge ₹0!
  await queryPostgres(
    `UPDATE consultations SET astrologer_joined_at = NOW() - INTERVAL '135 seconds' WHERE id = $1`,
    [callId]
  );
  const pausedTick = await queryPostgresSingle('SELECT * FROM bill_consultation_minute_tick_atomic($1, 75.00)', [callId]);
  assert.equal(pausedTick.status, 'PAUSED');
  assert.equal(Number(pausedTick.incremental_charge), 0);
  assert.equal(Number((await WalletService.getWallet(customerId)).balance), 20);

  // Create Razorpay order linked to this active voice call & verify PENDING reconcile keeps call alive
  const orderCreate = await apiJson(
    '/api/create-order',
    { method: 'POST', body: JSON.stringify({ packageId: 'pack_200', purpose: 'wallet_recharge', consultationId: callId }) },
    customerToken
  );
  assert.equal(orderCreate.status, 200);
  const rzpOrderId = orderCreate.body.order_id;
  const pDbRow = await queryPostgresSingle('SELECT id FROM payments WHERE order_id = $1', [rzpOrderId]);
  createdPaymentDbIds.push(pDbRow.id);

  // Recheck while still pending -> settled=false, status=pending, call stays ACTIVE/paused
  const pendingRec = await apiJson(
    '/api/reconcile-payment',
    { method: 'POST', body: JSON.stringify({ razorpay_order_id: rzpOrderId }) },
    customerToken
  );
  assert.equal(pendingRec.status, 200);
  assert.equal(pendingRec.body.settled, false);
  assert.equal(pendingRec.body.lifecycle_status, 'PENDING');

  // Complete Razorpay verification -> resumes consultation, emits consultation_recharge_completed, credits +₹200 ONCE
  const completedPromiseCust = new Promise<any>((resolve) => custSock.once('consultation_recharge_completed', resolve));
  const completedPromiseAstro = new Promise<any>((resolve) => astroSock.once('consultation_recharge_completed', resolve));

  const payId = `pay_call_isr_${Date.now()}`;
  const verifyRes = await apiJson(
    '/api/verify-payment',
    {
      method: 'POST',
      body: JSON.stringify({
        razorpay_order_id: rzpOrderId,
        razorpay_payment_id: payId,
        razorpay_signature: makeSignature(rzpOrderId, payId),
      }),
    },
    customerToken
  );
  assert.equal(verifyRes.status, 200);
  assert.equal(verifyRes.body.wallet_credited, 200);
  assert.equal(Number(verifyRes.body.wallet_balance), 220);

  // Duplicate callback is idempotent — balance remains ₹220
  const dupVerify = await apiJson(
    '/api/verify-payment',
    {
      method: 'POST',
      body: JSON.stringify({
        razorpay_order_id: rzpOrderId,
        razorpay_payment_id: payId,
        razorpay_signature: makeSignature(rzpOrderId, payId),
      }),
    },
    customerToken
  );
  assert.equal(dupVerify.status, 200);
  assert.equal(Number((await WalletService.getWallet(customerId)).balance), 220);

  const [resumedCust, resumedAstro] = await Promise.all([completedPromiseCust, completedPromiseAstro]);
  assert.equal(resumedCust.consultationId, callId);
  assert.equal(resumedAstro.consultationId, callId);
  assert.equal(Number(resumedCust.walletBalance), 220);

  const consAfterResume = await queryPostgresSingle('SELECT state, billing_paused_at FROM consultations WHERE id = $1', [callId]);
  assert.equal(consAfterResume.state, 'ACTIVE');
  assert.equal(consAfterResume.billing_paused_at, null);

  // End call cleanly so next chat test can start fresh
  await apiJson(`/api/consultations/${callId}/end`, { method: 'POST', body: JSON.stringify({ durationSeconds: 65 }) }, customerToken);
  custSock.disconnect();
  astroSock.disconnect();
});

test('3. Live Chat 3-Stage Monitoring: Recharge Preserves Session & History + Grace Expiry Ends Without Negative Balance', async () => {
  // Set customer wallet to ₹20 (exact 1 minute of ₹20/min chat rate)
  const wCurr = await WalletService.getWallet(customerId);
  if (Number(wCurr.balance) > 20) {
    await WalletService.debitWallet(customerId, Number(wCurr.balance) - 20, 'admin_adjustment', crypto.randomUUID(), 'Reset to 20 for chat threshold test');
  }

  const chatCreate = await apiJson(
    '/api/consultations',
    { method: 'POST', body: JSON.stringify({ astrologerId: astroId, type: 'chat' }) },
    customerToken
  );
  assert.equal(chatCreate.status, 201);
  const chatId = chatCreate.body.data.id;
  createdConsultationIds.push(chatId);

  // Accept chat & send message before recharge
  await apiJson(`/api/consultations/${chatId}/accept`, { method: 'POST' }, astroToken);
  const msg1 = await apiJson(
    '/api/chat/send',
    { method: 'POST', body: JSON.stringify({ consultationId: chatId, recipientId: astroId, content: 'Before recharge question' }) },
    customerToken
  );
  assert.equal(msg1.status, 201);

  const chatSock: ClientSocket = ioClient(baseUrl, { auth: { token: customerToken }, transports: ['websocket'] });
  await new Promise<void>((resolve) => chatSock.once('connect', resolve));
  chatSock.emit('join_consultation', { consultationId: chatId });

  // Simulate 65s chat elapsed -> ₹20 billed -> wallet = ₹0 -> subsequent insufficient tick enters grace pause!
  await queryPostgres(
    `UPDATE consultations SET state = 'ACTIVE', astrologer_joined_at = NOW() - INTERVAL '65 seconds' WHERE id = $1`,
    [chatId]
  );
  await BillingService.processBillingCycle(ioServer);
  assert.equal(Number((await WalletService.getWallet(customerId)).balance), 0);

  // Next minute tick when wallet = ₹0 triggers INSUFFICIENT_BALANCE -> Stage 2 grace hold (does NOT terminate yet!)
  await queryPostgres(
    `UPDATE consultations SET astrologer_joined_at = NOW() - INTERVAL '125 seconds' WHERE id = $1`,
    [chatId]
  );
  await BillingService.processBillingCycle(ioServer);

  const inGrace = await queryPostgresSingle(
    'SELECT state, billing_paused_at, recharge_grace_until, pause_reason FROM consultations WHERE id = $1',
    [chatId]
  );
  assert.equal(inGrace.state, 'ACTIVE');
  assert.ok(inGrace.billing_paused_at !== null);
  assert.equal(inGrace.pause_reason, 'insufficient_balance_grace');

  // Customer recharges ₹100 while in grace -> same chat resumes seamlessly with all messages preserved!
  const chatOrder = await apiJson(
    '/api/create-order',
    { method: 'POST', body: JSON.stringify({ packageId: 'pack_100', purpose: 'wallet_recharge', consultationId: chatId }) },
    customerToken
  );
  const cOrderId = chatOrder.body.order_id;
  const cpDb = await queryPostgresSingle('SELECT id FROM payments WHERE order_id = $1', [cOrderId]);
  createdPaymentDbIds.push(cpDb.id);

  const cPayId = `pay_chat_isr_${Date.now()}`;
  const cVerify = await apiJson(
    '/api/verify-payment',
    {
      method: 'POST',
      body: JSON.stringify({
        razorpay_order_id: cOrderId,
        razorpay_payment_id: cPayId,
        razorpay_signature: makeSignature(cOrderId, cPayId),
      }),
    },
    customerToken
  );
  assert.equal(cVerify.status, 200);
  assert.equal(Number(cVerify.body.wallet_balance), 100);

  const chatResumed = await queryPostgresSingle('SELECT id, state, billing_paused_at FROM consultations WHERE id = $1', [chatId]);
  assert.equal(chatResumed.state, 'ACTIVE');
  assert.equal(chatResumed.billing_paused_at, null);

  // Send follow-up message in the SAME chat session and verify history preserved
  const msg2 = await apiJson(
    '/api/chat/send',
    { method: 'POST', body: JSON.stringify({ consultationId: chatId, recipientId: astroId, content: 'After recharge message' }) },
    customerToken
  );
  assert.equal(msg2.status, 201);

  const history = await apiJson(`/api/chat/messages/${chatId}`, {}, customerToken);
  assert.equal(history.status, 200);
  assert.ok(history.body.data.some((m: any) => (m.content || m.text) === 'Before recharge question'));
  assert.ok(history.body.data.some((m: any) => (m.content || m.text) === 'After recharge message'));

  // Stage 3 test: Expire grace period with ₹0 balance -> graceful termination, zero negative balance, history preserved!
  await WalletService.debitWallet(customerId, 100, 'admin_adjustment', crypto.randomUUID(), 'Drain for grace expiry test');
  await queryPostgres(
    `UPDATE consultations
     SET billing_paused_at = NOW() - INTERVAL '100 seconds',
         recharge_grace_until = NOW() - INTERVAL '5 seconds',
         pause_reason = 'insufficient_balance_grace'
     WHERE id = $1`,
    [chatId]
  );

  const expiredPromise = new Promise<any>((resolve) => chatSock.once('insufficient_balance', resolve));
  await BillingService.processBillingCycle(ioServer);
  const expiredEvt = await expiredPromise;
  assert.equal(expiredEvt.consultationId, chatId);
  assert.equal(expiredEvt.stage, 'EXPIRED');

  const finalCons = await queryPostgresSingle('SELECT state, total_amount FROM consultations WHERE id = $1', [chatId]);
  assert.equal(finalCons.state, 'ENDED');
  assert.ok(Number((await WalletService.getWallet(customerId)).balance) >= 0);

  // Messages are STILL readable after Stage 3 termination
  const historyAfter = await apiJson(`/api/chat/messages/${chatId}`, {}, customerToken);
  assert.equal(historyAfter.status, 200);
  assert.ok(historyAfter.body.data.length >= 2);

  chatSock.disconnect();
});
