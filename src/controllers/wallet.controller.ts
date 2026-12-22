import { Request, Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { WalletService } from '../services/wallet.service.js';
import { getConfiguredRechargePackageList, getPlatformBillingConfig } from '../services/platform-config.service.js';
import { WALLET_RECHARGE_GST_PERCENT } from '../utils/gst.js';

export class WalletController {
  static async getPackages(_req: Request, res: Response): Promise<void> {
    const [packages, config] = await Promise.all([
      getConfiguredRechargePackageList(),
      getPlatformBillingConfig(),
    ]);
    res.status(200).json({
      success: true,
      gstRatePercent: WALLET_RECHARGE_GST_PERCENT,
      pricingConvention: 'tax_exclusive_base',
      data: packages,
      config: {
        lowBalanceWarningSeconds: config.lowBalanceWarningSeconds,
        rechargeTriggerSeconds: config.rechargeTriggerSeconds,
        paymentGraceSeconds: config.paymentGraceSeconds,
        minConsultationMinutes: config.minConsultationMinutes,
      },
    });
  }

  static async getWallet(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }
      const wallet = await WalletService.getWallet(userId);
      res.status(200).json({ success: true, data: wallet });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async getTransactions(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }
      const limit = parseInt(req.query.limit as string, 10) || 50;
      const offset = parseInt(req.query.offset as string, 10) || 0;

      const transactions = await WalletService.getTransactions(userId, limit, offset);
      res.status(200).json({ success: true, data: transactions });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }
}
