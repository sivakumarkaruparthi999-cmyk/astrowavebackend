import { Router } from 'express';
import { MuhuratController } from '../controllers/muhurat.controller.js';
import { authenticate, requireRole } from '../middleware/auth.middleware.js';
import { validatePagination } from '../middleware/validation.middleware.js';

const router = Router();

router.get('/services', MuhuratController.listServices);
router.post('/calculate', MuhuratController.calculate);
router.post('/order', authenticate, MuhuratController.createOrder);
router.post('/orders', authenticate, MuhuratController.createOrder);
router.get('/orders', authenticate, validatePagination, MuhuratController.listOrders);
router.get('/my-orders', authenticate, validatePagination, MuhuratController.listOrders);
router.get(
  '/astrologer-orders',
  authenticate,
  requireRole(['astrologer', 'pandit', 'vendor', 'admin', 'super_admin']),
  MuhuratController.listAstrologerOrders
);

export default router;
