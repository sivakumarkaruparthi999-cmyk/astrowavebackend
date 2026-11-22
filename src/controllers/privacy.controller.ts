import { Request, Response } from 'express';

export class PrivacyController {
  static getPrivacyPolicy(_req: Request, res: Response): void {
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>AstroWave — Privacy Policy</title>
  <meta name="description" content="Privacy Policy for AstroWave Talk to Astrologers and AstroWave Astrologer Partner App. Google Play Developer Policy & Data Safety Compliant.">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;600&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #FAFAF9;
      --card-bg: #FFFFFF;
      --border: #E7E5E4;
      --primary: #D97706;
      --primary-dark: #78350F;
      --primary-light: #FEF3C7;
      --text: #1C1917;
      --text-muted: #57534E;
      --box-bg: #F5F7FF;
      --box-border: #E0E7FF;
      --box-text: #1E1B4B;
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    body {
      font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background-color: var(--bg);
      color: var(--text);
      line-height: 1.65;
      padding: 2.5rem 1rem;
    }
    .container {
      max-width: 860px;
      margin: 0 auto;
    }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 24px;
      padding: 2.5rem;
      box-shadow: 0 4px 20px -2px rgba(0, 0, 0, 0.05);
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: var(--primary-light);
      color: #92400E;
      border: 1px solid #FDE68A;
      font-size: 0.75rem;
      font-weight: 700;
      padding: 4px 12px;
      border-radius: 9999px;
      margin-bottom: 1.25rem;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    h1 {
      font-size: 2rem;
      font-weight: 800;
      color: var(--primary-dark);
      letter-spacing: -0.02em;
      margin-bottom: 0.5rem;
    }
    .meta {
      font-size: 0.85rem;
      color: #78716C;
      margin-bottom: 1.5rem;
      padding-bottom: 1.25rem;
      border-bottom: 1px solid #F5F5F4;
    }
    .meta strong {
      color: var(--text);
    }
    p {
      margin-bottom: 1rem;
      color: var(--text-muted);
      font-size: 0.95rem;
    }
    h2 {
      font-size: 1.2rem;
      font-weight: 700;
      color: var(--text);
      margin-top: 1.75rem;
      margin-bottom: 0.75rem;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    h2 span.num {
      color: var(--primary);
    }
    h3 {
      font-size: 0.85rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--primary-dark);
      margin-top: 1.25rem;
      margin-bottom: 0.5rem;
    }
    ul {
      margin-left: 1.5rem;
      margin-bottom: 1.25rem;
    }
    li {
      margin-bottom: 0.5rem;
      font-size: 0.925rem;
      color: var(--text-muted);
    }
    li strong {
      color: var(--text);
    }
    code {
      font-family: 'JetBrains Mono', monospace;
      background: var(--primary-light);
      color: #B45309;
      padding: 2px 6px;
      border-radius: 4px;
      font-size: 0.85em;
    }
    .permissions-box {
      background: var(--box-bg);
      border: 1px solid var(--box-border);
      border-radius: 16px;
      padding: 1.5rem;
      margin: 1.25rem 0;
    }
    .perm-item {
      padding: 0.75rem 0;
      border-bottom: 1px solid rgba(224, 231, 255, 0.7);
      font-size: 0.9rem;
      color: var(--box-text);
    }
    .perm-item:first-child {
      padding-top: 0;
    }
    .perm-item:last-child {
      padding-bottom: 0;
      border-bottom: none;
    }
    .contact-box {
      background: #FFFBEB;
      border: 1px solid #FDE68A;
      border-radius: 16px;
      padding: 1.5rem;
      margin-top: 1rem;
      font-size: 0.925rem;
      color: #78350F;
    }
    .contact-box strong {
      color: #92400E;
    }
    a {
      color: var(--primary);
      text-decoration: underline;
    }
    footer {
      text-align: center;
      margin-top: 2rem;
      font-size: 0.8rem;
      color: #A8A29E;
    }
    @media (max-width: 640px) {
      body {
        padding: 1.25rem 0.75rem;
      }
      .card {
        padding: 1.5rem;
        border-radius: 16px;
      }
      h1 {
        font-size: 1.6rem;
      }
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="card">
      <div class="badge">
        🛡️ Google Play Developer Policy & Data Safety Compliant
      </div>
      <h1>AstroWave — Privacy Policy</h1>
      <div class="meta">
        Effective Date: <strong>November 21, 2026</strong> | Last Updated: <strong>November 21, 2026</strong>
      </div>

      <p>
        Welcome to <strong>AstroWave</strong> ("we", "our", or "us"), operated by <strong>Astrowave Spiritual Technologies Pvt. Ltd.</strong> This Privacy Policy governs your use of our mobile applications and services, specifically:
      </p>

      <ul>
        <li><strong>AstroWave — Talk to Astrologers</strong> (Customer App, Application ID: <code>Astro.wave_1</code>)</li>
        <li><strong>AstroWave Astrologer Partner App</strong> (Practitioner App, Application ID: <code>com.astro.astrologer</code>)</li>
        <li>Web platform and backend services located at <a href="https://astrowavebackend-production.up.railway.app" target="_blank" rel="noopener">astrowavebackend-production.up.railway.app</a></li>
      </ul>

      <p>
        We are dedicated to safeguarding your privacy and personal data. This Privacy Policy transparently explains how we collect, use, process, share, retain, and protect your information in strict compliance with the <strong>Google Play Store Developer Program Policies</strong>, the <strong>Google Play Data Safety</strong> requirements, and applicable data protection regulations.
      </p>

      <h2><span class="num">1.</span> Applications Covered by This Policy</h2>
      <p>This policy applies equally to users of our consumer application and our verified astrologer practitioners:</p>
      <ul>
        <li><strong>Seekers / Customers:</strong> Individuals seeking astrological consultations, Kundli chart analysis, tarot readings, and spiritual guidance.</li>
        <li><strong>Astrologers / Practitioners:</strong> Independent Vedic scholars, tarot readers, and spiritual counselors who provide verified consultations on our platform.</li>
      </ul>

      <h2><span class="num">2.</span> Information We Collect</h2>
      <h3>A. Information You Provide Directly</h3>
      <ul>
        <li><strong>Account Registration & Authentication:</strong> Mobile phone number (used for secure SMS OTP authentication) and optional Google Sign-in profile information (name and verified email address).</li>
        <li><strong>Astrological Profile Data:</strong> Full name, gender, date of birth, exact time of birth, and place of birth (city, state, country, latitude, and longitude). <em>This information is collected exclusively to compute accurate Vedic Kundli charts, planetary ephemeris alignments, and personalized horoscope forecasts.</em></li>
        <li><strong>Consultation Communications:</strong> Real-time in-app chat messages, questions, and consultation notes exchanged between seekers and astrologers.</li>
        <li><strong>Vedic Pooja & Ritual Information:</strong> Gotra, nakshatra, and delivery address details provided voluntarily when booking Vedic Pooja ceremonies or physical samagri.</li>
        <li><strong>Astrologer Verification & Credentials (Partner App Only):</strong> Government-issued identity documentation (Aadhaar / PAN / Passport), academic certificates, gurukul qualifications, professional bio, consultation experience, and bank account / UPI details for earnings disbursements.</li>
      </ul>

      <h3>B. Information Collected Automatically</h3>
      <ul>
        <li><strong>Device & Network Identifiers:</strong> Operating system version, device manufacturer, device model, network state, IP address, and unique Firebase Cloud Messaging (FCM) tokens required to deliver high-priority consultation request and incoming call alerts.</li>
        <li><strong>App Performance & Diagnostics:</strong> Crash logs, latency metrics, and engagement statistics collected via Firebase Analytics to ensure system reliability and stability.</li>
        <li><strong>Transaction Records:</strong> Recharge amounts, billing timestamps, wallet balance adjustments, and gateway transaction IDs. <em>We never store credit card numbers, debit card numbers, or CVVs. All transactions are securely processed by PCI-DSS Level 1 compliant gateway partners (Razorpay) and Google Play In-App Billing.</em></li>
      </ul>

      <h2><span class="num">3.</span> Sensitive Android Permissions & How They Are Used</h2>
      <p>Our applications request only the minimum Android runtime permissions essential for providing live consultations and core features:</p>

      <div class="permissions-box">
        <div class="perm-item">
          <strong>🎙️ Microphone (RECORD_AUDIO):</strong> Required strictly during user-initiated live voice and video consultations between users and astrologers via WebRTC. Audio streams are encrypted end-to-end and transmitted in real-time. We do <strong>NOT</strong> record or eavesdrop on consultations without explicit mutual consent. Microphone access terminates immediately when the call ends.
        </div>
        <div class="perm-item">
          <strong>📷 Camera (CAMERA):</strong> Required strictly during live video consultations (user-initiated) and when uploading astrologer verification documents or profile avatars. Camera access terminates immediately when the consultation or capture completes.
        </div>
        <div class="perm-item">
          <strong>🔔 Notifications (POST_NOTIFICATIONS):</strong> Required on Android 13+ to notify you of incoming calls from astrologers, consultation booking acceptances, chat messages, and important wallet updates. You can manage notification preferences at any time in system settings.
        </div>
        <div class="perm-item">
          <strong>📍 Location (ACCESS_COARSE_LOCATION / ACCESS_FINE_LOCATION):</strong> Used solely with user approval to automatically resolve geographic latitude, longitude, and timezone coordinates required for accurate Vedic Kundli planetary calculations. Location is never tracked continuously or used for advertising.
        </div>
      </div>

      <h2><span class="num">4.</span> Purpose and Legal Basis for Data Processing</h2>
      <p>We process personal information exclusively for the following lawful business and operational purposes:</p>
      <ul>
        <li>To calculate individualized Vedic Kundli charts, Dasha timelines, Panchang data, and horoscope interpretations.</li>
        <li>To connect seekers and astrologers via encrypted real-time chat, voice, and video consultations.</li>
        <li>To manage user digital wallet balances and maintain transparent, authoritative per-minute consultation billing.</li>
        <li>To verify practitioner credentials, qualifications, and background before granting verified astrologer status.</li>
        <li>To deliver push notifications regarding consultation requests, appointment status, and service alerts.</li>
        <li>To prevent fraudulent transactions, spam, harassment, and violations of our User-Generated Content (UGC) safety policies.</li>
      </ul>

      <h2><span class="num">5.</span> Third-Party Services & Data Sharing</h2>
      <p>We never sell, rent, or trade your personal data. We disclose information only to vetted third-party service providers essential for platform operations:</p>
      <ul>
        <li><strong>Cloud & Database Hosting:</strong> Railway (backend application servers and managed PostgreSQL databases hosted in secure data centers).</li>
        <li><strong>Authentication & Messaging:</strong> Google Identity Services (Google Sign-In) and Google Firebase (Authentication, FCM push notifications, Crashlytics diagnostics).</li>
        <li><strong>Payment Processing:</strong> Razorpay and Google Play In-App Billing for processing wallet recharges under strict PCI-DSS Level 1 compliance.</li>
        <li><strong>Real-Time Communications:</strong> WebRTC peer connections and STUN/TURN relays for real-time encrypted voice and video streaming.</li>
        <li><strong>Legal Compliance:</strong> We may disclose records if strictly required by applicable law, court order, or governmental authority.</li>
      </ul>

      <h2><span class="num">6.</span> Data Retention & Account Deletion (Google Play Data Safety)</h2>
      <p>In full compliance with Google Play Store Data Safety requirements:</p>
      <ul>
        <li><strong>Retention Period:</strong> We retain user profile data and consultation history only as long as your account remains active or as needed to provide services and comply with financial auditing regulations.</li>
        <li><strong>User Right to Deletion:</strong> You have the right to request permanent deletion of your account and all associated personal data (including profile information, Kundli charts, and chat history) at any time.</li>
        <li><strong>How to Request Deletion:</strong> You can initiate account deletion directly within the mobile application settings (<em>Settings &gt; Account &gt; Delete Account</em>) or by emailing our Data Protection Officer at <a href="mailto:privacy@astrowave.app">privacy@astrowave.app</a>. Deletion requests are processed within 30 days.</li>
      </ul>

      <h2><span class="num">7.</span> Data Security Measures</h2>
      <p>We employ rigorous industry-standard safeguards to protect your personal data:</p>
      <ul>
        <li><strong>Encryption in Transit:</strong> All data transmitted between client applications and backend servers is secured via Transport Layer Security (TLS 1.3 / HTTPS).</li>
        <li><strong>Encryption at Rest:</strong> Sensitive database records, identity documents, and credentials are encrypted using AES-256 bit encryption.</li>
        <li><strong>Role-Based Access Control (RBAC):</strong> Strict internal access controls limit data visibility strictly to authorized personnel and verified practitioners.</li>
      </ul>

      <h2><span class="num">8.</span> Children's Privacy</h2>
      <p>
        Our services are not directed to individuals under the age of 18 ("Children"). We do not knowingly collect personally identifiable information from children under 18. If a parent or guardian discovers that their child has provided us with personal information, please contact us immediately, and we will promptly delete the data.
      </p>

      <h2><span class="num">9.</span> Changes to This Privacy Policy</h2>
      <p>
        We may update our Privacy Policy periodically to reflect technological advancements, operational changes, or regulatory requirements. We will notify you of any material changes by posting the updated policy on this page with a revised "Last Updated" date and via an in-app notice.
      </p>

      <h2><span class="num">10.</span> Contact Us & Grievance Officer</h2>
      <p>
        For any questions, concerns, or grievances regarding this Privacy Policy or your personal data rights, please contact our designated Grievance Officer:
      </p>

      <div class="contact-box">
        <p><strong>Astrowave Spiritual Technologies Pvt. Ltd.</strong></p>
        <p>Attention: Grievance Officer / Data Protection Officer</p>
        <p>Email: <a href="mailto:privacy@astrowave.app">privacy@astrowave.app</a> / <a href="mailto:support@astrowave.app">support@astrowave.app</a></p>
        <p>Official Portal: <a href="https://astrowavebackend-production.up.railway.app" target="_blank" rel="noopener">https://astrowavebackend-production.up.railway.app</a></p>
      </div>
    </div>

    <footer>
      © ${new Date().getFullYear()} Astrowave Spiritual Technologies Pvt. Ltd. All rights reserved.
    </footer>
  </div>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(html);
  }
}
