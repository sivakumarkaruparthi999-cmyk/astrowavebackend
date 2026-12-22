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

// All admin endpoints require authentication and an operational admin/staff role
router.use(authenticate, requireRole(['admin', 'super_admin', 'finance', 'support']));

const adminOnly = requireRole(['admin', 'super_admin']);
const financeAllowed = requireRole(['admin', 'super_admin', 'finance']);

router.get('/stats', AdminController.getDashboardStats);
router.get('/users', validatePagination, AdminController.listUsers);
router.put('/users/:id', adminOnly, validateUuidParam('id'), validateBody(adminUpdateUserSchema), AdminController.updateUserStatus);
router.post('/users/:id/wallet', adminOnly, validateUuidParam('id'), validateBody(adminCreditWalletSchema), AdminController.creditUserWallet);

router.get('/astrologers', validatePagination, AdminController.listAstrologers);
router.delete('/astrologers/:id', adminOnly, validateUuidParam('id'), AdminController.deleteAstrologer);
router.post('/astrologers/clear-test-data', adminOnly, AdminController.clearTestAstrologers);
router.get('/astrologers/:id/earnings', financeAllowed, validateUuidParam('id'), AdminController.getAstrologerEarnings);
router.post('/astrologers/:id/payout', financeAllowed, validateUuidParam('id'), AdminController.markPayoutDone);
router.put('/astrologers/:id/verify', adminOnly, validateUuidParam('id'), validateBody(adminVerifyAstrologerSchema), AdminController.verifyAstrologer);

// Financial, Recharge GST, Bank Verification, Withdrawal & Muhurat Monitoring (Module 7)
router.get('/recharges', financeAllowed, validatePagination, AdminController.listRecharges);
router.get('/transactions', financeAllowed, validatePagination, AdminController.listRecharges);
router.post('/payments/:id/reconcile', financeAllowed, AdminController.reconcilePayment);
router.post('/payments/:id/refund', financeAllowed, AdminController.refundPayment);
router.get('/consultations', validatePagination, AdminController.listConsultations);
router.get('/muhurat/services', AdminController.listMuhuratServices);
router.put('/muhurat/services/:id', adminOnly, validateUuidParam('id'), AdminController.updateMuhuratService);
router.get('/muhurat/bookings', AdminController.listMuhuratBookings);
router.get('/muhurat/bookings/:id/history', validateUuidParam('id'), AdminController.getMuhuratBookingHistory);
router.put('/muhurat/bookings/:id', validateUuidParam('id'), AdminController.updateMuhuratBooking);
router.get('/bank-accounts', financeAllowed, AdminController.listBankAccounts);
router.put('/bank-accounts/:id/verify', financeAllowed, validateUuidParam('id'), AdminController.verifyBankAccount);
router.get('/payouts', financeAllowed, AdminController.listPayoutRequests);
router.post('/payouts/:id/process', financeAllowed, validateUuidParam('id'), AdminController.processPayoutRequest);

router.get('/settings', AdminController.getSettings);
router.put('/settings', adminOnly, AdminController.updateSettings);

router.get('/audit-logs', adminOnly, validatePagination, AdminController.listAuditLogs);
router.get('/notifications', AdminController.getAdminNotifications);
router.post('/notifications/broadcast', adminOnly, AdminController.broadcastNotification);

export default router;
