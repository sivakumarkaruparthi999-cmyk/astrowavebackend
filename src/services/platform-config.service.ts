import { queryPostgresSingle } from '../config/db.js';
import { calculateWalletRechargeBreakdown } from '../utils/gst.js';

export interface PlatformBillingConfig {
  lowBalanceWarningSeconds: number;
  rechargeTriggerSeconds: number;
  paymentGraceSeconds: number;
  minConsultationMinutes: number;
  rechargePackages: number[];
  defaultChatRate: number;
  defaultCallRate: number;
}

export const DEFAULT_PLATFORM_CONFIG: PlatformBillingConfig = {
  lowBalanceWarningSeconds: 120,
  rechargeTriggerSeconds: 60,
  paymentGraceSeconds: 120,
  minConsultationMinutes: 1,
  rechargePackages: [100, 200, 300, 500, 1000],
  defaultChatRate: 20,
  defaultCallRate: 25,
};

let cachedConfig: { value: PlatformBillingConfig; expiresAt: number } | null = null;

function sanitizePackages(raw: any): number[] {
  if (!Array.isArray(raw)) return [...DEFAULT_PLATFORM_CONFIG.rechargePackages];
  const nums = raw
    .map((v) => Math.round(Number(v)))
    .filter((n) => Number.isFinite(n) && n >= 10 && n <= 100000);
  const unique = Array.from(new Set(nums)).sort((a, b) => a - b);
  return unique.length > 0 ? unique : [...DEFAULT_PLATFORM_CONFIG.rechargePackages];
}

export function invalidatePlatformConfigCache(): void {
  cachedConfig = null;
}

export async function getPlatformBillingConfig(bypassCache = false): Promise<PlatformBillingConfig> {
  if (!bypassCache && cachedConfig && Date.now() < cachedConfig.expiresAt) {
    return cachedConfig.value;
  }

  try {
    const row = await queryPostgresSingle(
      `SELECT low_balance_warning_seconds, recharge_trigger_seconds, payment_grace_seconds,
              min_consultation_minutes, recharge_packages, default_chat_rate, default_call_rate
       FROM platform_settings
       WHERE key = 'default'
       LIMIT 1`
    );

    if (!row) {
      cachedConfig = { value: { ...DEFAULT_PLATFORM_CONFIG }, expiresAt: Date.now() + 15000 };
      return cachedConfig.value;
    }

    const parsed: PlatformBillingConfig = {
      lowBalanceWarningSeconds: Math.max(15, Number(row.low_balance_warning_seconds || 120)),
      rechargeTriggerSeconds: Math.max(10, Number(row.recharge_trigger_seconds || 60)),
      paymentGraceSeconds: Math.max(30, Number(row.payment_grace_seconds || 120)),
      minConsultationMinutes: Math.max(1, Number(row.min_consultation_minutes || 1)),
      rechargePackages: sanitizePackages(row.recharge_packages),
      defaultChatRate: Math.max(1, Number(row.default_chat_rate || 20)),
      defaultCallRate: Math.max(1, Number(row.default_call_rate || 25)),
    };

    cachedConfig = { value: parsed, expiresAt: Date.now() + 15000 };
    return parsed;
  } catch {
    return { ...DEFAULT_PLATFORM_CONFIG };
  }
}

export async function updatePlatformBillingConfig(
  updates: Partial<{
    lowBalanceWarningSeconds: number;
    rechargeTriggerSeconds: number;
    paymentGraceSeconds: number;
    minConsultationMinutes: number;
    rechargePackages: number[];
    defaultChatRate: number;
    defaultCallRate: number;
  }>,
  updatedBy?: string
): Promise<PlatformBillingConfig> {
  const current = await getPlatformBillingConfig(true);

  const nextWarning =
    updates.lowBalanceWarningSeconds !== undefined
      ? Math.max(15, Math.min(1800, Math.round(Number(updates.lowBalanceWarningSeconds))))
      : current.lowBalanceWarningSeconds;
  const nextTrigger =
    updates.rechargeTriggerSeconds !== undefined
      ? Math.max(10, Math.min(nextWarning, Math.round(Number(updates.rechargeTriggerSeconds))))
      : Math.min(current.rechargeTriggerSeconds, nextWarning);
  const nextGrace =
    updates.paymentGraceSeconds !== undefined
      ? Math.max(30, Math.min(600, Math.round(Number(updates.paymentGraceSeconds))))
      : current.paymentGraceSeconds;
  const nextMinMins =
    updates.minConsultationMinutes !== undefined
      ? Math.max(1, Math.min(60, Math.round(Number(updates.minConsultationMinutes))))
      : current.minConsultationMinutes;
  const nextPackages =
    updates.rechargePackages !== undefined
      ? sanitizePackages(updates.rechargePackages)
      : current.rechargePackages;
  const nextChatRate =
    updates.defaultChatRate !== undefined
      ? Math.max(1, Math.min(1000, Number(updates.defaultChatRate)))
      : current.defaultChatRate;
  const nextCallRate =
    updates.defaultCallRate !== undefined
      ? Math.max(1, Math.min(1000, Number(updates.defaultCallRate)))
      : current.defaultCallRate;

  await queryPostgresSingle(
    `INSERT INTO platform_settings (
       key, low_balance_warning_seconds, recharge_trigger_seconds, payment_grace_seconds,
       min_consultation_minutes, recharge_packages, default_chat_rate, default_call_rate,
       updated_by, updated_at
     )
     VALUES ('default', $1, $2, $3, $4, $5::jsonb, $6, $7, $8::uuid, NOW())
     ON CONFLICT (key) DO UPDATE SET
       low_balance_warning_seconds = EXCLUDED.low_balance_warning_seconds,
       recharge_trigger_seconds = EXCLUDED.recharge_trigger_seconds,
       payment_grace_seconds = EXCLUDED.payment_grace_seconds,
       min_consultation_minutes = EXCLUDED.min_consultation_minutes,
       recharge_packages = EXCLUDED.recharge_packages,
       default_chat_rate = EXCLUDED.default_chat_rate,
       default_call_rate = EXCLUDED.default_call_rate,
       updated_by = EXCLUDED.updated_by,
       updated_at = NOW()
     RETURNING *`,
    [
      nextWarning,
      nextTrigger,
      nextGrace,
      nextMinMins,
      JSON.stringify(nextPackages),
      nextChatRate,
      nextCallRate,
      updatedBy || null,
    ]
  );

  invalidatePlatformConfigCache();
  return getPlatformBillingConfig(true);
}

export async function getConfiguredRechargePackageList() {
  const cfg = await getPlatformBillingConfig();
  return cfg.rechargePackages.map((amt) => {
    const b = calculateWalletRechargeBreakdown(amt);
    return {
      id: `pack_${amt}`,
      label: `₹${amt.toLocaleString('en-IN')}`,
      baseAmount: b.baseAmount,
      gstRatePercent: b.gstRatePercent,
      gstAmount: b.gstAmount,
      totalAmount: b.totalAmount,
      popular: amt === 500 || (cfg.rechargePackages.length > 0 && amt === cfg.rechargePackages[Math.min(3, cfg.rechargePackages.length - 1)]),
    };
  });
}
