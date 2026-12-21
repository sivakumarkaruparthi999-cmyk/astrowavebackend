import { Request, Response } from 'express';
import { queryPostgres, queryPostgresSingle } from '../config/db.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { AstrologyEngineService } from '../services/astrology.service.js';
import { PaymentsService } from '../services/payments.service.js';
import { normalizeBirthTime24h } from '../utils/birth-time.js';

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

      const order = await queryPostgresSingle(
        `INSERT INTO muhurat_orders (
           user_id, service_id, event_type, event_name, telugu_name,
           start_date, end_date, place, latitude, longitude, timezone, notes,
           amount, status, payment_status,
           customer_name, customer_phone, customer_email,
           birth_date, birth_time, birth_place, details
         )
         VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, $10, $11, $12,
           $13, 'pending_payment', 'pending',
           $14, $15, $16,
           $17, $18, $19, $20::jsonb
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
          String(place || '').trim(),
          latNum,
          lonNum,
          timezone || 'Asia/Kolkata',
          String(notes || '').trim(),
          authoritativePrice,
          String(customerName || userProfile?.full_name || '').trim() || null,
          String(customerPhone || userProfile?.phone || '').trim() || null,
          String(customerEmail || userProfile?.email || '').trim() || null,
          birthDate && /^\d{4}-\d{2}-\d{2}$/.test(birthDate) ? birthDate : null,
          normalizedBirthTime,
          birthPlace ? String(birthPlace).trim() : null,
          JSON.stringify(details && typeof details === 'object' ? details : {}),
        ]
      );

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
                ap.display_name AS astrologer_name
         FROM muhurat_orders mo
         LEFT JOIN muhurat_services ms ON ms.id = mo.service_id OR ms.slug = mo.event_type
         LEFT JOIN astrologer_profiles ap ON ap.id = mo.astrologer_id
         WHERE mo.user_id = $1
         ORDER BY mo.created_at DESC
         LIMIT $2 OFFSET $3`,
        [userId, limit, offset]
      );
      res.status(200).json({
        success: true,
        data: (orders || []).map((o: any) => ({
          ...o,
          amount: Number(o.amount),
          telugu_name: o.telugu_name || o.service_telugu_name || null,
        })),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }

  static async listAstrologerOrders(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const astrologerId = req.user?.userId;
      const astro = await queryPostgresSingle<{ is_muhurat_eligible: boolean }>(
        'SELECT is_muhurat_eligible FROM astrologer_profiles WHERE id = $1',
        [astrologerId]
      );

      const orders = await queryPostgres(
        `SELECT mo.*,
                ms.name AS service_name,
                ms.telugu_name AS service_telugu_name,
                ms.icon AS service_icon,
                COALESCE(mo.customer_name, p.full_name) AS customer_display_name,
                COALESCE(mo.customer_phone, u.phone) AS customer_contact_phone
         FROM muhurat_orders mo
         LEFT JOIN muhurat_services ms ON ms.id = mo.service_id OR ms.slug = mo.event_type
         LEFT JOIN users u ON u.id = mo.user_id
         LEFT JOIN profiles p ON p.id = mo.user_id
         WHERE mo.payment_status = 'paid'
           AND (mo.astrologer_id = $1 OR ($2::boolean = true AND mo.astrologer_id IS NULL))
         ORDER BY mo.created_at DESC
         LIMIT 50`,
        [astrologerId, Boolean(astro?.is_muhurat_eligible)]
      );

      res.status(200).json({
        success: true,
        data: (orders || []).map((o: any) => ({
          ...o,
          amount: Number(o.amount),
          telugu_name: o.telugu_name || o.service_telugu_name || null,
        })),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  }
}
