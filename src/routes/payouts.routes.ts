import { Router } from 'express';
import { PayoutsController } from '../controllers/payouts.controller.js';
import { authenticate, requireRole } from '../middleware/auth.middleware.js';
import { validateUuidParam } from '../middleware/validation.middleware.js';

const router = Router();

router.post(
  '/request',
  authenticate,
  requireRole(['astrologer', 'pandit', 'vendor']),
  PayoutsController.requestPayout
);
router.get(
  '/accounts',
  authenticate,
  requireRole(['astrologer', 'pandit', 'vendor', 'admin', 'super_admin', 'finance']),
  PayoutsController.listAccounts
);
router.post(
  '/accounts',
  authenticate,
  requireRole(['astrologer', 'pandit', 'vendor']),
  PayoutsController.addAccount
);
router.post(
  '/accounts/:id/verify',
  authenticate,
  requireRole(['astrologer', 'pandit', 'vendor']),
  validateUuidParam('id'),
  PayoutsController.retryVerifyAccount
);
router.post(
  '/process',
  authenticate,
  requireRole(['admin', 'super_admin', 'finance']),
  PayoutsController.processPayout
);

export default router;
