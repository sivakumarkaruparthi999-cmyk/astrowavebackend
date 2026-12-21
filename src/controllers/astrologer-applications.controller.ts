import { Request, Response } from 'express';
import crypto from 'crypto';
import path from 'path';
import { queryPostgres, queryPostgresSingle } from '../config/db.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { StorageService } from '../services/storage.service.js';
import {
  encryptBankAccountNumber,
  getLast4Digits,
  maskBankAccountNumber,
  maskSensitiveIdentifier,
} from '../utils/bank-encryption.js';
import { validateIfscWithRazorpay } from '../services/bank-verification.service.js';

function sanitizeApplicationRow(row: any) {
  if (!row) return row;
  const maskedAcc = maskBankAccountNumber(row.account_number);
  const { account_number, aadhaar_number, pan_number, upi_id, ...rest } = row;
  return {
    ...rest,
    account_number_masked: maskedAcc,
    account_number_last4: getLast4Digits(account_number),
    aadhaar_masked: maskSensitiveIdentifier(aadhaar_number, 4),
    pan_masked: maskSensitiveIdentifier(pan_number, 4),
    upi_id_masked: upi_id ? maskSensitiveIdentifier(upi_id, 6) : null,
    has_aadhaar: Boolean(aadhaar_number),
    has_pan: Boolean(pan_number),
  };
}
import { hashPassword, hashToken, signAccessToken, signRefreshToken } from '../auth/jwt.js';
import { getSocketServer } from '../websocket/socket.server.js';

function generateApplicationId(): string {
  const year = new Date().getFullYear();
  const randomHex = crypto.randomBytes(3).toString('hex').toUpperCase(); // 6 chars
  return `AW-ASTRO-${year}-${randomHex}`;
}

function detectDocExtension(dataUrl: string): string {
  if (dataUrl.startsWith('data:image/jpeg') || dataUrl.startsWith('data:image/jpg')) return '.jpg';
  if (dataUrl.startsWith('data:image/png')) return '.png';
  if (dataUrl.startsWith('data:image/webp')) return '.webp';
  return '.pdf';
}

export class AstrologerApplicationsController {
  /**
   * Public: Submit a new Astrologer / Vendor verification application
   */
  static async submitApplication(req: Request, res: Response): Promise<void> {
    try {
      const {
        fullName,
        phone,
        email,
        profilePhoto,
        displayName,
        skills,
        otherSkill,
        languages,
        otherLanguage,
        yearsOfExperience,
        bio,
        specializations,
        consultationExperience,
        location,
        introVideo,
        certificates,
        certificateNames,
        documents,
        documentNames,
        aadhaarNumber,
        panNumber,
        bankName,
        accountHolderName,
        accountNumber,
        ifscCode,
        upiId,
        agreementAccepted,
        agreementDate,
        agreementPlace,
        agreementSignature,
        isConfirmed,
        password,
      } = req.body;

      // 1. Validations
      if (!fullName || typeof fullName !== 'string' || !fullName.trim()) {
        res.status(400).json({ success: false, error: 'Full name is required' });
        return;
      }

      if (!phone || typeof phone !== 'string' || !phone.trim()) {
        res.status(400).json({ success: false, error: 'Valid mobile number is required' });
        return;
      }

      if (!email || typeof email !== 'string' || !email.includes('@')) {
        res.status(400).json({ success: false, error: 'Valid email address is required' });
        return;
      }

      if (!profilePhoto || typeof profilePhoto !== 'string') {
        res.status(400).json({ success: false, error: 'Profile photo is required' });
        return;
      }

      if (!displayName || typeof displayName !== 'string' || !displayName.trim()) {
        res.status(400).json({ success: false, error: 'Display name in app is required' });
        return;
      }

      // Mandatory KYC & Identity Validations
      const cleanAadhaar = typeof aadhaarNumber === 'string' ? aadhaarNumber.replace(/[\s-]+/g, '') : '';
      if (!/^\d{12}$/.test(cleanAadhaar)) {
        res.status(400).json({ success: false, error: 'Valid 12-digit Aadhaar number is mandatory' });
        return;
      }

      const cleanPan = typeof panNumber === 'string' ? panNumber.trim().toUpperCase() : '';
      if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan)) {
        res.status(400).json({ success: false, error: 'Valid 10-character PAN number (e.g. ABCDE1234F) is mandatory' });
        return;
      }

      if (!Array.isArray(documents) || documents.length === 0) {
        res.status(400).json({ success: false, error: 'At least one KYC document (Aadhaar / PAN copy) with a document name is mandatory' });
        return;
      }

      // Extract document items & validate mandatory document names
      const parsedDocuments: Array<{ name: string; data: string }> = [];
      for (let i = 0; i < documents.length; i++) {
        const item = documents[i];
        const rawData = typeof item === 'string' ? item : item?.dataUrl || item?.url || '';
        const providedName =
          (Array.isArray(documentNames) && typeof documentNames[i] === 'string' ? documentNames[i].trim() : '') ||
          (typeof item === 'object' && item?.name ? String(item.name).trim() : '');
        if (!rawData) continue;
        if (!providedName) {
          res.status(400).json({
            success: false,
            error: `Document name is mandatory for uploaded document #${i + 1}`,
          });
          return;
        }
        parsedDocuments.push({ name: providedName, data: rawData });
      }

      if (parsedDocuments.length === 0) {
        res.status(400).json({ success: false, error: 'At least one valid KYC document with document name is required' });
        return;
      }

      // Mandatory Bank Details Validations
      const cleanBankName = typeof bankName === 'string' ? bankName.trim() : '';
      const cleanHolderName = typeof accountHolderName === 'string' ? accountHolderName.trim() : '';
      const cleanAccountNumber = typeof accountNumber === 'string' ? accountNumber.replace(/\s+/g, '') : '';
      const cleanIfsc = typeof ifscCode === 'string' ? ifscCode.trim().toUpperCase() : '';
      const cleanUpi = typeof upiId === 'string' && upiId.trim() ? upiId.trim() : null;

      if (!cleanBankName) {
        res.status(400).json({ success: false, error: 'Bank name is mandatory' });
        return;
      }

      if (!cleanHolderName) {
        res.status(400).json({ success: false, error: 'Bank account holder name is mandatory' });
        return;
      }

      if (!/^\d{6,20}$/.test(cleanAccountNumber)) {
        res.status(400).json({ success: false, error: 'Valid bank account number (6-20 digits) is mandatory' });
        return;
      }

      if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(cleanIfsc)) {
        res.status(400).json({ success: false, error: 'Valid 11-character IFSC code (e.g. SBIN0001234) is mandatory' });
        return;
      }

      const isAgreementSigned = agreementAccepted === true || agreementAccepted === 'true' || isConfirmed === true || isConfirmed === 'true';
      if (!isAgreementSigned) {
        res.status(400).json({
          success: false,
          error: 'You must read and accept the AstroWave Onboarding Rules and Regulations before submitting',
        });
        return;
      }

      const cleanAgreementPlace = typeof agreementPlace === 'string' ? agreementPlace.trim() : '';
      const cleanAgreementSignature = typeof agreementSignature === 'string' ? agreementSignature.trim() : '';
      const cleanAgreementDate =
        typeof agreementDate === 'string' && agreementDate.trim()
          ? agreementDate.trim()
          : new Date().toLocaleDateString('en-IN');

      if (!cleanAgreementPlace) {
        res.status(400).json({
          success: false,
          error: 'Place is mandatory in the Onboarding Rules and Regulations declaration',
        });
        return;
      }

      if (!cleanAgreementSignature) {
        res.status(400).json({
          success: false,
          error: 'Astrologer Signature is mandatory in the Onboarding Rules and Regulations declaration',
        });
        return;
      }

      const cleanPhone = phone.trim();
      const cleanEmail = email.trim().toLowerCase();
      const cleanFullName = fullName.trim();
      const cleanDisplayName = displayName.trim();

      // Normalize skills and languages to array
      const skillsArray: string[] = Array.isArray(skills)
        ? skills.filter(Boolean)
        : typeof skills === 'string'
        ? skills.split(',').map((s) => s.trim()).filter(Boolean)
        : [];

      const languagesArray: string[] = Array.isArray(languages)
        ? languages.filter(Boolean)
        : typeof languages === 'string'
        ? languages.split(',').map((l) => l.trim()).filter(Boolean)
        : [];

      // 2. Save profile photo securely to disk if base64
      let savedPhotoUrl = profilePhoto;
      if (profilePhoto.startsWith('data:image/')) {
        const extMatch = profilePhoto.match(/^data:image\/(\w+);base64,/);
        const ext = extMatch ? `.${extMatch[1] === 'jpeg' ? 'jpg' : extMatch[1]}` : '.jpg';
        const photoFilename = `astro_app_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`;
        savedPhotoUrl = await StorageService.saveBase64File('avatars', photoFilename, profilePhoto);
      }

      // Save any certificates/documents if base64 with accurate file extensions and persistent storage
      const savedCertificates: string[] = [];
      const savedCertificateNames: string[] = [];
      if (Array.isArray(certificates)) {
        for (let i = 0; i < certificates.length; i++) {
          const item = certificates[i];
          const doc = typeof item === 'string' ? item : item?.dataUrl || item?.url || '';
          const certLabel =
            (Array.isArray(certificateNames) && typeof certificateNames[i] === 'string'
              ? certificateNames[i].trim()
              : '') ||
            (typeof item === 'object' && item?.name ? String(item.name).trim() : '') ||
            `Certificate ${i + 1}`;
          if (!doc) continue;
          if (doc.startsWith('data:')) {
            const ext = detectDocExtension(doc);
            const docName = `cert_${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${i}${ext}`;
            const docUrl = await StorageService.saveBase64File('documents', docName, doc);
            savedCertificates.push(docUrl);
            savedCertificateNames.push(certLabel);
          } else {
            savedCertificates.push(doc);
            savedCertificateNames.push(certLabel);
          }
        }
      }

      const savedDocuments: string[] = [];
      const savedDocumentNames: string[] = [];
      for (let i = 0; i < parsedDocuments.length; i++) {
        const { name: docLabel, data: doc } = parsedDocuments[i];
        if (doc.startsWith('data:')) {
          const ext = detectDocExtension(doc);
          const docName = `doc_${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${i}${ext}`;
          const docUrl = await StorageService.saveBase64File('documents', docName, doc);
          savedDocuments.push(docUrl);
          savedDocumentNames.push(docLabel);
        } else {
          savedDocuments.push(doc);
          savedDocumentNames.push(docLabel);
        }
      }

      // 3. User account link or provisioning (unapproved/pending)
      const rawDigits = cleanPhone.replace(/\D/g, '').slice(-10);
      let existingUser = await queryPostgresSingle(
        `SELECT id, role, is_verified FROM users 
         WHERE email = $1 OR phone = $2 OR (phone IS NOT NULL AND phone LIKE '%' || $3)`,
        [cleanEmail, cleanPhone, rawDigits]
      );

      let userId = existingUser?.id;

      if (!existingUser) {
        const rawPassword = password || `Astro@${crypto.randomBytes(4).toString('hex')}`;
        const passwordHash = await hashPassword(rawPassword);
        const newUser = await queryPostgresSingle(
          `INSERT INTO users (email, phone, password_hash, role, status, is_verified)
           VALUES ($1, $2, $3, 'astrologer', 'active', false)
           RETURNING id`,
          [cleanEmail, cleanPhone, passwordHash]
        );
        userId = newUser.id;

        // Initialize user profile
        await queryPostgres(
          `INSERT INTO profiles (id, full_name, avatar_url, updated_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name, avatar_url = EXCLUDED.avatar_url, updated_at = NOW()`,
          [userId, cleanFullName, savedPhotoUrl]
        );

        // Initialize unverified astrologer profile
        await queryPostgres(
          `INSERT INTO astrologer_profiles (id, display_name, bio, specializations, experience_years, languages, is_verified, verification_status, per_minute_rate, call_per_minute_rate, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, false, 'pending', 25.0, 25.0, NOW())
           ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, bio = EXCLUDED.bio, specializations = EXCLUDED.specializations, experience_years = EXCLUDED.experience_years, languages = EXCLUDED.languages, updated_at = NOW()`,
          [
            userId,
            cleanDisplayName,
            bio || '',
            skillsArray,
            Number(yearsOfExperience) || 0,
            languagesArray,
          ]
        );
      } else {
        // If password provided in registration, update password hash so applicant can log in immediately with new credentials
        if (password && String(password).trim().length >= 6) {
          const newPasswordHash = await hashPassword(String(password).trim());
          await queryPostgres(
            `UPDATE users SET password_hash = $1, role = 'astrologer', status = 'active' WHERE id = $2`,
            [newPasswordHash, userId]
          );
        }

        // Update user profile photo & name if available
        await queryPostgres(
          `INSERT INTO profiles (id, full_name, avatar_url, updated_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name, avatar_url = EXCLUDED.avatar_url, updated_at = NOW()`,
          [userId, cleanFullName, savedPhotoUrl]
        );

        // Ensure astrologer profile entry exists for existing user
        await queryPostgres(
          `INSERT INTO astrologer_profiles (id, display_name, bio, specializations, experience_years, languages, is_verified, verification_status, per_minute_rate, call_per_minute_rate, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, false, 'pending', 25.0, 25.0, NOW())
           ON CONFLICT (id) DO UPDATE SET
             display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), astrologer_profiles.display_name),
             bio = COALESCE(NULLIF(EXCLUDED.bio, ''), astrologer_profiles.bio),
             specializations = EXCLUDED.specializations,
             experience_years = EXCLUDED.experience_years,
             languages = EXCLUDED.languages,
             updated_at = NOW()`,
          [
            userId,
            cleanDisplayName,
            bio || '',
            skillsArray,
            Number(yearsOfExperience) || 0,
            languagesArray,
          ]
        );
      }

      // 4. Create unique Application ID & Insert Application Record
      const applicationId = generateApplicationId();

      const newApp = await queryPostgresSingle(
        `INSERT INTO astrologer_applications (
          application_id, user_id, full_name, phone, email, profile_photo, display_name,
          skills, other_skill, languages, other_language, years_of_experience,
          bio, specializations, consultation_experience, location, intro_video,
          certificates, certificate_names, documents, document_names,
          aadhaar_number, pan_number, bank_name, account_holder_name, account_number, ifsc_code, upi_id,
          agreement_accepted, agreement_date, agreement_place, agreement_signature, agreement_signed_at,
          status, submitted_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12,
          $13, $14, $15, $16, $17,
          $18, $19, $20, $21,
          $22, $23, $24, $25, $26, $27, $28,
          true, $29, $30, $31, NOW(),
          'SUBMITTED', NOW(), NOW()
        ) RETURNING *`,
        [
          applicationId,
          userId,
          cleanFullName,
          cleanPhone,
          cleanEmail,
          savedPhotoUrl,
          cleanDisplayName,
          skillsArray,
          otherSkill || null,
          languagesArray,
          otherLanguage || null,
          Number(yearsOfExperience) || 0,
          bio || '',
          specializations || skillsArray.join(', '),
          consultationExperience || null,
          location || null,
          introVideo || null,
          savedCertificates,
          savedCertificateNames,
          savedDocuments,
          savedDocumentNames,
          cleanAadhaar,
          cleanPan,
          cleanBankName,
          cleanHolderName,
          cleanAccountNumber,
          cleanIfsc,
          cleanUpi,
          cleanAgreementDate,
          cleanAgreementPlace,
          cleanAgreementSignature,
        ]
      );

      // Sync KYC documents & primary bank payout account for linked user
      if (userId) {
        try {
          for (let i = 0; i < savedDocuments.length; i++) {
            await queryPostgres(
              `INSERT INTO astrologer_documents (astrologer_id, document_type, document_url, verification_status)
               VALUES ($1, $2, $3, 'pending')`,
              [userId, savedDocumentNames[i] || `Document ${i + 1}`, savedDocuments[i]]
            );
          }

          await queryPostgres(
            `UPDATE payout_accounts SET is_primary = false WHERE provider_id = $1`,
            [userId]
          );
          const ifscCheck = await validateIfscWithRazorpay(cleanIfsc).catch(() => ({
            valid: false,
            bankName: undefined,
            error: 'IFSC validation deferred',
          }));
          const maskedAcc = maskBankAccountNumber(cleanAccountNumber);
          const last4 = getLast4Digits(cleanAccountNumber);
          const encryptedAcc = encryptBankAccountNumber(cleanAccountNumber);
          await queryPostgres(
            `INSERT INTO payout_accounts (
               provider_id, account_type, account_holder_name, bank_name,
               account_number, account_number_encrypted, account_number_masked, account_number_last4,
               ifsc_code, upi_id, is_primary, is_verified,
               verification_status, verification_provider, failure_reason, last_verification_attempt_at
             )
             VALUES ($1, 'bank_account', $2, $3, $4, $5, $6, $7, $8, $9, true, false, $10, 'razorpay_ifsc', $11, NOW())`,
            [
              userId,
              cleanHolderName,
              ifscCheck.bankName || cleanBankName,
              maskedAcc,
              encryptedAcc,
              maskedAcc,
              last4,
              cleanIfsc,
              cleanUpi,
              ifscCheck.valid ? 'verification_pending' : 'verification_failed',
              ifscCheck.valid ? null : (ifscCheck.error || 'IFSC verification failed'),
            ]
          );
        } catch (syncErr) {
          console.warn('[AstrologerApplications.submitApplication] Notice syncing payout/docs:', syncErr);
        }
      }

      // Log initial status
      await queryPostgres(
        `INSERT INTO astrologer_status_history (application_id, from_status, to_status, notes)
         VALUES ($1, NULL, 'SUBMITTED', 'Application submitted by astrologer candidate')`,
        [newApp.id]
      );

      // Notify all admin accounts & broadcast in real-time
      try {
        const notifBody = `${cleanDisplayName} (${cleanPhone}) has submitted an application for verification [${applicationId}].`;
        await queryPostgres(
          `INSERT INTO notifications (user_id, title, body, type, channel, data)
           SELECT id, 'New Astrologer Application', $1, 'astrologer_application', 'in_app', $2::jsonb
           FROM users
           WHERE role IN ('admin', 'super_admin')`,
          [
            notifBody,
            JSON.stringify({
              applicationId,
              candidateName: cleanDisplayName,
              candidatePhone: cleanPhone,
              link: '/astrologers/verification',
            }),
          ]
        );

        const io = getSocketServer();
        if (io) {
          io.emit('admin_notification', {
            id: `app_${newApp.id}`,
            title: 'New Astrologer Application',
            message: notifBody,
            type: 'astrologer_application',
            link: '/astrologers/verification',
            applicationId,
            createdAt: new Date().toISOString(),
          });
        }
      } catch (notifErr) {
        console.warn('[AstrologerApplications] Admin notification warning:', notifErr);
      }

      // Issue JWT tokens so the newly registered astrologer can log in immediately
      const tokenPayload = { userId: userId, email: cleanEmail, role: 'astrologer' };
      const accessToken = signAccessToken(tokenPayload);
      const refreshToken = signRefreshToken(tokenPayload);

      await queryPostgres(
        `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
         VALUES ($1, $2, NOW() + INTERVAL '30 days')`,
        [userId, hashToken(refreshToken)]
      );

      res.status(201).json({
        success: true,
        message: 'Application submitted successfully and is now under review',
        data: {
          id: newApp.id,
          applicationId: newApp.application_id,
          status: newApp.status,
          submittedAt: newApp.submitted_at,
          fullName: newApp.full_name,
          displayName: newApp.display_name,
          email: newApp.email,
          phone: newApp.phone,
          accessToken,
          refreshToken,
          user: {
            id: userId,
            email: cleanEmail,
            phone: cleanPhone,
            role: 'astrologer',
            fullName: cleanFullName,
            full_name: cleanFullName,
            avatarUrl: savedPhotoUrl,
            avatar_url: savedPhotoUrl,
            is_verified: false,
            isVerified: false,
            verification_status: 'pending',
            verificationStatus: 'pending',
            astrologerApplication: {
              id: newApp.id,
              application_id: newApp.application_id,
              status: newApp.status,
              submitted_at: newApp.submitted_at,
            },
          },
        },
      });
    } catch (err: any) {
      console.error('[AstrologerApplications.submitApplication] Error:', err);
      res.status(500).json({ success: false, error: err.message || 'Failed to submit application' });
    }
  }

  /**
   * Public: Check Application Status by Application ID
   */
  static async getApplicationStatus(req: Request, res: Response): Promise<void> {
    try {
      const { applicationId } = req.params;

      const app = await queryPostgresSingle(
        `SELECT id, application_id, full_name, display_name, status,
                submitted_at, reviewed_at, approved_at, rejected_at,
                rejection_reason
         FROM astrologer_applications
         WHERE application_id = $1`,
        [applicationId]
      );

      if (!app) {
        res.status(404).json({ success: false, error: 'Application not found with the given ID' });
        return;
      }

      res.status(200).json({
        success: true,
        data: {
          applicationId: app.application_id,
          fullName: app.full_name,
          displayName: app.display_name,
          status: app.status,
          submittedAt: app.submitted_at,
          reviewedAt: app.reviewed_at,
          approvedAt: app.approved_at,
          rejectedAt: app.rejected_at,
          rejectionReason: app.status === 'REJECTED' ? app.rejection_reason : undefined,
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * Admin: List applications with tab filters and pagination
   */
  static async listApplications(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { status = 'all', search, limit = '20', offset = '0' } = req.query;

      // Status conditions
      let statusCondition = '';
      const params: any[] = [];
      let paramIndex = 1;

      const normStatus = String(status).toUpperCase();
      if (normStatus === 'PENDING' || normStatus === 'SUBMITTED') {
        statusCondition = `AND (status = 'SUBMITTED')`;
      } else if (normStatus === 'UNDER_REVIEW') {
        statusCondition = `AND (status = 'UNDER_REVIEW')`;
      } else if (normStatus === 'APPROVED') {
        statusCondition = `AND (status = 'APPROVED')`;
      } else if (normStatus === 'REJECTED') {
        statusCondition = `AND (status = 'REJECTED')`;
      }

      let searchCondition = '';
      if (search && String(search).trim()) {
        params.push(`%${String(search).trim()}%`);
        searchCondition = `AND (
          application_id ILIKE $${paramIndex} OR
          full_name ILIKE $${paramIndex} OR
          display_name ILIKE $${paramIndex} OR
          email ILIKE $${paramIndex} OR
          phone ILIKE $${paramIndex}
        )`;
        paramIndex++;
      }

      // Fetch count per tab for header pills
      const countsResult = await queryPostgres(`
        SELECT
          COUNT(*) AS total_count,
          COUNT(*) FILTER (WHERE status = 'SUBMITTED') AS pending_count,
          COUNT(*) FILTER (WHERE status = 'UNDER_REVIEW') AS under_review_count,
          COUNT(*) FILTER (WHERE status = 'APPROVED') AS approved_count,
          COUNT(*) FILTER (WHERE status = 'REJECTED') AS rejected_count
        FROM astrologer_applications
      `);

      const counts = countsResult[0] || {
        total_count: 0,
        pending_count: 0,
        under_review_count: 0,
        approved_count: 0,
        rejected_count: 0,
      };

      params.push(Number(limit) || 20);
      const limitParam = `$${paramIndex++}`;
      params.push(Number(offset) || 0);
      const offsetParam = `$${paramIndex++}`;

      const query = `
        SELECT id, application_id, user_id, full_name, phone, email, profile_photo,
               display_name, skills, other_skill, languages, other_language,
               years_of_experience, bio, specializations, consultation_experience,
               location, intro_video, certificates, certificate_names, documents, document_names,
               aadhaar_number, pan_number, bank_name, account_holder_name, account_number, ifsc_code, upi_id,
               agreement_accepted, agreement_date, agreement_place, agreement_signature, agreement_signed_at,
               status, rejection_reason, submitted_at, reviewed_at, approved_at, rejected_at,
               created_at, updated_at
        FROM astrologer_applications
        WHERE 1=1 ${statusCondition} ${searchCondition}
        ORDER BY created_at DESC
        LIMIT ${limitParam} OFFSET ${offsetParam}
      `;

      const rows = await queryPostgres(query, params);

      res.status(200).json({
        success: true,
        data: (rows || []).map(sanitizeApplicationRow),
        counts: {
          all: Number(counts.total_count || 0),
          pending: Number(counts.pending_count || 0),
          underReview: Number(counts.under_review_count || 0),
          approved: Number(counts.approved_count || 0),
          rejected: Number(counts.rejected_count || 0),
        },
      });
    } catch (err: any) {
      console.error('[AstrologerApplications.listApplications] Error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * Admin: View application details
   */
  static async getApplicationDetails(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      const app = await queryPostgresSingle(
        `SELECT a.*,
                u.status AS user_status,
                u.is_verified AS user_is_verified,
                ap.per_minute_rate,
                ap.call_per_minute_rate,
                ap.is_muhurat_eligible,
                ap.is_chat_enabled,
                ap.is_call_enabled,
                ap.rating,
                ap.total_consultations
         FROM astrologer_applications a
         LEFT JOIN users u ON a.user_id = u.id
         LEFT JOIN astrologer_profiles ap ON a.user_id = ap.id
         WHERE a.id::text = $1 OR a.application_id = $1`,
        [id]
      );

      if (!app) {
        res.status(404).json({ success: false, error: 'Application not found' });
        return;
      }

      const history = await queryPostgres(
        `SELECT h.*, u.email AS changed_by_email
         FROM astrologer_status_history h
         LEFT JOIN users u ON h.changed_by = u.id
         WHERE h.application_id = $1
         ORDER BY h.created_at DESC`,
        [app.id]
      );

      res.status(200).json({
        success: true,
        data: {
          ...sanitizeApplicationRow(app),
          history: history || [],
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * Admin: Approve Application
   */
  static async approveApplication(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const adminId = req.user?.userId;
      const { chatRate, callRate, isMuhuratEligible, isChatEnabled, isCallEnabled, notes } = req.body;

      const app = await queryPostgresSingle(
        'SELECT * FROM astrologer_applications WHERE id::text = $1 OR application_id = $1',
        [id]
      );

      if (!app) {
        res.status(404).json({ success: false, error: 'Application not found' });
        return;
      }

      const prevStatus = app.status;

      // 1. Update application status
      const updatedApp = await queryPostgresSingle(
        `UPDATE astrologer_applications
         SET status = 'APPROVED',
             approved_at = NOW(),
             reviewed_at = COALESCE(reviewed_at, NOW()),
             reviewed_by = $1,
             updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [adminId, app.id]
      );

      // 2. Log status history
      await queryPostgres(
        `INSERT INTO astrologer_status_history (application_id, from_status, to_status, changed_by, notes)
         VALUES ($1, $2, 'APPROVED', $3, $4)`,
        [app.id, prevStatus, adminId, notes || 'Application approved by administrator']
      );

      // 3. Activate user account (match case-insensitive email or last-10-digit phone if user_id missing)
      let userId = app.user_id;
      if (!userId) {
        const normEmail = app.email ? String(app.email).trim().toLowerCase() : '';
        const normDigits = app.phone ? String(app.phone).replace(/\D/g, '').slice(-10) : '';
        const u = await queryPostgresSingle(
          `SELECT id FROM users
           WHERE ($1 <> '' AND LOWER(TRIM(email)) = $1)
              OR ($2 <> '' AND LENGTH($2) = 10 AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $2)
           LIMIT 1`,
          [normEmail, normDigits]
        );
        if (u) {
          userId = u.id;
          await queryPostgres('UPDATE astrologer_applications SET user_id = $1 WHERE id = $2', [userId, app.id]);
        }
      }

      if (userId) {
        await queryPostgres(
          `UPDATE users
           SET role = 'astrologer',
               status = 'active',
               is_verified = true,
               updated_at = NOW()
           WHERE id = $1`,
          [userId]
        );

        // Update profiles table
        await queryPostgres(
          `INSERT INTO profiles (id, full_name, avatar_url, updated_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name, avatar_url = EXCLUDED.avatar_url, updated_at = NOW()`,
          [userId, app.full_name, app.profile_photo]
        );

        const chatPrice = chatRate !== undefined && chatRate !== '' ? Number(chatRate) : 25.0;
        const callPrice = callRate !== undefined && callRate !== '' ? Number(callRate) : 25.0;
        const muhuratBool = isMuhuratEligible !== undefined ? Boolean(isMuhuratEligible) : true;
        const chatBool = isChatEnabled !== undefined ? Boolean(isChatEnabled) : true;
        const callBool = isCallEnabled !== undefined ? Boolean(isCallEnabled) : true;

        // Upsert astrologer profile
        await queryPostgres(
          `INSERT INTO astrologer_profiles (
            id, display_name, bio, specializations, experience_years, languages,
            per_minute_rate, call_per_minute_rate, is_muhurat_eligible,
            is_chat_enabled, is_call_enabled, is_verified, verification_status,
            is_online, is_busy, rating, total_reviews, total_consultations, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9,
            $10, $11, true, 'approved',
            true, false, 5.0, 0, 0, NOW()
          )
          ON CONFLICT (id) DO UPDATE SET
            display_name = EXCLUDED.display_name,
            bio = EXCLUDED.bio,
            specializations = EXCLUDED.specializations,
            experience_years = EXCLUDED.experience_years,
            languages = EXCLUDED.languages,
            per_minute_rate = COALESCE($7, astrologer_profiles.per_minute_rate),
            call_per_minute_rate = COALESCE($8, astrologer_profiles.call_per_minute_rate),
            is_muhurat_eligible = COALESCE($9, astrologer_profiles.is_muhurat_eligible),
            is_chat_enabled = COALESCE($10, astrologer_profiles.is_chat_enabled),
            is_call_enabled = COALESCE($11, astrologer_profiles.is_call_enabled),
            is_verified = true,
            verification_status = 'approved',
            is_online = true,
            updated_at = NOW()`,
          [
            userId,
            app.display_name,
            app.bio,
            Array.isArray(app.skills) && app.skills.length > 0 ? app.skills : (app.specializations ? app.specializations.split(',').map((s: string) => s.trim()) : ['Vedic Astrology']),
            Number(app.years_of_experience) || 0,
            Array.isArray(app.languages) && app.languages.length > 0 ? app.languages : ['Telugu', 'English'],
            chatPrice,
            callPrice,
            muhuratBool,
            chatBool,
            callBool,
          ]
        );

        // Send In-App Notification and WebSocket Alert to the Astrologer
        try {
          const notifTitle = 'Application Approved! 🎉';
          const notifBody = `Congratulations ${app.display_name}! Your AstroWave Astrologer application has been approved by Admin. Your profile is now live and verified on the seeker portal.`;

          await queryPostgres(
            `INSERT INTO notifications (user_id, title, body, type, channel, data)
             VALUES ($1, $2, $3, 'astrologer_approved', 'in_app', $4)`,
            [
              userId,
              notifTitle,
              notifBody,
              JSON.stringify({
                applicationId: app.application_id,
                displayName: app.display_name,
                approvedAt: new Date().toISOString(),
                link: '/profile',
              }),
            ]
          );

          const io = getSocketServer();
          if (io) {
            const notifPayload = {
              id: `apprv_${app.id}_${Date.now()}`,
              userId,
              title: notifTitle,
              message: notifBody,
              body: notifBody,
              type: 'astrologer_approved',
              applicationId: app.application_id,
              displayName: app.display_name,
              approvedAt: new Date().toISOString(),
              link: '/profile',
            };
            io.to(`user_${userId}`).emit('notification', notifPayload);
            io.to(`user_${userId}`).emit('astrologer_approved', notifPayload);
            io.emit('astrologer_presence_changed', { astrologerId: userId, isOnline: true });
            io.emit('astrologer_status_changed', { userId, astrologerId: userId, status: 'APPROVED', isVerified: true, isOnline: true });
            console.log(`[AstrologerApplications] Dispatched approval notification to user_${userId}`);
          }
        } catch (notifErr) {
          console.warn('[AstrologerApplications] Failed to dispatch approval notification:', notifErr);
        }
      }

      // Audit log
      await queryPostgres(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
         VALUES ($1, 'admin_approve_astrologer_application', 'astrologer_application', $2, $3)`,
        [adminId, app.id, JSON.stringify({ applicationId: app.application_id, userId, approvedAt: new Date() })]
      );

      res.status(200).json({
        success: true,
        message: 'Astrologer application approved successfully and profile activated on AstroWave',
        data: updatedApp,
      });
    } catch (err: any) {
      console.error('[AstrologerApplications.approveApplication] Error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * Admin: Reject Application
   */
  static async rejectApplication(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const adminId = req.user?.userId;
      const { reason } = req.body;

      if (!reason || !reason.trim()) {
        res.status(400).json({ success: false, error: 'Reason for rejection is required' });
        return;
      }

      const app = await queryPostgresSingle(
        'SELECT * FROM astrologer_applications WHERE id::text = $1 OR application_id = $1',
        [id]
      );

      if (!app) {
        res.status(404).json({ success: false, error: 'Application not found' });
        return;
      }

      const prevStatus = app.status;

      const updatedApp = await queryPostgresSingle(
        `UPDATE astrologer_applications
         SET status = 'REJECTED',
             rejection_reason = $1,
             rejected_at = NOW(),
             reviewed_at = COALESCE(reviewed_at, NOW()),
             reviewed_by = $2,
             updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [reason.trim(), adminId, app.id]
      );

      await queryPostgres(
        `INSERT INTO astrologer_status_history (application_id, from_status, to_status, changed_by, notes)
         VALUES ($1, $2, 'REJECTED', $3, $4)`,
        [app.id, prevStatus, adminId, reason.trim()]
      );

      // If user exists, ensure they are not verified
      if (app.user_id) {
        await queryPostgres('UPDATE users SET is_verified = false, updated_at = NOW() WHERE id = $1', [app.user_id]);
        await queryPostgres(
          `UPDATE astrologer_profiles
           SET is_verified = false, verification_status = 'rejected', updated_at = NOW()
           WHERE id = $1`,
          [app.user_id]
        );

        // Send Rejection Notification to the Astrologer
        try {
          const rejTitle = 'Application Status Update';
          const rejBody = `Your AstroWave astrologer verification application was not approved at this time. Reason: ${reason.trim()}`;

          await queryPostgres(
            `INSERT INTO notifications (user_id, title, body, type, channel, data)
             VALUES ($1, $2, $3, 'astrologer_rejected', 'in_app', $4)`,
            [
              app.user_id,
              rejTitle,
              rejBody,
              JSON.stringify({
                applicationId: app.application_id,
                reason: reason.trim(),
                rejectedAt: new Date().toISOString(),
              }),
            ]
          );

          const io = getSocketServer();
          if (io) {
            const notifPayload = {
              id: `rej_${app.id}_${Date.now()}`,
              userId: app.user_id,
              title: rejTitle,
              message: rejBody,
              body: rejBody,
              type: 'astrologer_rejected',
              applicationId: app.application_id,
              reason: reason.trim(),
            };
            io.to(`user_${app.user_id}`).emit('notification', notifPayload);
            io.to(`user_${app.user_id}`).emit('astrologer_rejected', notifPayload);
            io.emit('astrologer_status_changed', { userId: app.user_id, status: 'REJECTED', isVerified: false });
          }
        } catch (notifErr) {
          console.warn('[AstrologerApplications] Rejection notification error:', notifErr);
        }
      }

      // Audit log
      await queryPostgres(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
         VALUES ($1, 'admin_reject_astrologer_application', 'astrologer_application', $2, $3)`,
        [adminId, app.id, JSON.stringify({ applicationId: app.application_id, reason })]
      );

      res.status(200).json({
        success: true,
        message: 'Application rejected',
        data: updatedApp,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * Admin: Delete Application
   */
  static async deleteApplication(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const app = await queryPostgresSingle(
        'SELECT * FROM astrologer_applications WHERE id::text = $1 OR application_id = $1',
        [id]
      );
      if (!app) {
        res.status(404).json({ success: false, error: 'Application not found' });
        return;
      }
      await queryPostgres('DELETE FROM astrologer_status_history WHERE application_id = $1', [app.id]);
      await queryPostgres('DELETE FROM astrologer_applications WHERE id = $1', [app.id]);
      res.status(200).json({ success: true, message: 'Application deleted successfully' });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * Admin: Mark as Under Review
   */
  static async markUnderReview(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const adminId = req.user?.userId;
      const { notes } = req.body;

      const app = await queryPostgresSingle(
        'SELECT * FROM astrologer_applications WHERE id::text = $1 OR application_id = $1',
        [id]
      );

      if (!app) {
        res.status(404).json({ success: false, error: 'Application not found' });
        return;
      }

      const prevStatus = app.status;

      const updatedApp = await queryPostgresSingle(
        `UPDATE astrologer_applications
         SET status = 'UNDER_REVIEW',
             reviewed_at = NOW(),
             reviewed_by = $1,
             updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [adminId, app.id]
      );

      await queryPostgres(
        `INSERT INTO astrologer_status_history (application_id, from_status, to_status, changed_by, notes)
         VALUES ($1, $2, 'UNDER_REVIEW', $3, $4)`,
        [app.id, prevStatus, adminId, notes || 'Review initiated by verification team']
      );

      res.status(200).json({
        success: true,
        message: 'Application status changed to Under Review',
        data: updatedApp,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * Admin: Edit Approved Astrologer / Application Profile Information
   */
  static async updateApplication(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const adminId = req.user?.userId;
      const {
        displayName,
        fullName,
        bio,
        skills,
        languages,
        yearsOfExperience,
        experienceYears,
        specializations,
        location,
        chatRate,
        callRate,
        isMuhuratEligible,
        isChatEnabled,
        isCallEnabled,
        profilePhoto,
        removePhoto,
        aadhaarNumber,
        panNumber,
        bankName,
        accountHolderName,
        accountNumber,
        ifscCode,
        upiId,
        documentNames,
      } = req.body;

      const app = await queryPostgresSingle(
        'SELECT * FROM astrologer_applications WHERE id::text = $1 OR application_id = $1',
        [id]
      );

      if (!app) {
        res.status(404).json({ success: false, error: 'Application not found' });
        return;
      }

      const resolvedExp = yearsOfExperience ?? experienceYears;

      // Handle photo update or removal
      let savedPhotoUrl: string | null = app.profile_photo;
      let clearPhoto = false;
      if (removePhoto === true) {
        savedPhotoUrl = null;
        clearPhoto = true;
      } else if (profilePhoto && typeof profilePhoto === 'string') {
        if (profilePhoto.startsWith('data:image/')) {
          const extMatch = profilePhoto.match(/^data:image\/(\w+);base64,/);
          const ext = extMatch ? `.${extMatch[1] === 'jpeg' ? 'jpg' : extMatch[1]}` : '.jpg';
          const photoFilename = `astro_app_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`;
          savedPhotoUrl = await StorageService.saveBase64File('avatars', photoFilename, profilePhoto);
        } else {
          savedPhotoUrl = profilePhoto;
        }
      }

      const skillsArray = skills ? (Array.isArray(skills) ? skills : [skills]) : app.skills;
      const languagesArray = languages ? (Array.isArray(languages) ? languages : [languages]) : app.languages;

      const updatedApp = await queryPostgresSingle(
        `UPDATE astrologer_applications
         SET display_name = COALESCE($1, display_name),
             full_name = COALESCE($2, full_name),
             bio = COALESCE($3, bio),
             skills = COALESCE($4, skills),
             languages = COALESCE($5, languages),
             years_of_experience = COALESCE($6, years_of_experience),
             specializations = COALESCE($7, specializations),
             location = COALESCE($8, location),
             profile_photo = CASE WHEN $10 THEN NULL ELSE COALESCE($9, profile_photo) END,
             aadhaar_number = COALESCE($12, aadhaar_number),
             pan_number = COALESCE($13, pan_number),
             bank_name = COALESCE($14, bank_name),
             account_holder_name = COALESCE($15, account_holder_name),
             account_number = COALESCE($16, account_number),
             ifsc_code = COALESCE($17, ifsc_code),
             upi_id = COALESCE($18, upi_id),
             document_names = COALESCE($19, document_names),
             updated_at = NOW()
         WHERE id = $11
         RETURNING *`,
        [
          displayName ?? null,
          fullName ?? null,
          bio ?? null,
          skillsArray,
          languagesArray,
          resolvedExp !== undefined && resolvedExp !== '' ? Number(resolvedExp) : null,
          specializations ?? null,
          location ?? null,
          savedPhotoUrl,
          clearPhoto,
          app.id,
          aadhaarNumber ? String(aadhaarNumber).replace(/[\s-]+/g, '') : null,
          panNumber ? String(panNumber).trim().toUpperCase() : null,
          bankName ? String(bankName).trim() : null,
          accountHolderName ? String(accountHolderName).trim() : null,
          accountNumber ? String(accountNumber).replace(/\s+/g, '') : null,
          ifscCode ? String(ifscCode).trim().toUpperCase() : null,
          upiId !== undefined ? (upiId ? String(upiId).trim() : null) : null,
          Array.isArray(documentNames) ? documentNames : null,
        ]
      );

      // If user profile is linked, sync public astrologer profile
      if (app.user_id) {
        const specsArray: string[] | null = Array.isArray(specializations)
          ? specializations
          : typeof specializations === 'string' && specializations.trim()
          ? specializations.split(',').map((s: string) => s.trim()).filter(Boolean)
          : skills
          ? skillsArray
          : null;

        await queryPostgres(
          `UPDATE astrologer_profiles
           SET display_name = COALESCE($1, display_name),
               bio = COALESCE($2, bio),
               specializations = COALESCE($3, specializations),
               experience_years = COALESCE($4, experience_years),
               languages = COALESCE($5, languages),
               per_minute_rate = COALESCE($6, per_minute_rate),
               call_per_minute_rate = COALESCE($7, call_per_minute_rate),
               is_muhurat_eligible = COALESCE($8, is_muhurat_eligible),
               is_chat_enabled = COALESCE($9, is_chat_enabled),
               is_call_enabled = COALESCE($10, is_call_enabled),
               updated_at = NOW()
           WHERE id = $11`,
          [
            displayName ?? null,
            bio ?? null,
            specsArray,
            resolvedExp !== undefined && resolvedExp !== '' ? Number(resolvedExp) : null,
            languages ? languagesArray : null,
            chatRate !== undefined && chatRate !== '' ? Number(chatRate) : null,
            callRate !== undefined && callRate !== '' ? Number(callRate) : null,
            isMuhuratEligible !== undefined ? Boolean(isMuhuratEligible) : null,
            isChatEnabled !== undefined ? Boolean(isChatEnabled) : null,
            isCallEnabled !== undefined ? Boolean(isCallEnabled) : null,
            app.user_id,
          ]
        );

        if (clearPhoto) {
          await queryPostgres('UPDATE profiles SET avatar_url = NULL, updated_at = NOW() WHERE id = $1', [app.user_id]);
        } else if (savedPhotoUrl || fullName || displayName) {
          await queryPostgres(
            `INSERT INTO profiles (id, full_name, avatar_url, updated_at)
             VALUES ($1, $2, $3, NOW())
             ON CONFLICT (id) DO UPDATE SET
               full_name = COALESCE(EXCLUDED.full_name, profiles.full_name),
               avatar_url = COALESCE(EXCLUDED.avatar_url, profiles.avatar_url),
               updated_at = NOW()`,
            [app.user_id, fullName || displayName || null, savedPhotoUrl]
          );
        }
      }

      // Audit log
      await queryPostgres(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
         VALUES ($1, 'admin_edit_astrologer_profile', 'astrologer_application', $2, $3)`,
        [adminId, app.id, JSON.stringify({ applicationId: app.application_id, updatedFields: req.body })]
      );

      res.status(200).json({
        success: true,
        message: 'Astrologer profile updated successfully',
        data: updatedApp,
      });
    } catch (err: any) {
      console.error('[AstrologerApplications.updateApplication] Error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  }
}
