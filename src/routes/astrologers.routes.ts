import { Router } from 'express';
import { AstrologersController } from '../controllers/astrologers.controller.js';
import { authenticate, requireRole } from '../middleware/auth.middleware.js';
import { validateUuidParam, validatePagination } from '../middleware/validation.middleware.js';

const router = Router();

router.get('/', validatePagination, AstrologersController.list);
router.put('/status', authenticate, requireRole(['astrologer']), AstrologersController.updateStatus);
router.post('/heartbeat', authenticate, requireRole(['astrologer']), AstrologersController.heartbeat);
router.get('/me/earnings', authenticate, requireRole(['astrologer']), AstrologersController.getEarnings);
router.post('/documents', authenticate, requireRole(['astrologer']), AstrologersController.uploadDocument);
router.get('/:id', validateUuidParam('id'), AstrologersController.getById);

export default router;
