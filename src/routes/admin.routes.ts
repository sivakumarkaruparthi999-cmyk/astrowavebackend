import { Router } from 'express';
import { AdminController } from '../controllers/admin.controller.js';
import { authenticate, requireRole } from '../middleware/auth.middleware.js';
import {
  validateBody,
  validateUuidParam,
  validatePagination,
  adminUpdateUserSchema,
  adminVerifyAstrologerSchema,
  adminCreditWalletSchema,
} from '../middleware/validation.middleware.js';

const router = Router();

// Protect all admin routes with authentication and admin/super_admin role
router.use(authenticate, requireRole(['admin', 'super_admin']));

router.get('/stats', AdminController.getDashboardStats);
router.get('/users', validatePagination, AdminController.listUsers);
router.put('/users/:id', validateUuidParam('id'), validateBody(adminUpdateUserSchema), AdminController.updateUserStatus);
router.post('/users/:id/wallet', validateUuidParam('id'), validateBody(adminCreditWalletSchema), AdminController.creditUserWallet);
router.get('/astrologers', validatePagination, AdminController.listAstrologers);
router.delete('/astrologers/:id', validateUuidParam('id'), AdminController.deleteAstrologer);
router.post('/astrologers/clear-test-data', AdminController.clearTestAstrologers);
router.get('/astrologers/:id/earnings', validateUuidParam('id'), AdminController.getAstrologerEarnings);
router.post('/astrologers/:id/payout', validateUuidParam('id'), AdminController.markPayoutDone);
router.put('/astrologers/:id/verify', validateUuidParam('id'), validateBody(adminVerifyAstrologerSchema), AdminController.verifyAstrologer);
router.get('/audit-logs', validatePagination, AdminController.listAuditLogs);
router.get('/notifications', AdminController.getAdminNotifications);
router.post('/notifications/broadcast', AdminController.broadcastNotification);

export default router;
