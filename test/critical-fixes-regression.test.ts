import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'crypto';
import app from '../src/app.js';
import { queryPostgres, queryPostgresSingle } from '../src/config/db.js';
import { signAccessToken } from '../src/auth/jwt.js';
import { WalletService } from '../src/services/wallet.service.js';
import { PREDEFINED_RECHARGE_BASE_AMOUNTS } from '../src/services/recharge-packages.js';
import { getIstDateString, ZODIAC_CATALOG } from '../src/services/horoscope.service.js';
import { AstrologyEngineService } from '../src/services/astrology.service.js';

let server: http.Server;
let baseUrl = '';
let customerId = '';
let astrologerId = '';
let customerToken = '';
let astrologerToken = '';
let consultationId = '';

const RAZORPAY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'test_secret_for_razorpay';

function makeSignature(orderId: string, paymentId: string): string {
  return crypto.createHmac('sha256', RAZORPAY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
}

async function apiJson(path: string, options: RequestInit = {}, token?: string): Promise<{ status: number; headers: Headers; body: any }> {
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
  return { status: res.status, headers: res.headers, body };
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
    `INSERT INTO users (email, phone, password_hash, role) VALUES ($1, $2, 'hash', 'customer') RETURNING id`,
    [`crit_cust_${suffix}@test.com`, `+9199${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  customerId = cust.id;
  await queryPostgres(
    `INSERT INTO profiles (id, full_name, date_of_birth, time_of_birth, place_of_birth, latitude, longitude, timezone)
     VALUES ($1, 'Ref Seeker', '1995-08-15', '06:30:00', 'New Delhi, India', 28.6139, 77.2090, 'Asia/Kolkata')`,
    [customerId]
  );
  await WalletService.getWallet(customerId);

  const astro = await queryPostgresSingle(
    `INSERT INTO users (email, phone, password_hash, role) VALUES ($1, $2, 'hash', 'astrologer') RETURNING id`,
    [`crit_astro_${suffix}@test.com`, `+9194${Math.floor(10000000 + Math.random() * 89999999)}`]
  );
  astrologerId = astro.id;
  await queryPostgres(`INSERT INTO profiles (id, full_name) VALUES ($1, 'Acharya Crit')`, [astrologerId]);
  await queryPostgres(
    `INSERT INTO astrologer_profiles (id, display_name, per_minute_rate, is_verified, is_online)
     VALUES ($1, 'Acharya Crit', 20.00, true, true)`,
    [astrologerId]
  );

  const consult = await queryPostgresSingle(
    `INSERT INTO consultations (user_id, astrologer_id, type, state, rate_per_minute)
     VALUES ($1, $2, 'chat', 'ACTIVE', 20.00) RETURNING id`,
    [customerId, astrologerId]
  );
  consultationId = consult.id;

  customerToken = signAccessToken({ userId: customerId, role: 'customer', email: `crit_cust_${suffix}@test.com` });
  astrologerToken = signAccessToken({ userId: astrologerId, role: 'astrologer', email: `crit_astro_${suffix}@test.com` });
});

after(async () => {
  try {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const ids = [customerId, astrologerId].filter(Boolean);
    if (ids.length > 0) {
      await queryPostgres(`DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[])`, [ids]);
      await queryPostgres(`DELETE FROM invoices WHERE user_id = ANY($1::uuid[])`, [ids]);
      await queryPostgres(`DELETE FROM consultations WHERE user_id = ANY($1::uuid[])`, [ids]);
      await queryPostgres(
        `DELETE FROM payment_attempts WHERE payment_id IN (SELECT id FROM payments WHERE user_id = ANY($1::uuid[]))`,
        [ids]
      );
      await queryPostgres(`DELETE FROM payments WHERE user_id = ANY($1::uuid[])`, [ids]);
      await queryPostgres(`DELETE FROM wallet_transactions WHERE wallet_id = ANY($1::uuid[])`, [ids]);
      await queryPostgres(`DELETE FROM wallets WHERE user_id = ANY($1::uuid[])`, [ids]);
      await queryPostgres(`DELETE FROM astrologer_profiles WHERE id = ANY($1::uuid[])`, [ids]);
      await queryPostgres(`DELETE FROM profiles WHERE id = ANY($1::uuid[])`, [ids]);
      await queryPostgres(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [ids]);
    }
  } finally {
    setTimeout(() => process.exit(0), 100);
  }
});

// =============================================================================
// A. RECHARGE GST DOUBLE-TAXATION PROTECTION & PAISE CONVERSION
// =============================================================================
test('A.1: All 5 recharge packages compute single 18% GST, exact paise, exact wallet credit & invoice', async () => {
  for (const baseAmt of PREDEFINED_RECHARGE_BASE_AMOUNTS) {
    const beforeWallet = await WalletService.getWallet(customerId);
    const expectedGst = Number((baseAmt * 0.18).toFixed(2));
    const expectedTotal = Number((baseAmt * 1.18).toFixed(2));

    // Standard checkout endpoint (/api/create-order)
    const { status, body } = await apiJson(
      '/api/create-order',
      {
        method: 'POST',
        body: JSON.stringify({
          amount: Math.round(baseAmt * 100),
          packageId: `pack_${baseAmt}`,
          currency: 'INR',
          notes: { purpose: 'wallet_recharge', package_id: `pack_${baseAmt}` },
        }),
      },
      customerToken
    );

    assert.equal(status, 200);
    assert.equal(body.amount, Math.round(expectedTotal * 100), `Expected paise ${expectedTotal * 100}`);
    assert.equal(body.base_amount, Math.round(baseAmt * 100));
    assert.equal(body.gst_amount, Math.round(expectedGst * 100));
    assert.equal(body.gst_rate, 18);

    // Verify payment & confirm wallet credited strictly by baseAmt (NOT expectedTotal)
    const payId = `pay_test_a1_${baseAmt}_${Date.now()}`;
    const sig = makeSignature(body.order_id, payId);
    const verifyRes = await apiJson(
      '/api/verify-payment',
      {
        method: 'POST',
        body: JSON.stringify({
          razorpay_order_id: body.order_id,
          razorpay_payment_id: payId,
          razorpay_signature: sig,
        }),
      },
      customerToken
    );
    assert.equal(verifyRes.status, 200);
    assert.equal(Number(verifyRes.body.wallet_credited), baseAmt);
    assert.equal(Number(verifyRes.body.gst_amount), expectedGst);
    assert.equal(Number(verifyRes.body.total_amount), expectedTotal);

    const afterWallet = await WalletService.getWallet(customerId);
    assert.equal(Number((afterWallet.balance - beforeWallet.balance).toFixed(2)), baseAmt);
  }
});

test('A.2: GST-inclusive amounts (₹118, ₹236, ₹354, ₹590, ₹1180) are NEVER double-taxed', async () => {
  const cases = [
    { totalInr: 118, base: 100, gst: 18 },
    { totalInr: 236, base: 200, gst: 36 },
    { totalInr: 354, base: 300, gst: 54 },
    { totalInr: 590, base: 500, gst: 90 },
    { totalInr: 1180, base: 1000, gst: 180 },
  ];

  for (const c of cases) {
    // Caller omits packageId and sends totalInr directly on /api/payments/create-order
    const { status, body } = await apiJson(
      '/api/payments/create-order',
      {
        method: 'POST',
        body: JSON.stringify({
          amount: c.totalInr,
          currency: 'INR',
          purpose: 'wallet_recharge',
        }),
      },
      customerToken
    );
    assert.equal(status, 200);
    assert.equal(body.data.baseAmount, c.base);
    assert.equal(body.data.gstAmount, c.gst);
    assert.equal(body.data.amount, c.totalInr);

    // Caller sends total in paise directly on /api/create-order with taxInclusive: true
    const checkoutRes = await apiJson(
      '/api/create-order',
      {
        method: 'POST',
        body: JSON.stringify({
          amount: c.totalInr * 100,
          taxInclusive: true,
          currency: 'INR',
          notes: { purpose: 'wallet_recharge' },
        }),
      },
      customerToken
    );
    assert.equal(checkoutRes.status, 200);
    assert.equal(checkoutRes.body.amount, c.totalInr * 100);
    assert.equal(checkoutRes.body.base_amount, c.base * 100);
    assert.equal(checkoutRes.body.gst_amount, c.gst * 100);
  }
});

// =============================================================================
// B. DAILY HOROSCOPE: ALL 12 SIGNS, TELUGU, IST TIMEZONE & CACHE ISOLATION
// =============================================================================
test('B.1: All 12 signs map 1:1 to Rashis, include English & Telugu predictions, and stay isolated', async () => {
  const res = await apiJson('/api/astrology/horoscope?date=2026-12-21');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control')?.includes('no-store'), true);
  assert.equal(res.body.dateIst, '2026-12-21');
  assert.equal(res.body.timezone, 'Asia/Kolkata');
  assert.equal(res.body.data.length, 12);

  const seenPredictions = new Set<string>();
  const seenGocharHouses = new Set<number>();

  for (let i = 0; i < ZODIAC_CATALOG.length; i++) {
    const expected = ZODIAC_CATALOG[i];
    const item = res.body.data[i];
    assert.equal(item.sign, expected.slug);
    assert.equal(item.rashiNumber, expected.rashiNumber);
    assert.equal(item.rashiSanskrit, expected.sanskrit);
    assert.equal(item.rashiTelugu, expected.rashiTelugu);
    assert.ok(item.predictionEn.length > 30);
    assert.ok(item.predictionTe.length > 20);
    assert.ok(item.sections.career.en && item.sections.career.te);
    assert.ok(item.sections.love.en && item.sections.love.te);
    assert.ok(item.sections.health.en && item.sections.health.te);
    assert.ok(item.sections.finance.en && item.sections.finance.te);

    seenPredictions.add(item.predictionEn);
    seenGocharHouses.add(item.gocharHouse);

    // Individual /:sign query must match strictly and never return another sign
    const single = await apiJson(`/api/astrology/horoscope/${expected.slug}?date=2026-12-21`);
    assert.equal(single.status, 200);
    assert.equal(single.body.data.sign, expected.slug);
    assert.equal(single.body.data.predictionEn, item.predictionEn);
    assert.equal(single.body.data.predictionTe, item.predictionTe);
  }

  assert.equal(seenPredictions.size, 12, 'Each of 12 signs must have its own prediction');
  assert.equal(seenGocharHouses.size, 12, 'Gochar houses across all 12 signs must span 1..12');
});

test('B.2: IST midnight boundary and multi-day transit transitions produce refreshed daily predictions', async () => {
  // 2026-12-20 18:29 UTC === 2026-12-20 23:59 IST
  assert.equal(getIstDateString('2026-12-20T18:29:00Z'), '2026-12-20');
  // 2026-12-20 18:31 UTC === 2026-12-21 00:01 IST
  assert.equal(getIstDateString('2026-12-20T18:31:00Z'), '2026-12-21');

  const day1 = await apiJson('/api/astrology/horoscope/aries?date=2026-12-21');
  const day4 = await apiJson('/api/astrology/horoscope/aries?date=2026-12-24');
  assert.equal(day1.status, 200);
  assert.equal(day4.status, 200);
  assert.equal(day1.body.data.dateIst, '2026-12-21');
  assert.equal(day4.body.data.dateIst, '2026-12-24');
  assert.notEqual(day1.body.data.moonRashiToday, day4.body.data.moonRashiToday);
  assert.notEqual(day1.body.data.predictionEn, day4.body.data.predictionEn);
  assert.notEqual(day1.body.data.predictionTe, day4.body.data.predictionTe);

  const badSign = await apiJson('/api/astrology/horoscope/invalid_sign');
  assert.equal(badSign.status, 400);
});

// =============================================================================
// C. FREE & PAID KUNDALI ASTRONOMICAL ACCURACY VS REFERENCE CHARTS
// =============================================================================
test('C.1: Indian Independence Reference Chart (1947-08-15 00:00 IST New Delhi Lahiri)', () => {
  const chart = AstrologyEngineService.generateKundli({
    name: 'India Independence Reference',
    birthDate: '1947-08-15',
    birthTime: '00:00',
    birthPlace: 'New Delhi, India',
    latitude: 28.6139,
    longitude: 77.2090,
    timezone: 'Asia/Kolkata',
    ayanamsha: 'LAHIRI',
  });

  // Published Chitra Paksha Lahiri reference:
  // Vrishabha (Taurus) Lagna (~7°45'), Karka (Cancer) Moon in Pushya (~3°59'),
  // Five-planet stellium in Karka (Sun, Moon, Mars=Mithuna/7°27', Mercury, Venus, Saturn in Karka)
  assert.equal(chart.lagna.rashiSanskrit, 'Vrishabha');
  assert.equal(chart.lagna.rashiEnglish, 'Taurus');
  assert.equal(chart.moonDetails.rashiSanskrit, 'Karka');
  assert.equal(chart.moonDetails.nakshatra, 'Pushya');
  assert.equal(chart.planets.Sun.rashi, 'Karka');
  assert.equal(chart.planets.Mars.rashi, 'Mithuna');
  assert.equal(chart.planets.Mercury.rashi, 'Karka');
  assert.equal(chart.planets.Jupiter.rashi, 'Tula');
  assert.equal(chart.planets.Venus.rashi, 'Karka');
  assert.equal(chart.planets.Saturn.rashi, 'Karka');
  assert.equal(chart.planets.Rahu.rashi, 'Vrishabha');
  assert.equal(chart.planets.Ketu.rashi, 'Vrishchika');
  assert.ok(Math.abs(chart.lagna.siderealLongitude - 37.75) < 1.0, `Lagna expected ~37.75°, got ${chart.lagna.siderealLongitude}`);
  assert.ok(Math.abs(chart.planets.Sun.siderealLongitude - 117.98) < 0.25);
  assert.ok(Math.abs(chart.planets.Moon.siderealLongitude - 93.98) < 0.25);
});

test('C.2: 1995-08-15 06:30 IST New Delhi Lahiri Reference Chart & Location/Timezone Sensitivity', () => {
  const delhi = AstrologyEngineService.generateKundli({
    name: 'Delhi 1995 Ref',
    birthDate: '1995-08-15',
    birthTime: '06:30 AM',
    birthPlace: 'New Delhi, India',
    latitude: 28.6139,
    longitude: 77.2090,
    timezone: 'Asia/Kolkata',
    ayanamsha: 'LAHIRI',
  });

  // Reference Lahiri positions for 1995-08-15 06:30 IST Delhi:
  // Lagna: Simha (Leo), Sun: Karka (~28°15'), Moon: Meena (Revati ~25°), Mars: Kanya, Jupiter: Vrishchika, Saturn: Kumbha (R)
  assert.equal(delhi.lagna.rashiSanskrit, 'Simha');
  assert.equal(delhi.planets.Sun.rashi, 'Karka');
  assert.equal(delhi.moonDetails.rashiSanskrit, 'Meena');
  assert.equal(delhi.moonDetails.nakshatra, 'Revati');
  assert.equal(delhi.planets.Mars.rashi, 'Kanya');
  assert.equal(delhi.planets.Jupiter.rashi, 'Vrishchika');
  assert.equal(delhi.planets.Saturn.rashi, 'Kumbha');
  assert.equal(delhi.planets.Saturn.isRetrograde, true);

  // Geographic coordinate & timezone sensitivity:
  // 1) New York vs Delhi at same local clock time (10.5 hours apart in UT) shifts both Moon & Lagna degree
  const ny = AstrologyEngineService.generateKundli({
    name: 'NYC Ref',
    birthDate: '1995-08-15',
    birthTime: '06:30 AM',
    birthPlace: 'New York, USA',
    latitude: 40.7128,
    longitude: -74.0060,
    timezone: 'America/New_York',
    ayanamsha: 'LAHIRI',
  });
  assert.notEqual(ny.lagna.siderealLongitude, delhi.lagna.siderealLongitude);
  assert.ok(
    Math.abs(ny.planets.Moon.siderealLongitude - delhi.planets.Moon.siderealLongitude) > 4.0,
    'Moon sidereal longitude must advance >4 deg across 9.5h timezone difference'
  );

  // 2) Same instant (01:00 UTC = 06:30 IST = 02:00 BST London): London has completely different Lagna (Cancer vs Leo)
  const londonSameInstant = AstrologyEngineService.generateKundli({
    name: 'London Same Instant Ref',
    birthDate: '1995-08-15',
    birthTime: '02:00 AM',
    birthPlace: 'London, UK',
    latitude: 51.5074,
    longitude: -0.1278,
    timezone: 'Europe/London',
    ayanamsha: 'LAHIRI',
  });
  assert.notEqual(londonSameInstant.lagna.rashiSanskrit, delhi.lagna.rashiSanskrit);
  assert.equal(londonSameInstant.birthInputMeta.utcInstant, delhi.birthInputMeta.utcInstant);

  // Different Ayanamsha settings produce expected offset deltas (Lahiri > KP > Raman)
  const kp = AstrologyEngineService.generateKundli({
    name: 'Delhi KP',
    birthDate: '1995-08-15',
    birthTime: '06:30 AM',
    birthPlace: 'New Delhi, India',
    latitude: 28.6139,
    longitude: 77.2090,
    timezone: 'Asia/Kolkata',
    ayanamsha: 'KP',
  });
  const raman = AstrologyEngineService.generateKundli({
    name: 'Delhi Raman',
    birthDate: '1995-08-15',
    birthTime: '06:30 AM',
    birthPlace: 'New Delhi, India',
    latitude: 28.6139,
    longitude: 77.2090,
    timezone: 'Asia/Kolkata',
    ayanamsha: 'RAMAN',
  });
  assert.ok(delhi.ayanamshaValue > kp.ayanamshaValue && kp.ayanamshaValue > raman.ayanamshaValue);
});

test('C.3: Free Kundali HTTP API and Paid Consultation Kundali match identically & never default to 12:00', async () => {
  const freeRes = await apiJson(
    '/api/astrology/kundli/generate',
    {
      method: 'POST',
      body: JSON.stringify({
        name: 'Parity Check',
        birth_date: '1995-08-15',
        birth_time: '06:30',
        birth_place: 'New Delhi, India',
        latitude: 28.6139,
        longitude: 77.2090,
        timezone: 'Asia/Kolkata',
        ayanamsha: 'LAHIRI',
      }),
    },
    customerToken
  );
  assert.equal(freeRes.status, 200);

  const paidRes = await apiJson(`/api/consultations/${consultationId}/kundli`, {}, astrologerToken);
  assert.equal(paidRes.status, 200);

  assert.equal(
    paidRes.body.data.lagna,
    `${freeRes.body.data.lagna.rashiEnglish} (${freeRes.body.data.lagna.rashiSanskrit})`
  );
  assert.equal(
    paidRes.body.data.nakshatra,
    `${freeRes.body.data.moonDetails.nakshatra} (Pada ${freeRes.body.data.moonDetails.pada})`
  );
  assert.equal(paidRes.body.data.birthTime24, '06:30');
});
