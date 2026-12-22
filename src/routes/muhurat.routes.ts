import { Router } from 'express';
import { MuhuratController } from '../controllers/muhurat.controller.js';
import { authenticate, requireRole } from '../middleware/auth.middleware.js';
import { validatePagination, validateUuidParam } from '../middleware/validation.middleware.js';

const router = Router();

router.get('/services', MuhuratController.listServices);
router.get('/astrologers', MuhuratController.listAvailableAstrologers);
router.post('/calculate', MuhuratController.calculate);
router.post('/order', authenticate, MuhuratController.createOrder);
router.post('/orders', authenticate, MuhuratController.createOrder);
router.post('/orders/:id/consultation/start', authenticate, validateUuidParam('id'), MuhuratController.startIncludedConsultation);
router.get('/orders', authenticate, validatePagination, MuhuratController.listOrders);
router.get('/my-orders', authenticate, validatePagination, MuhuratController.listOrders);
router.get(
  '/astrologer-orders',
  authenticate,
  requireRole(['astrologer', 'pandit', 'vendor', 'admin', 'super_admin']),
  MuhuratController.listAstrologerOrders
);
router.post(
  '/astrologer-orders/:id/respond',
  authenticate,
  validateUuidParam('id'),
  requireRole(['astrologer', 'pandit', 'vendor', 'admin', 'super_admin']),
  MuhuratController.respondToOrder
);
router.post(
  '/astrologer-orders/:id/submit-details',
  authenticate,
  validateUuidParam('id'),
  requireRole(['astrologer', 'pandit', 'vendor', 'admin', 'super_admin']),
  MuhuratController.submitDetails
);

export default router;
