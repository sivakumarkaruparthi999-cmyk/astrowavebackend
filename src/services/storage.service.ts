import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { queryPostgres, queryPostgresSingle } from '../config/db.js';

dotenv.config();

const UPLOAD_DIR = process.env.STORAGE_PATH || process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads');
const BASE_URL =
  process.env.BASE_URL ||
  process.env.BACKEND_PUBLIC_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null) ||
  (process.env.NODE_ENV === 'production'
    ? 'https://astrowavebackend-production.up.railway.app'
    : `http://localhost:${process.env.PORT || 5001}`);

// Ensure base upload directory exists
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

// Subdirectories for structured storage
const folders = ['avatars', 'documents', 'pooja', 'chat', 'reports', 'recordings'];
folders.forEach((folder) => {
  const dir = path.join(UPLOAD_DIR, folder);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.pdf', '.webm', '.wav', '.mp3', '.ogg', '.m4a']);
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
  'audio/webm',
  'audio/wav',
  'audio/mpeg',
  'audio/mp3',
  'audio/ogg',
  'audio/x-m4a',
  'video/webm',
]);
const DANGEROUS_EXTENSIONS = ['.exe', '.sh', '.bat', '.php', '.js', '.py', '.svg', '.html', '.htm', '.jsp', '.asp', '.dll', '.cmd'];

/**
 * Validates filename against path traversal, dangerous extensions, and double extensions
 */
export function isSafeFilename(originalName: string): boolean {
  if (!originalName || typeof originalName !== 'string') return false;

  // Path traversal check
  if (originalName.includes('..') || originalName.includes('/') || originalName.includes('\\')) {
    return false;
  }

  const lowerName = originalName.toLowerCase();

  // Dangerous extension check (anywhere in filename, e.g. foo.php.png or avatar.jpg.exe)
  for (const dangerous of DANGEROUS_EXTENSIONS) {
    if (lowerName.includes(dangerous)) {
      return false;
    }
  }

  // Whitelisted terminal extension check
  const ext = path.extname(lowerName);
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return false;
  }

  return true;
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    let subfolder = 'chat';
    if (req.baseUrl.includes('astrologer') || req.baseUrl.includes('kyc') || req.path.includes('doc')) {
      subfolder = 'documents';
    } else if (req.path.includes('avatar') || req.path.includes('profile')) {
      subfolder = 'avatars';
    } else if (req.baseUrl.includes('pooja')) {
      subfolder = 'pooja';
    }
    const targetDir = path.join(UPLOAD_DIR, subfolder);
    cb(null, targetDir);
  },
  filename: (req, file, cb) => {
    // Generate secure random server-side filename (never rely on user input)
    const ext = path.extname(file.originalname).toLowerCase();
    const safeName = `${crypto.randomUUID()}${ext}`;
    cb(null, safeName);
  },
});

const fileFilter = (req: any, file: Express.Multer.File, cb: multer.FileFilterCallback) => {
  // 1. Filename security checks
  if (!isSafeFilename(file.originalname)) {
    return cb(new Error('Prohibited or dangerous file extension detected'));
  }

  // 2. MIME type whitelist check
  if (!ALLOWED_MIME_TYPES.has(file.mimetype.toLowerCase())) {
    return cb(new Error('Unsupported or prohibited MIME type'));
  }

  cb(null, true);
};

/**
 * Validate actual file magic bytes against allowed binary signatures
 */
export async function validateFileMagicBytes(filePath: string): Promise<{ valid: boolean; detectedType?: string }> {
  let fileHandle;
  try {
    fileHandle = await fs.promises.open(filePath, 'r');
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await fileHandle.read(buffer, 0, 16, 0);
    if (bytesRead < 4) {
      return { valid: false };
    }

    // Check JPEG: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return { valid: true, detectedType: 'image/jpeg' };
    }

    // Check PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return { valid: true, detectedType: 'image/png' };
    }

    // Check PDF: %PDF- (25 50 44 46)
    if (buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46) {
      return { valid: true, detectedType: 'application/pdf' };
    }

    // Check WebP: RIFF .... WEBP
    if (
      buffer[0] === 0x52 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x46 &&
      buffer[8] === 0x57 &&
      buffer[9] === 0x45 &&
      buffer[10] === 0x42 &&
      buffer[11] === 0x50
    ) {
      return { valid: true, detectedType: 'image/webp' };
    }

    return { valid: false };
  } catch {
    return { valid: false };
  } finally {
    if (fileHandle) {
      await fileHandle.close();
    }
  }
}

export const uploadMiddleware = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10 MB maximum
    files: 1,
  },
});

export class StorageService {
  static getFileUrl(subfolder: string, filename: string): string {
    const safeName = path.basename(filename);
    return `${BASE_URL}/uploads/${subfolder}/${safeName}`;
  }

  static async saveBase64File(subfolder: string, filename: string, base64Data: string): Promise<string> {
    const safeName = path.basename(filename);
    if (!isSafeFilename(safeName)) {
      throw new Error('Prohibited or dangerous file extension in base64 upload');
    }

    const folderPath = path.join(UPLOAD_DIR, subfolder);
    if (!fs.existsSync(folderPath)) {
      fs.mkdirSync(folderPath, { recursive: true });
    }
    const filePath = path.join(folderPath, safeName);
    const cleanData = base64Data.replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(cleanData, 'base64');
    
    // Check size cap (15MB max for base64)
    if (buffer.length > 15 * 1024 * 1024) {
      throw new Error('Base64 file payload exceeds 15MB limit');
    }

    // 1. Write to local disk cache
    await fs.promises.writeFile(filePath, buffer);

    // 2. Detect MIME type
    let mimeType = 'application/octet-stream';
    const mimeMatch = base64Data.match(/^data:([^;]+);base64,/);
    if (mimeMatch) {
      mimeType = mimeMatch[1];
    } else {
      const ext = path.extname(safeName).toLowerCase();
      if (ext === '.jpg' || ext === '.jpeg') mimeType = 'image/jpeg';
      else if (ext === '.png') mimeType = 'image/png';
      else if (ext === '.webp') mimeType = 'image/webp';
      else if (ext === '.pdf') mimeType = 'application/pdf';
    }

    // 3. Persist file to PostgreSQL to survive Railway container redeployments
    try {
      await queryPostgres(
        `INSERT INTO uploaded_files (filename, subfolder, mime_type, content, created_at, updated_at)
         VALUES ($1, $2, $3, $4, NOW(), NOW())
         ON CONFLICT (filename) DO UPDATE SET content = EXCLUDED.content, mime_type = EXCLUDED.mime_type, updated_at = NOW()`,
        [safeName, subfolder, mimeType, base64Data]
      );
    } catch (dbErr) {
      console.warn('[StorageService] Notice: uploaded_files DB persist skipped or table initializing:', (dbErr as Error).message);
    }

    return `${BASE_URL}/uploads/${subfolder}/${safeName}`;
  }

  static async getFileFromDb(filename: string): Promise<{ mime_type: string; content: string; subfolder: string } | null> {
    try {
      const safeName = path.basename(filename);
      const row = await queryPostgresSingle(
        `SELECT mime_type, content, subfolder FROM uploaded_files WHERE filename = $1`,
        [safeName]
      );
      return row || null;
    } catch (err) {
      return null;
    }
  }

  static async saveRecordingBuffer(filename: string, buffer: Buffer): Promise<string> {
    const safeName = path.basename(filename);
    const folderPath = path.join(UPLOAD_DIR, 'recordings');
    if (!fs.existsSync(folderPath)) {
      fs.mkdirSync(folderPath, { recursive: true });
    }
    const filePath = path.join(folderPath, safeName);
    await fs.promises.writeFile(filePath, buffer);
    return `${BASE_URL}/uploads/recordings/${safeName}`;
  }

  static async saveBase64Audio(filename: string, base64Data: string): Promise<string> {
    const safeName = path.basename(filename);
    const folderPath = path.join(UPLOAD_DIR, 'recordings');
    if (!fs.existsSync(folderPath)) {
      fs.mkdirSync(folderPath, { recursive: true });
    }
    const cleanData = base64Data.replace(/^data:audio\/\w+;base64,/, '').replace(/^data:video\/\w+;base64,/, '');
    const buffer = Buffer.from(cleanData, 'base64');
    const filePath = path.join(folderPath, safeName);
    await fs.promises.writeFile(filePath, buffer);
    return `${BASE_URL}/uploads/recordings/${safeName}`;
  }
}
