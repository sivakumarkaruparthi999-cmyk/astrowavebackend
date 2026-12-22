import { Request, Response } from 'express';
import { queryPostgres, queryPostgresSingle } from '../config/db.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { AstrologyEngineService } from '../services/astrology.service.js';
import { PaymentsService } from '../services/payments.service.js';
import { normalizeBirthTime24h } from '../utils/birth-time.js';
import { getSocketServer } from '../websocket/socket.server.js';
import {
  computeMuhuratRevenueSplit,
  MUHURAT_INCLUDED_DURATION_SECONDS,
  MuhuratWorkflowService,
} from '../services/muhurat-workflow.service.js';

export class MuhuratController {
  static async listServices(_req: Request, res: Response): Promise<void> {
    try {
      const services = await queryPostgres(
        `SELECT id, slug, name, telugu_name, description, fixed_price, icon, display_order
         FROM muhurat_services
         WHERE is_active = true
         ORDER BY display_order ASC, name ASC`
      );
      res.status(200).json({
        success: true,
        data: (services || []).map((s: any) => ({
          ...s,
          fixed_price: Number(s.fixed_price),
        })),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async calculate(req: Request, res: Response): Promise<void> {
    try {
      const { date, latitude = 28.6139, longitude = 77.2090 } = req.body;
      const dateStr = date || new Date().toISOString().split('T')[0];

      if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date)))) {
        res.status(400).json({ success: false, error: 'Invalid date format. Expected YYYY-MM-DD.' });
        return;
      }

      const latNum = Number(latitude);
      const lonNum = Number(longitude);
      if (isNaN(latNum) || latNum < -90 || latNum > 90 || isNaN(lonNum) || lonNum < -180 || lonNum > 180) {
        res.status(400).json({ success: false, error: 'Invalid coordinates. Latitude must be -90..90 and Longitude -180..180.' });
        return;
      }

      const result = AstrologyEngineService.calculateMuhurat(dateStr, latNum, lonNum);
      res.status(200).json({ success: true, data: result });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async createOrder(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      const {
        serviceId,
        eventType,
        eventName,
        startDate,
        endDate,
        requestedTime,
        astrologerId,
        place,
        latitude,
        longitude,
        timezone,
        notes,
        customerName,
        customerPhone,
        customerEmail,
        birthDate,
        birthTime,
        birthPlace,
        details,
        initiatePayment = true,
      } = req.body || {};

      if ((!serviceId && !eventType) || !startDate) {
        res.status(400).json({ success: false, error: 'Service type and preferred event date are required' });
        return;
      }

      const effectiveEndDate = endDate || startDate;
      if (
        typeof startDate !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(startDate) ||
        isNaN(Date.parse(startDate)) ||
        typeof effectiveEndDate !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(effectiveEndDate) ||
        isNaN(Date.parse(effectiveEndDate))
      ) {
        res.status(400).json({ success: false, error: 'Invalid event date format. Expected YYYY-MM-DD.' });
        return;
      }

      const latNum = latitude !== undefined ? Number(latitude) : 28.6139;
      const lonNum = longitude !== undefined ? Number(longitude) : 77.2090;
      if (isNaN(latNum) || latNum < -90 || latNum > 90 || isNaN(lonNum) || lonNum < -180 || lonNum > 180) {
        res.status(400).json({ success: false, error: 'Invalid coordinates' });
        return;
      }

      // Explicitly block Marriage Muhurat from new customer bookings while preserving historical records
      const normalizedTypeCheck = String(eventType || eventName || '').trim().toLowerCase();
      if (normalizedTypeCheck === 'marriage' || normalizedTypeCheck.includes('marriage muhurat') || normalizedTypeCheck.includes('vivaha')) {
        res.status(400).json({
          success: false,
          code: 'SERVICE_DISCONTINUED',
          error: 'Marriage Muhurat is no longer available for new bookings.',
        });
        return;
      }

      // Authoritative pricing lookup strictly from PostgreSQL muhurat_services catalog (ignores any client price)
      const serviceRow = await queryPostgresSingle<{
        id: string;
        slug: string;
        name: string;
        telugu_name: string;
        fixed_price: number;
      }>(
        `SELECT id, slug, name, telugu_name, fixed_price
         FROM muhurat_services
         WHERE is_active = true
           AND slug != 'marriage'
           AND (
             ($1::text IS NOT NULL AND id::text = $1)
             OR LOWER(slug) = LOWER($2)
             OR LOWER(name) = LOWER($2)
           )
         LIMIT 1`,
        [serviceId || null, String(eventType || eventName || '').trim()]
      );

      if (!serviceRow) {
        res.status(400).json({
          success: false,
          error: 'Selected Muhurat service was not found in authoritative pricing catalog',
        });
        return;
      }

      const authoritativePrice = Number(serviceRow.fixed_price);
      const split = computeMuhuratRevenueSplit(authoritativePrice);
      let normalizedBirthTime: string | null = null;
      if (birthTime) {
        normalizedBirthTime = normalizeBirthTime24h(birthTime, true);
        if (!normalizedBirthTime) {
          res.status(400).json({ success: false, error: 'Invalid birth time format' });
          return;
        }
      }

      const userProfile = await queryPostgresSingle<{
        full_name: string | null;
        phone: string | null;
        email: string | null;
      }>(
        `SELECT p.full_name, u.phone, u.email
         FROM users u
         LEFT JOIN profiles p ON p.id = u.id
         WHERE u.id = $1`,
        [userId]
      );

      let resolvedAstrologerId: string | null = null;
      if (astrologerId && typeof astrologerId === 'string' && astrologerId.trim()) {
        const selectedAstro = await queryPostgresSingle<{ id: string }>(
          `SELECT u.id
           FROM users u
           JOIN astrologer_profiles ap ON ap.id = u.id
           WHERE u.id::text = $1
             AND u.role = 'astrologer'
             AND u.status = 'active'
             AND (
               ap.is_verified = true
               OR LOWER(COALESCE(ap.verification_status::text, '')) IN ('approved', 'verified')
               OR u.is_verified = true
             )
           LIMIT 1`,
          [astrologerId.trim()]
        );
        if (!selectedAstro) {
          res.status(400).json({ success: false, error: 'Selected astrologer is unavailable or not verified' });
          return;
        }
        resolvedAstrologerId = selectedAstro.id;
      }

      const cleanRequestedTime = requestedTime ? String(requestedTime).trim() : null;
      const assignmentMode = resolvedAstrologerId ? 'CUSTOMER_SELECTED' : 'UNASSIGNED';

      const order = await queryPostgresSingle(
        `INSERT INTO muhurat_orders (
           user_id, service_id, event_type, event_name, telugu_name,
           start_date, end_date, requested_time, place, latitude, longitude, timezone, notes,
           amount, vendor_commission, platform_commission,
           status, payment_status, astrologer_id, assignment_mode,
           assigned_by, assigned_at,
           customer_name, customer_phone, customer_email,
           birth_date, birth_time, birth_place, details
         )
         VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, $10, $11, $12, $13,
           $14, $15, $16,
           'PAYMENT_PENDING', 'pending', $17, $18,
           CASE WHEN $17::uuid IS NOT NULL THEN $1::uuid ELSE NULL END,
           CASE WHEN $17::uuid IS NOT NULL THEN NOW() ELSE NULL END,
           $19, $20, $21,
           $22, $23, $24, $25::jsonb
         )
         RETURNING *`,
        [
          userId,
          serviceRow.id,
          serviceRow.slug,
          serviceRow.name,
          serviceRow.telugu_name,
          startDate,
          effectiveEndDate,
          cleanRequestedTime,
          String(place || '').trim(),
          latNum,
          lonNum,
          timezone || 'Asia/Kolkata',
          String(notes || '').trim(),
          authoritativePrice,
          split.vendorCommission,
          split.platformCommission,
          resolvedAstrologerId,
          assignmentMode,
          String(customerName || userProfile?.full_name || '').trim() || null,
          String(customerPhone || userProfile?.phone || '').trim() || null,
          String(customerEmail || userProfile?.email || '').trim() || null,
          birthDate && /^\d{4}-\d{2}-\d{2}$/.test(birthDate) ? birthDate : null,
          normalizedBirthTime,
          birthPlace ? String(birthPlace).trim() : null,
          JSON.stringify(details && typeof details === 'object' ? details : {}),
        ]
      );

      if (order?.id) {
        await queryPostgres(
          `INSERT INTO muhurat_booking_history (
             order_id, previous_status, new_status, actor_id, actor_role, new_astrologer_id, notes
           )
           VALUES ($1, NULL, 'PAYMENT_PENDING', $2, 'customer', $3, $4)`,
          [
            order.id,
            userId,
            resolvedAstrologerId,
            resolvedAstrologerId ? 'Booking created with customer-selected astrologer' : 'Booking created awaiting payment',
          ]
        ).catch(() => {});
      }

      let paymentOrder: any = null;
      if (initiatePayment !== false && order?.id) {
        paymentOrder = await PaymentsService.createOrder({
          userId,
          amount: authoritativePrice,
          currency: 'INR',
          purpose: 'muhurat_booking',
          muhuratOrderId: order.id,
          description: `${serviceRow.name} (${serviceRow.telugu_name})`,
        });
      }

      res.status(201).json({
        success: true,
        message: 'Muhurat booking initialized. Complete payment to confirm.',
        data: {
          ...order,
          amount: Number(order.amount),
          paymentOrder,
        },
        paymentOrder,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listOrders(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string, 10) || 50));
      const offset = Math.max(0, parseInt(req.query.offset as string, 10) || 0);

      const orders = await queryPostgres(
        `SELECT mo.*,
                ms.name AS service_name,
                ms.telugu_name AS service_telugu_name,
                ms.fixed_price AS service_fixed_price,
                ms.icon AS service_icon,
                ap.display_name AS astrologer_name,
                ap.experience_years AS astrologer_experience,
                ap.rating AS astrologer_rating,
                astro_p.avatar_url AS astrologer_avatar,
                c.state AS linked_consultation_state,
                COALESCE(c.included_duration_seconds, 300) AS included_duration_seconds,
                COALESCE(c.consumed_duration_seconds, mo.consultation_duration_seconds, 0) AS consumed_duration_seconds
         FROM muhurat_orders mo
         LEFT JOIN muhurat_services ms ON ms.id = mo.service_id OR ms.slug = mo.event_type
         LEFT JOIN astrologer_profiles ap ON ap.id = mo.astrologer_id
         LEFT JOIN profiles astro_p ON astro_p.id = mo.astrologer_id
         LEFT JOIN consultations c ON c.id = mo.consultation_id
         WHERE mo.user_id = $1
         ORDER BY mo.created_at DESC
         LIMIT $2 OFFSET $3`,
        [userId, limit, offset]
      );
      res.status(200).json({
        success: true,
        data: (orders || []).map((o: any) => {
          const includedSecs = Number(o.included_duration_seconds || MUHURAT_INCLUDED_DURATION_SECONDS);
          const usedSecs = Math.min(includedSecs, Math.max(0, Number(o.consumed_duration_seconds || 0)));
          return {
            ...o,
            amount: Number(o.amount),
            vendor_commission: Number(o.vendor_commission || 0),
            platform_commission: Number(o.platform_commission || 0),
            included_duration_seconds: includedSecs,
            consumed_duration_seconds: usedSecs,
            remaining_included_seconds: Math.max(0, includedSecs - usedSecs),
            telugu_name: o.telugu_name || o.service_telugu_name || null,
          };
        }),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listAvailableAstrologers(_req: Request, res: Response): Promise<void> {
    try {
      const rows = await queryPostgres(
        `SELECT u.id, ap.display_name, p.avatar_url, ap.experience_years,
                ap.specializations, ap.languages, ap.rating, ap.total_reviews,
                ap.is_online, ap.is_busy, ap.availability_state, ap.is_muhurat_eligible
         FROM users u
         JOIN astrologer_profiles ap ON ap.id = u.id
         LEFT JOIN profiles p ON p.id = u.id
         WHERE u.role = 'astrologer'
           AND u.status = 'active'
           AND (
             ap.is_verified = true
             OR LOWER(COALESCE(ap.verification_status::text, '')) IN ('approved', 'verified')
             OR u.is_verified = true
           )
         ORDER BY ap.is_muhurat_eligible DESC, ap.is_online DESC, ap.rating DESC, ap.experience_years DESC`
      );
      res.status(200).json({
        success: true,
        data: (rows || []).map((a: any) => ({
          ...a,
          experience_years: Number(a.experience_years || 0),
          rating: Number(a.rating || 5.0),
          total_reviews: Number(a.total_reviews || 0),
          languages: Array.isArray(a.languages) ? a.languages : [],
          specializations: Array.isArray(a.specializations) ? a.specializations : [],
          availability_state: a.is_busy ? 'BUSY' : a.is_online ? 'ONLINE' : (a.availability_state || 'OFFLINE'),
        })),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listAstrologerOrders(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const astrologerId = req.user?.userId;
      if (!astrologerId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      // Strict vendor isolation: an astrologer must only see paid Muhurat bookings explicitly assigned to them
      const orders = await queryPostgres(
        `SELECT mo.*,
                ms.name AS service_name,
                ms.telugu_name AS service_telugu_name,
                ms.icon AS service_icon,
                COALESCE(mo.customer_name, p.full_name) AS customer_display_name,
                COALESCE(mo.customer_phone, u.phone) AS customer_contact_phone,
                c.state AS linked_consultation_state,
                COALESCE(c.included_duration_seconds, 300) AS included_duration_seconds,
                COALESCE(c.consumed_duration_seconds, mo.consultation_duration_seconds, 0) AS consumed_duration_seconds
         FROM muhurat_orders mo
         LEFT JOIN muhurat_services ms ON ms.id = mo.service_id OR ms.slug = mo.event_type
         LEFT JOIN users u ON u.id = mo.user_id
         LEFT JOIN profiles p ON p.id = mo.user_id
         LEFT JOIN consultations c ON c.id = mo.consultation_id
         WHERE mo.payment_status = 'paid'
           AND mo.astrologer_id = $1
         ORDER BY mo.created_at DESC
         LIMIT 100`,
        [astrologerId]
      );

      res.status(200).json({
        success: true,
        data: (orders || []).map((o: any) => {
          const split = computeMuhuratRevenueSplit(Number(o.amount));
          const includedSecs = Number(o.included_duration_seconds || MUHURAT_INCLUDED_DURATION_SECONDS);
          const usedSecs = Math.min(includedSecs, Math.max(0, Number(o.consumed_duration_seconds || 0)));
          return {
            ...o,
            amount: Number(o.amount),
            vendor_commission: Number(o.vendor_commission || split.vendorCommission),
            platform_commission: Number(o.platform_commission || split.platformCommission),
            included_duration_seconds: includedSecs,
            consumed_duration_seconds: usedSecs,
            remaining_included_seconds: Math.max(0, includedSecs - usedSecs),
            telugu_name: o.telugu_name || o.service_telugu_name || null,
          };
        }),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async respondToOrder(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const astrologerId = req.user?.userId;
      const role = req.user?.role;
      const { id } = req.params;
      const { action, reason, note } = req.body || {};

      if (!astrologerId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      const order = await queryPostgresSingle('SELECT * FROM muhurat_orders WHERE id = $1', [id]);
      if (!order) {
        res.status(404).json({ success: false, error: 'Muhurat booking not found' });
        return;
      }

      const isAdmin = role === 'admin' || role === 'super_admin';
      if (order.astrologer_id !== astrologerId && !isAdmin) {
        res.status(403).json({ success: false, error: 'Forbidden: This Muhurat booking is not assigned to you' });
        return;
      }

      if (order.payment_status !== 'paid') {
        res.status(400).json({ success: false, error: 'Cannot respond to an unpaid booking' });
        return;
      }

      const upperAction = String(action || '').trim().toUpperCase();
      const currentStatus = String(order.status || '').toUpperCase();
      let nextStatus = '';

      if (upperAction === 'ACCEPT') {
        if (!['ASSIGNED', 'CONFIRMED'].includes(currentStatus)) {
          res.status(400).json({ success: false, error: `Cannot accept booking in status ${order.status}` });
          return;
        }
        nextStatus = 'ACCEPTED';
      } else if (upperAction === 'REJECT') {
        if (!['ASSIGNED', 'CONFIRMED', 'ACCEPTED'].includes(currentStatus)) {
          res.status(400).json({ success: false, error: `Cannot reject booking in status ${order.status}` });
          return;
        }
        nextStatus = 'REJECTED';
      } else if (upperAction === 'START') {
        if (currentStatus !== 'ACCEPTED') {
          res.status(400).json({ success: false, error: `Booking must be ACCEPTED before starting (current: ${order.status})` });
          return;
        }
        nextStatus = 'IN_PROGRESS';
      } else if (upperAction === 'COMPLETE') {
        if (!['ACCEPTED', 'IN_PROGRESS'].includes(currentStatus)) {
          res.status(400).json({ success: false, error: `Booking must be ACCEPTED or IN_PROGRESS to complete (current: ${order.status})` });
          return;
        }
        nextStatus = 'COMPLETED';
      } else {
        res.status(400).json({ success: false, error: 'Invalid action. Use ACCEPT, REJECT, START, or COMPLETE.' });
        return;
      }

      const cleanNote = String(reason || note || '').trim() || null;
      const updated = await queryPostgresSingle(
        `UPDATE muhurat_orders
         SET status = $1::text,
             vendor_response_at = CASE WHEN $1::text IN ('ACCEPTED', 'REJECTED') THEN NOW() ELSE vendor_response_at END,
             vendor_rejection_reason = CASE WHEN $1::text = 'REJECTED' THEN COALESCE($2::text, 'Declined by astrologer') ELSE vendor_rejection_reason END,
             notes = CASE WHEN $1::text != 'REJECTED' AND $2::text IS NOT NULL THEN $2::text ELSE notes END,
             updated_at = NOW()
         WHERE id = $3::uuid
         RETURNING *`,
        [nextStatus, cleanNote, id]
      );

      await queryPostgres(
        `INSERT INTO muhurat_booking_history (
           order_id, previous_status, new_status, actor_id, actor_role, previous_astrologer_id, new_astrologer_id, notes
         )
         VALUES ($1, $2, $3, $4, $5, $6, $6, $7)`,
        [
          id,
          order.status,
          nextStatus,
          astrologerId,
          role || 'astrologer',
          order.astrologer_id,
          cleanNote || `Vendor action: ${upperAction}`,
        ]
      ).catch(() => {});

      const io = getSocketServer();
      if (nextStatus === 'COMPLETED' && order.astrologer_id) {
        await MuhuratWorkflowService.creditMuhuratCommissionAtomic(id).catch((err) => {
          console.warn('[Muhurat.respondToOrder] Commission credit warning:', err);
        });
      }

      await queryPostgres(
        `INSERT INTO notifications (user_id, title, body, type, data)
         VALUES ($1, $2, $3, 'muhurat_booking_update', $4)`,
        [
          order.user_id,
          `Muhurat Booking ${nextStatus.replace('_', ' ')}`,
          nextStatus === 'REJECTED'
            ? `Your ${order.event_name} booking needs astrologer reassignment. Our team will assign an expert shortly.`
            : `Your ${order.event_name} booking is now ${nextStatus.replace('_', ' ')}.`,
          JSON.stringify({ muhuratOrderId: id, status: nextStatus, link: '/bookings?tab=muhurat' }),
        ]
      ).catch(() => {});

      if (io) {
        io.to(`user_${order.user_id}`).emit('muhurat_booking_updated', {
          muhuratOrderId: id,
          status: nextStatus,
        });
        io.to('role_admin').to('role_super_admin').emit('muhurat_booking_updated', {
          muhuratOrderId: id,
          status: nextStatus,
          astrologerId: order.astrologer_id,
        });
      }

      res.status(200).json({
        success: true,
        message: `Booking marked as ${nextStatus}`,
        data: { ...updated, amount: Number(updated.amount) },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async startIncludedConsultation(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      const { id } = req.params;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      const result = await MuhuratWorkflowService.startOrResumeIncludedCall(id, userId);
      res.status(200).json({ success: true, data: result });
    } catch (err: any) {
      const code = Number(err?.statusCode || 500);
      res.status(code).json({
        success: false,
        code: err?.code || undefined,
        error: err?.message || 'Unable to start complimentary Muhurat consultation',
      });
    }
  }

  static async submitDetails(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const actorId = req.user?.userId;
      const actorRole = req.user?.role || 'astrologer';
      const { id } = req.params;

      if (!actorId) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }

      const result = await MuhuratWorkflowService.submitMuhuratDetails({
        muhuratOrderId: id,
        actorId,
        actorRole,
        payload: req.body || {},
      });

      res.status(200).json({
        success: true,
        message: 'Muhurat details saved and sent to customer chat',
        data: result,
      });
    } catch (err: any) {
      const code = Number(err?.statusCode || 500);
      res.status(code).json({
        success: false,
        error: err?.message || 'Failed to submit Muhurat details',
      });
    }
  }
}
