import { calculateWalletRechargeBreakdown, WALLET_RECHARGE_GST_RATE } from '../utils/gst.js';

export interface RechargePackage {
  id: string;
  label: string;
  baseAmount: number;
  gstRatePercent: number;
  gstAmount: number;
  totalAmount: number;
  popular?: boolean;
}

export const PREDEFINED_RECHARGE_BASE_AMOUNTS = [100, 200, 300, 500, 1000] as const;

export const RECHARGE_PACKAGES: RechargePackage[] = PREDEFINED_RECHARGE_BASE_AMOUNTS.map((amt) => {
  const b = calculateWalletRechargeBreakdown(amt);
  return {
    id: `pack_${amt}`,
    label: `₹${amt.toLocaleString('en-IN')}`,
    baseAmount: b.baseAmount,
    gstRatePercent: b.gstRatePercent,
    gstAmount: b.gstAmount,
    totalAmount: b.totalAmount,
    popular: amt === 500,
  };
});

const PACKAGE_BY_TOTAL_INR = new Map<number, RechargePackage>(
  RECHARGE_PACKAGES.map((pkg) => [pkg.totalAmount, pkg])
);

export function getRechargePackageById(packageId?: string | null): RechargePackage | null {
  if (!packageId) return null;
  const clean = String(packageId).trim().toLowerCase();
  const preset = RECHARGE_PACKAGES.find((p) => p.id === clean || String(p.baseAmount) === clean);
  if (preset) return preset;

  // Support custom admin-configured recharge package tiers like pack_250 or pack_2000
  const m = clean.match(/^pack_(\d+)$/);
  if (m) {
    const amt = Number(m[1]);
    if (Number.isFinite(amt) && amt >= 10 && amt <= 100000) {
      const b = calculateWalletRechargeBreakdown(amt);
      return {
        id: `pack_${amt}`,
        label: `₹${amt.toLocaleString('en-IN')}`,
        baseAmount: b.baseAmount,
        gstRatePercent: b.gstRatePercent,
        gstAmount: b.gstAmount,
        totalAmount: b.totalAmount,
        popular: amt === 500,
      };
    }
  }
  return null;
}

/**
 * Resolves authoritative wallet recharge breakdown while preventing GST double-taxation:
 * - If packageId is provided, uses the authoritative backend package base amount and applies 18% GST once.
 * - If taxInclusive is true OR an unspecified caller submits an already GST-inclusive package total
 *   (₹118, ₹236, ₹354, ₹590, ₹1180), extracts base = total / 1.18 and gst = total - base without taxing twice.
 * - Otherwise treats amountInr as base wallet credit (excluding GST) and computes 18% GST once.
 */
export function resolveWalletRechargePricing(params: {
  packageId?: string | null;
  amountInr?: number | null;
  taxInclusive?: boolean;
}): {
  packageId: string | null;
  baseAmount: number;
  gstAmount: number;
  totalAmount: number;
  taxInclusiveExtracted: boolean;
} {
  const pkg = getRechargePackageById(params.packageId);
  if (pkg) {
    return {
      packageId: pkg.id,
      baseAmount: pkg.baseAmount,
      gstAmount: pkg.gstAmount,
      totalAmount: pkg.totalAmount,
      taxInclusiveExtracted: false,
    };
  }

  const raw = Number(params.amountInr || 0);
  if (!Number.isFinite(raw) || raw <= 0) {
    throw new Error('Valid numeric recharge amount is required');
  }

  const cleanAmount = Math.round(raw * 100) / 100;
  const matchedInclusivePkg =
    params.taxInclusive !== false ? PACKAGE_BY_TOTAL_INR.get(cleanAmount) : undefined;
  if (matchedInclusivePkg) {
    return {
      packageId: matchedInclusivePkg.id,
      baseAmount: matchedInclusivePkg.baseAmount,
      gstAmount: matchedInclusivePkg.gstAmount,
      totalAmount: matchedInclusivePkg.totalAmount,
      taxInclusiveExtracted: true,
    };
  }

  if (params.taxInclusive) {
    const cleanTotal = cleanAmount;
    const extractedBase = Math.round((cleanTotal / (1 + WALLET_RECHARGE_GST_RATE)) * 100) / 100;
    const extractedGst = Math.round((cleanTotal - extractedBase) * 100) / 100;
    return {
      packageId: null,
      baseAmount: extractedBase,
      gstAmount: extractedGst,
      totalAmount: cleanTotal,
      taxInclusiveExtracted: true,
    };
  }

  const breakdown = calculateWalletRechargeBreakdown(cleanAmount);
  const matchingPkg = RECHARGE_PACKAGES.find((p) => p.baseAmount === breakdown.baseAmount);
  return {
    packageId: matchingPkg?.id || null,
    baseAmount: breakdown.baseAmount,
    gstAmount: breakdown.gstAmount,
    totalAmount: breakdown.totalAmount,
    taxInclusiveExtracted: false,
  };
}
