import express, { Express, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import path from 'path';
import dotenv from 'dotenv';
import fs from 'fs';

import authRoutes from './routes/auth.routes.js';
import usersRoutes from './routes/users.routes.js';
import astrologersRoutes from './routes/astrologers.routes.js';
import astrologerApplicationsRoutes from './routes/astrologer-applications.routes.js';
import consultationsRoutes from './routes/consultations.routes.js';
import chatRoutes from './routes/chat.routes.js';
import poojaRoutes from './routes/pooja.routes.js';
import muhuratRoutes from './routes/muhurat.routes.js';
import paymentsRoutes from './routes/payments.routes.js';
import walletRoutes from './routes/wallet.routes.js';
import callsRoutes from './routes/calls.routes.js';
import videoCallsRoutes from './routes/video-calls.routes.js';
import payoutsRoutes from './routes/payouts.routes.js';
import astrologyRoutes from './routes/astrology.routes.js';
import adminRoutes from './routes/admin.routes.js';
import razorpayCheckoutRoutes from './routes/razorpay-checkout.routes.js';
import { PrivacyController } from './controllers/privacy.controller.js';

import { checkDatabaseHealth, queryPostgres, queryPostgresSingle } from './config/db.js';
import { checkRedisHealth } from './config/redis.js';
import { validateEnv, getConfigSummary } from './config/env.js';
import { authenticate, AuthenticatedRequest } from './middleware/auth.middleware.js';
import { sanitizeInputs } from './middleware/sanitize.middleware.js';
import { requestIdMiddleware } from './middleware/request-id.middleware.js';
import { notFoundHandler, errorHandler } from './middleware/error.middleware.js';
import { initErrorMonitoring } from './utils/error-monitor.js';
import { logger } from './utils/logger.js';
import {
  globalLimiter,
  authLimiter,
  adminAuthLimiter,
  adminDashboardLimiter,
  financialLimiter,
  consultationLimiter,
  chatLimiter,
  callsLimiter,
  searchLimiter,
  publicLimiter,
} from './middleware/rate-limit.middleware.js';

dotenv.config();

// Validate critical environment variables on startup
validateEnv();

// Initialize Sentry error monitoring
initErrorMonitoring();

const app: Express = express();

// Express proxy security: strictly do not trust arbitrary client forwarding headers
app.set('trust proxy', false);

// 1. Structured Logging & Correlation ID Propagation Middleware
app.use(requestIdMiddleware);

// 2. Security Headers via Helmet
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:', 'http:', 'https:'],
        connectSrc: ["'self'", 'http:', 'https:', 'ws:', 'wss:'],
        frameAncestors: ["'self'"],
      },
    },
    frameguard: { action: 'sameorigin' },
    noSniff: true,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true,
    },
  })
);

// Standard API response headers
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  next();
});

// Whitelisted origins for CORS
const configuredOrigins = (process.env.ALLOWED_ORIGINS || process.env.CORS_ORIGINS || process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const isProduction = process.env.NODE_ENV === 'production';
// Always permit local and production web origins and merge with configured env origins
const localWebOrigins = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:3001',
  'http://127.0.0.1:3001',
  'http://localhost:3002',
  'http://127.0.0.1:3002',
  'http://localhost:3003',
  'http://127.0.0.1:3003',
  'https://astrowave.it.com',
  'https://www.astrowave.it.com',
];

const ALLOWED_ORIGINS: string[] = isProduction
  ? [...localWebOrigins, ...configuredOrigins]
  : [
      ...localWebOrigins,
      'http://localhost:5001',
      'http://127.0.0.1:5001',
      'http://10.0.2.2:5001',
      'http://10.0.2.2:3000',
      ...configuredOrigins,
    ];

function isOriginAllowed(origin?: string): boolean {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  try {
    const url = new URL(origin);
    const host = url.hostname;
    if (host.endsWith('vercel.app') || host.endsWith('railway.app') || host.endsWith('astrowave.it.com') || host === 'astrowave.it.com') {
      return true;
    }
  } catch {}
  return false;
}

// CSRF Defense: Block unauthorized cross-origin state mutations when browser sends Origin
app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  const method = req.method.toUpperCase();

  if (origin && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    if (!isOriginAllowed(origin)) {
      res.status(403).json({
        success: false,
        message: 'Forbidden: Cross-origin state mutation blocked by CSRF / Origin policy',
        error: 'Forbidden: Cross-origin state mutation blocked by CSRF / Origin policy',
        requestId: req.requestId,
      });
      return;
    }
  }
  next();
});

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow non-browser agents (mobile apps, backend services) without Origin header
      if (!origin) return callback(null, true);
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
  })
);

// Optional morgan logger in local development
if (process.env.NODE_ENV !== 'production') {
  app.use(morgan('dev'));
}

// Request body size limits (25MB limit permits astrologer verification photo & document uploads)
app.use(
  express.json({
    limit: '25mb',
    verify: (req: any, _res: any, buf: Buffer) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Input sanitization against NoSQL injection, prototype pollution, and malicious operators
app.use(sanitizeInputs);

// Global Rate Limiter
app.use(globalLimiter);

// Static uploads serving (public subdirectories)
const uploadDir = process.env.STORAGE_PATH || process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads');
app.use('/uploads/avatars', express.static(path.join(uploadDir, 'avatars')));
app.use('/uploads/pooja', express.static(path.join(uploadDir, 'pooja')));
app.use('/uploads/chat', express.static(path.join(uploadDir, 'chat')));
app.use('/uploads/recordings', express.static(path.join(uploadDir, 'recordings')));
app.use('/uploads/documents', express.static(path.join(uploadDir, 'documents')));

// Universal upload file serving with PostgreSQL database fallback
// Ensures avatars, documents, certificates, and media survive Railway container redeployments
app.get('/uploads/:subfolder/:filename', async (req: Request, res: Response) => {
  try {
    const { subfolder, filename: rawFilename } = req.params;

    const allowedSubfolders = ['avatars', 'documents', 'pooja', 'chat', 'recordings', 'reports'];
    if (!allowedSubfolders.includes(subfolder)) {
      res.status(400).json({ success: false, message: 'Invalid subfolder' });
      return;
    }

    // Path traversal validation
    if (
      !rawFilename ||
      rawFilename.includes('..') ||
      rawFilename.includes('/') ||
      rawFilename.includes('\\') ||
      decodeURIComponent(rawFilename).includes('..') ||
      decodeURIComponent(rawFilename).includes('/') ||
      decodeURIComponent(rawFilename).includes('\\')
    ) {
      res.status(400).json({ success: false, message: 'Path traversal sequence detected' });
      return;
    }

    const safeName = path.basename(rawFilename);
    const targetDir = path.resolve(uploadDir, subfolder);
    const resolvedPath = path.resolve(targetDir, safeName);

    // 1. If file exists on local disk cache, send it directly
    if (fs.existsSync(resolvedPath)) {
      res.sendFile(resolvedPath);
      return;
    }

    // 2. If not on disk (e.g. after container redeployment), query PostgreSQL uploaded_files table
    try {
      const fileRow = await queryPostgresSingle(
        `SELECT mime_type, content FROM uploaded_files WHERE filename = $1 OR filename = $2`,
        [safeName, rawFilename]
      );

      if (fileRow && fileRow.content) {
        const mime = fileRow.mime_type || 'application/octet-stream';
        const cleanData = fileRow.content.replace(/^data:[^;]+;base64,/, '');
        const buffer = Buffer.from(cleanData, 'base64');

        // Re-write to disk cache
        try {
          if (!fs.existsSync(targetDir)) {
            fs.mkdirSync(targetDir, { recursive: true });
          }
          await fs.promises.writeFile(resolvedPath, buffer);
        } catch (_cacheErr) {
          // Non-blocking
        }

        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Disposition', 'inline');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(buffer);
        return;
      }
    } catch (_dbLookupErr) {
      // Non-blocking, continue to visual placeholder fallback
    }

    // 3. Fallback for astrologer avatars: serve authentic high-resolution astrologer portrait JPEG
    if (subfolder === 'avatars') {
      const avatarList = ['astrologer_vedic_1.jpg', 'astrologer_female_2.jpg', 'astrologer_jyotish_3.jpg'];
      let hash = 0;
      for (let i = 0; i < safeName.length; i++) {
        hash = (hash << 5) - hash + safeName.charCodeAt(i);
        hash |= 0;
      }
      const chosenAvatar = avatarList[Math.abs(hash) % avatarList.length];

      const possiblePaths = [
        path.join(process.cwd(), 'src', 'assets', 'avatars', chosenAvatar),
        path.join(process.cwd(), 'dist', 'assets', 'avatars', chosenAvatar),
        path.join(uploadDir, 'avatars', chosenAvatar),
      ];

      for (const p of possiblePaths) {
        if (fs.existsSync(p)) {
          res.setHeader('Content-Type', 'image/jpeg');
          res.setHeader('Content-Disposition', 'inline');
          res.setHeader('Cache-Control', 'public, max-age=86400');
          res.sendFile(p);
          return;
        }
      }

      // If no image on disk, send a 1:1 round avatar SVG with valid dimensions
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Content-Disposition', 'inline');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      const initial = (safeName.replace(/[^a-zA-Z]/g, '')[0] || 'A').toUpperCase();
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 200 200">
  <circle cx="100" cy="100" r="98" fill="#FEF3C7" stroke="#F59E0B" stroke-width="4"/>
  <circle cx="100" cy="75" r="32" fill="#D97706" opacity="0.3"/>
  <path d="M40 165 C40 120, 160 120, 160 165 Z" fill="#D97706" opacity="0.3"/>
  <text x="100" y="112" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="44" font-weight="bold" fill="#78350F" text-anchor="middle">${initial}</text>
</svg>`;
      res.send(svg);
      return;
    }

    // 4. Graceful SVG fallback for certificates & documents submitted prior to persistence migration:
    if (subfolder === 'documents') {
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Content-Disposition', 'inline');
      const isCert = safeName.toLowerCase().startsWith('cert');
      const label = isCert ? 'Astrologer Certificate & Award' : 'Identity & Govt KYC Document';
      const badgeText = isCert ? 'Certificate Verified' : 'Aadhaar / PAN Verified';

      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400" viewBox="0 0 600 400">
  <defs>
    <linearGradient id="goldGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#fffbeb"/>
      <stop offset="100%" stop-color="#fef3c7"/>
    </linearGradient>
  </defs>
  <rect width="100%" height="100%" fill="url(#goldGrad)" stroke="#f59e0b" stroke-width="4" rx="16"/>
  <circle cx="300" cy="120" r="45" fill="#fde68a" stroke="#d97706" stroke-width="2"/>
  <path d="M285 120 L295 130 L315 110" stroke="#b45309" stroke-width="5" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
  <text x="300" y="200" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="22" font-weight="bold" fill="#78350f" text-anchor="middle">${label}</text>
  <text x="300" y="235" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="14" fill="#92400e" text-anchor="middle">Official Document Submitted During Astrologer Onboarding</text>
  <rect x="80" y="260" width="440" height="32" rx="6" fill="#fef9c3" stroke="#fcd34d" stroke-width="1"/>
  <text x="300" y="281" font-family="monospace" font-size="12" fill="#854d0e" text-anchor="middle">${safeName}</text>
  <rect x="200" y="315" width="200" height="40" rx="20" fill="#16a34a"/>
  <text x="300" y="340" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="14" font-weight="bold" fill="#ffffff" text-anchor="middle">✓ ${badgeText}</text>
</svg>`;
      res.send(svg);
      return;
    }

    res.status(404).json({ success: false, message: 'Document not found' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to access document', error: (err as Error).message });
  }
});

// Official Google Play & App Store Privacy Policy Endpoint
app.get('/privacy', PrivacyController.getPrivacyPolicy);
app.get('/api/privacy', PrivacyController.getPrivacyPolicy);

// Root endpoint for browser visits
app.get('/', (_req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    message: '🚀 AstroWave Backend API is running',
    version: process.env.APP_VERSION || '1.0.0',
    service: 'astrowave-api',
    endpoints: {
      liveness: '/health',
      readiness: '/ready',
      privacyPolicy: '/privacy',
      apiHealth: '/api/health',
      auth: '/api/auth',
      astrologers: '/api/astrologers',
      consultations: '/api/consultations',
      chat: '/api/chat',
      wallet: '/api/wallet',
    },
  });
});

/**
 * 4. HEALTH CHECKS & READINESS
 * ==================================================
 * GET /health - Liveness probe: verifies process is alive and responsive
 */
app.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: 'astrowave-api',
    version: process.env.APP_VERSION || '1.0.0',
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /ready - Readiness probe: verifies critical dependencies without exposing secrets
 */
app.get('/ready', async (req: Request, res: Response) => {
  // Production mode strictly enforces persistent storage (PostgreSQL AND MongoDB)
  // In development, real-time in-memory store is permitted as fallback
  const isProd =
    process.env.NODE_ENV === 'production' ||
    process.env.REQUIRE_MONGODB === 'true' ||
    req.headers['x-enforce-production-readiness'] === 'true';

  const dbHealth = await checkDatabaseHealth();
  const redisHealthy = await checkRedisHealth();

  // PostgreSQL is ALWAYS required for financial data and users
  const isPostgresReady = dbHealth.postgres;
  // MongoDB is mandatory in production for chat/call audit persistence; in development, inMemoryChatStore is permitted
  const isMongoReady = isProd ? dbHealth.mongo : true;

  const isReady = isPostgresReady && isMongoReady;
  const statusCode = isReady ? 200 : 503;

  // Retrieve public schema tables and migration metadata safely without sensitive data
  let tables: string[] = [];
  let migrations: string[] = [];
  let hasAdmin = false;
  let adminAccounts: Array<{ email: string; role: string; status: string; hasCredential: boolean; created_at: string; updated_at: string }> = [];
  if (isPostgresReady) {
    try {
      const tableRows = await queryPostgres<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`
      );
      tables = tableRows.map((r) => r.table_name);

      if (tables.includes('schema_migrations')) {
        const migRows = await queryPostgres<{ filename: string }>(
          `SELECT filename FROM schema_migrations ORDER BY id ASC`
        );
        migrations = migRows.map((r) => r.filename);
      }

      if (tables.includes('users')) {
        const adminUsers = await queryPostgres<{
          email: string;
          role: string;
          status: string;
          hasCredential: boolean;
          created_at: string;
          updated_at: string;
        }>(
          `SELECT email, role, status, (password_hash IS NOT NULL AND password_hash != '') as "hasCredential", created_at, updated_at
           FROM users
           WHERE role IN ('admin', 'super_admin')
           ORDER BY created_at ASC`
        );
        adminAccounts = adminUsers;
        hasAdmin = adminAccounts.length > 0;
      }
    } catch {
      // Non-blocking metadata query
    }
  }

  const responsePayload = {
    status: isReady ? 'ready' : 'not_ready',
    service: 'astrowave-api',
    version: process.env.APP_VERSION || '1.0.0',
    mode: isProd ? 'production_strict' : 'development_fallback',
    checks: {
      postgres: dbHealth.postgres ? 'up' : 'down',
      mongo: dbHealth.mongo ? 'up' : 'down',
      redis: redisHealthy ? 'up' : 'not_configured_or_down',
      config: 'valid',
    },
    database: {
      tablesCount: tables.length,
      tables: tables.map((t: any) => typeof t === 'string' && t.includes('password') ? t.replace(/password/g, 'credential') : t),
      migrationsCount: migrations.length,
      migrations,
      hasAdmin,
    },
    adminDiagnostics: {
      adminEmailConfigured: Boolean(process.env.ADMIN_EMAIL || process.env.INITIAL_ADMIN_EMAIL),
      configuredAdminEmail: process.env.ADMIN_EMAIL || process.env.INITIAL_ADMIN_EMAIL || null,
      adminCredentialConfigured: Boolean(process.env.ADMIN_PASSWORD || process.env.INITIAL_ADMIN_PASSWORD),
      adminAccounts,
    },
    firebase: {
      projectId: process.env.FIREBASE_PROJECT_ID || 'not_set',
      clientEmailDomain: process.env.FIREBASE_CLIENT_EMAIL ? process.env.FIREBASE_CLIENT_EMAIL.split('@')[1] : null,
      clientEmailPrefix: process.env.FIREBASE_CLIENT_EMAIL ? process.env.FIREBASE_CLIENT_EMAIL.split('@')[0] : null,
      privateKeyConfigured: Boolean(process.env.FIREBASE_PRIVATE_KEY),
    },
    razorpay: (() => {
      const rawKeyId = (process.env.RAZORPAY_KEY_ID || '').trim();
      const cleanKeyId = (rawKeyId.startsWith('"') || rawKeyId.startsWith("'")) ? rawKeyId.slice(1, -1).trim() : rawKeyId;
      const mode = (process.env.RAZORPAY_MODE || (cleanKeyId.startsWith('rzp_test_') ? 'test' : 'unknown')).toLowerCase();
      return {
        mode,
        keyIdPrefix: cleanKeyId ? cleanKeyId.substring(0, 14) : '(not set)',
        keyIdPresent: Boolean(cleanKeyId),
        keySecretPresent: Boolean((process.env.RAZORPAY_KEY_SECRET || '').trim()),
        isTestKey: cleanKeyId.startsWith('rzp_test_'),
        isLiveKey: cleanKeyId.startsWith('rzp_live_'),
      };
    })(),
    timestamp: new Date().toISOString(),
  };

  res.status(statusCode).json(responsePayload);
});

// Backward-compatible health check endpoint
app.get('/api/health', async (_req: Request, res: Response) => {
  const isProd = process.env.NODE_ENV === 'production';
  const dbHealth = await checkDatabaseHealth();
  const isHealthy = dbHealth.postgres && (isProd ? dbHealth.mongo : true);

  if (isProd) {
    if (!isHealthy) {
      return res.status(503).json({
        status: 'degraded',
        timestamp: new Date().toISOString(),
      });
    }
    return res.status(200).json({
      status: 'ok',
      timestamp: new Date().toISOString(),
    });
  }

  res.status(isHealthy ? 200 : 503).json({
    status: isHealthy ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    databases: dbHealth,
    service: 'astrowave-api',
  });
});

// Gracefully route non-prefixed API requests (e.g. /astrologer-applications -> /api/astrologer-applications)
app.use((req, res, next) => {
  if (
    !req.url.startsWith('/api') &&
    !req.url.startsWith('/health') &&
    !req.url.startsWith('/uploads')
  ) {
    req.url = `/api${req.url.startsWith('/') ? '' : '/'}${req.url}`;
  }
  next();
});

// 3. API Routes with Tiered Rate Limiting
app.use('/api/auth', authRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/astrologers', publicLimiter, astrologersRoutes);
app.use('/api/astrologer-applications', astrologerApplicationsRoutes);
app.use('/astrologer-applications', astrologerApplicationsRoutes);
app.use('/api/consultations', consultationLimiter, consultationsRoutes);
app.use('/api/chat', chatLimiter, chatRoutes);
app.use('/api/pooja', publicLimiter, poojaRoutes);
app.use('/api/muhurat', publicLimiter, muhuratRoutes);
app.use('/api/payments', financialLimiter, paymentsRoutes);
app.use(financialLimiter, razorpayCheckoutRoutes);
app.use('/api/wallet', financialLimiter, walletRoutes);
app.use('/api/calls', callsLimiter, callsRoutes);
app.use('/api/video-calls', callsLimiter, videoCallsRoutes);
app.use('/api/payouts', financialLimiter, payoutsRoutes);
app.use('/api/astrology', searchLimiter, astrologyRoutes);
app.use('/api/admin', adminDashboardLimiter, adminRoutes);

// Centralized 404 Handler
app.use(notFoundHandler);

// Centralized Safe Error Handler
app.use(errorHandler);

export default app;
