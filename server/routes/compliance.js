import express from 'express';
import crypto from 'node:crypto';
import db from '../db.js';
import { authenticate, requireRole, audit } from '../auth.js';
import { governmentIntegrationStatus } from '../governmentIntegration.js';

const router = express.Router();
const CV_SERVICE_URL = process.env.CV_SERVICE_URL || 'http://127.0.0.1:8000';
const testOtps = new Map();

const PII_KEY = process.env.PII_ENCRYPTION_KEY
  ? Buffer.from(process.env.PII_ENCRYPTION_KEY, 'hex')
  : null;

function now() {
  return new Date().toISOString();
}

function normalizeRegistration(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function isIndianPlate(value) {
  return /^[A-Z]{2}[0-9]{2}[A-Z]{1,2}[0-9]{4}$/.test(normalizeRegistration(value));
}

function normalizeMobile(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return /^[6-9][0-9]{9}$/.test(digits) ? digits : null;
}

function maskMobile(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 4 ? `XXXXXX${digits.slice(-4)}` : 'XXXXXX';
}

function hashValue(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function encryptPii(value) {
  if (!value) return null;
  if (!PII_KEY || PII_KEY.length !== 32) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', PII_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return `enc:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptPii(value) {
  if (!value) return null;
  if (!String(value).startsWith('enc:')) return value;
  if (!PII_KEY || PII_KEY.length !== 32) return null;
  const [, ivHex, tagHex, encryptedHex] = String(value).split(':');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', PII_KEY, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([
      decipher.update(Buffer.from(encryptedHex, 'hex')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}

function smsProviderStatus() {
  const provider = String(process.env.SMS_PROVIDER || 'none').toLowerCase();
  if (provider === 'webhook') {
    return process.env.SMS_WEBHOOK_URL
      ? { provider, enabled: true, status: 'CONFIGURED' }
      : { provider, enabled: false, status: 'BLOCKED', reason: 'SMS_WEBHOOK_URL is not configured.' };
  }
  if (provider === 'console') {
    return process.env.NODE_ENV !== 'production' && process.env.LANELENS_ALLOW_CONSOLE_SMS === 'true'
      ? { provider, enabled: true, status: 'LOCAL TEST ONLY' }
      : { provider, enabled: false, status: 'BLOCKED', reason: 'Console SMS is disabled.' };
  }
  if (provider === 'test' && process.env.NODE_ENV === 'test') {
    return { provider, enabled: true, status: 'TEST PROVIDER' };
  }
  return {
    provider: provider || 'none',
    enabled: false,
    status: 'NOT CONFIGURED',
    reason: 'No SMS provider is configured.',
  };
}

async function sendSms({ mobile, message, otp = null, purpose = 'notification' }) {
  const provider = smsProviderStatus();
  if (!provider.enabled) {
    const error = new Error(provider.reason || 'SMS provider is not configured.');
    error.code = 'SMS_BLOCKED';
    error.status = 503;
    error.provider = provider.provider;
    throw error;
  }
  const mobileHash = hashValue(mobile);
  if (provider.provider === 'test') {
    testOtps.set(mobileHash, otp);
    return { status: 'TEST_PROVIDER', reference: `TEST-${mobileHash.slice(0, 8)}` };
  }
  if (provider.provider === 'console') {
    console.info(`[LOCAL TEST SMS] to=${maskMobile(mobile)} purpose=${purpose} reference=${mobileHash.slice(0, 8)}`);
    return { status: 'LOCAL_TEST_ONLY', reference: `CONSOLE-${mobileHash.slice(0, 8)}` };
  }
  const response = await fetch(process.env.SMS_WEBHOOK_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(process.env.SMS_API_KEY ? { Authorization: `Bearer ${process.env.SMS_API_KEY}` } : {}),
    },
    body: JSON.stringify({ to: mobile, message, purpose, reference: mobileHash.slice(0, 12) }),
    signal: AbortSignal.timeout(10000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !['sent', 'accepted', 'queued', 'delivered'].includes(String(payload.status || '').toLowerCase())) {
    const error = new Error('SMS provider did not confirm delivery.');
    error.status = 502;
    error.provider = 'webhook';
    throw error;
  }
  return { status: payload.status, reference: payload.id || payload.messageId || null };
}

export function getTestOtp(mobile) {
  return testOtps.get(hashValue(mobile)) || null;
}

function formatOwner(row) {
  return {
    id: row.id,
    registrationNumber: row.registration_number,
    vehicleType: row.vehicle_type,
    ownerName: row.owner_name,
    mobileMasked: maskMobile(decryptPii(row.mobile_number) || row.mobile_hash.slice(-10)),
    emailMasked: row.email_address ? 'MASKED' : null,
    consentConfirmed: Boolean(row.consent_confirmed),
    verificationStatus: row.verification_status,
    verifiedAt: row.verified_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function matchOwnerByRegistration(registration) {
  const normalized = normalizeRegistration(registration);
  if (!isIndianPlate(normalized)) {
    return { status: 'UNMATCHED', registrationId: null, owner: null };
  }
  const matches = db.prepare(`
    SELECT * FROM owner_registrations
    WHERE registration_number = ? COLLATE NOCASE
  `).all(normalized);
  if (matches.length === 0) return { status: 'UNMATCHED', registrationId: null, owner: null };
  if (matches.length > 1) return { status: 'DUPLICATE', registrationId: null, owner: null };
  const owner = matches[0];
  const status = owner.verification_status === 'VERIFIED' && owner.consent_confirmed
    ? 'MATCHED VERIFIED'
    : 'MATCHED UNVERIFIED';
  return { status, registrationId: owner.id, owner };
}

router.post('/owner-registrations', async (req, res) => {
  const registrationNumber = normalizeRegistration(req.body?.registrationNumber);
  const vehicleType = String(req.body?.vehicleType || '').trim();
  const ownerName = String(req.body?.ownerName || '').trim();
  const mobile = normalizeMobile(req.body?.mobileNumber);
  const email = String(req.body?.emailAddress || '').trim().slice(0, 200) || null;
  const consent = req.body?.consentConfirmed === true;
  const consentText = String(req.body?.consentText || '').trim().slice(0, 500);

  if (!isIndianPlate(registrationNumber)) {
    return res.status(400).json({ error: 'Enter a valid Indian registration number.' });
  }
  if (!vehicleType || !ownerName || ownerName.length > 120) {
    return res.status(400).json({ error: 'Vehicle type and owner name are required.' });
  }
  if (!mobile) {
    return res.status(400).json({ error: 'Enter a valid Indian mobile number.' });
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Enter a valid email address or leave it blank.' });
  }
  if (!consent || consentText.length < 10) {
    return res.status(400).json({ error: 'Explicit authorization confirmation is required.' });
  }
  if (!PII_KEY || PII_KEY.length !== 32) {
    return res.status(503).json({
      status: 'BLOCKED',
      error: 'Owner registration is BLOCKED until PII_ENCRYPTION_KEY is configured.',
    });
  }
  if (!smsProviderStatus().enabled) return res.status(503).json({ status: 'BLOCKED', error: 'Owner registration is unavailable until an SMS provider is configured.' });
  const mobileHash = hashValue(mobile);
  if (db.prepare('SELECT id FROM owner_registrations WHERE mobile_hash = ?').get(mobileHash)) {
    return res.status(409).json({ error: 'This mobile number is already registered.' });
  }
  if (db.prepare('SELECT id FROM owner_registrations WHERE registration_number = ? COLLATE NOCASE').get(registrationNumber)) {
    return res.status(409).json({ error: 'This vehicle is already registered.' });
  }

  const timestamp = now();
  const encryptedMobile = encryptPii(mobile);
  const result = db.prepare(`
    INSERT INTO owner_registrations (
      registration_number, vehicle_type, owner_name, mobile_number, mobile_hash,
      email_address, consent_confirmed, consent_text, consent_at,
      verification_status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 'PENDING OTP', ?, ?)
  `).run(
    registrationNumber,
    vehicleType,
    ownerName,
    encryptedMobile,
    mobileHash,
    email ? encryptPii(email) : null,
    consentText,
    timestamp,
    timestamp,
    timestamp
  );
  const registrationId = Number(result.lastInsertRowid);

  const otp = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const expiresAt = new Date(Date.now() + 10 * 60000).toISOString();
  let delivery = { status: 'BLOCKED', reference: null, error: null, provider: smsProviderStatus().provider };
  try {
    const sent = await sendSms({
      mobile,
      otp,
      purpose: 'owner-verification',
      message: `LaneLens verification code: ${otp}. Valid for 10 minutes. Do not share this code.`,
    });
    delivery = { ...delivery, ...sent };
  } catch (error) {
    // Avoid leaving a permanently blocked pending registration after a transport failure.
    db.prepare('DELETE FROM owner_registrations WHERE id = ?').run(registrationId);
    return res.status(503).json({ status: 'BLOCKED', error: 'OTP could not be delivered. Please retry later.' });
  }

  db.prepare(`
    INSERT INTO owner_verifications (
      registration_id, mobile_number, otp_hash, expires_at, provider,
      delivery_status, provider_reference, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    registrationId,
    encryptedMobile,
    hashValue(otp),
    expiresAt,
    delivery.provider,
    delivery.status,
    delivery.reference,
    timestamp
  );

  const row = db.prepare('SELECT * FROM owner_registrations WHERE id = ?').get(registrationId);
  audit(req, 'OWNER_REGISTRATION_CREATED', 'owner_registration', registrationId, {
    registrationNumber,
    otpDelivery: delivery.status,
  });
  return res.status(201).json({
    registration: formatOwner(row),
    verification: {
      status: delivery.status === 'BLOCKED' ? 'BLOCKED' : 'OTP SENT',
      provider: delivery.provider,
      reason: delivery.error || null,
      expiresAt,
    },
    notice: 'Self-registration is an authorized owner-managed fallback, not official government ownership verification.',
  });
});

router.post('/owner-registrations/:id/verify-otp', (req, res) => {
  const id = Number(req.params.id);
  const otp = String(req.body?.otp || '').replace(/\D/g, '');
  const registration = db.prepare('SELECT * FROM owner_registrations WHERE id = ?').get(id);
  if (!registration) return res.status(404).json({ error: 'Registration not found.' });
  if (registration.verification_status === 'VERIFIED') {
    return res.status(409).json({ error: 'This registration is already verified.' });
  }
  const challenge = db.prepare(`
    SELECT * FROM owner_verifications
    WHERE registration_id = ? AND verified_at IS NULL
    ORDER BY id DESC LIMIT 1
  `).get(id);
  if (!challenge) return res.status(409).json({ error: 'No active verification challenge.' });
  if (Date.parse(challenge.expires_at) <= Date.now()) {
    return res.status(410).json({ error: 'Verification code expired. Request a new code.' });
  }
  if (challenge.attempts >= 5) {
    return res.status(429).json({ error: 'Too many verification attempts. Request a new code.' });
  }
  db.prepare('UPDATE owner_verifications SET attempts = attempts + 1 WHERE id = ?').run(challenge.id);
  if (otp.length !== 6 || hashValue(otp) !== challenge.otp_hash) {
    return res.status(400).json({ error: 'Incorrect verification code.' });
  }
  const ownerToken = crypto.randomBytes(32).toString('hex');
  const timestamp = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      UPDATE owner_verifications
      SET verified_at = ?, otp_hash = ?
      WHERE id = ?
    `).run(timestamp, hashValue(`used:${ownerToken}`), challenge.id);
    db.prepare(`
      UPDATE owner_registrations
      SET verification_status = 'VERIFIED', verified_at = ?, owner_session_hash = ?, updated_at = ?
      WHERE id = ?
    `).run(timestamp, hashValue(ownerToken), timestamp, id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: 'Failed to verify registration.' });
  }
  audit(req, 'OWNER_OTP_VERIFIED', 'owner_registration', id, { registrationNumber: registration.registration_number });
  return res.json({
    registration: formatOwner(db.prepare('SELECT * FROM owner_registrations WHERE id = ?').get(id)),
    ownerToken,
    message: 'Mobile number verified. Owner-managed registration is active.',
  });
});

router.post('/owner-registrations/:id/resend-otp', async (req, res) => {
  const id = Number(req.params.id);
  const registration = db.prepare('SELECT * FROM owner_registrations WHERE id = ?').get(id);
  if (!registration) return res.status(404).json({ error: 'Registration not found.' });
  if (registration.verification_status === 'VERIFIED') {
    return res.status(409).json({ error: 'This registration is already verified.' });
  }
  const challenge = db.prepare(`
    SELECT * FROM owner_verifications
    WHERE registration_id = ? AND verified_at IS NULL
    ORDER BY id DESC LIMIT 1
  `).get(id);
  if (!challenge) {
    return res.status(409).json({ error: 'No active verification challenge.' });
  }
  if (challenge.attempts >= 5) {
    return res.status(429).json({ error: 'Too many verification attempts. Start a new registration.' });
  }
  const sentAt = Date.parse(challenge.created_at);
  if (Number.isFinite(sentAt) && Date.now() - sentAt < 60000) {
    return res.status(429).json({ error: 'Wait at least one minute before requesting another code.' });
  }
  // Claim the resend before the external call, preserving the aggregate attempt limit.
  const claim = db.prepare('UPDATE owner_verifications SET created_at = ? WHERE id = ? AND created_at = ? AND verified_at IS NULL').run(now(), challenge.id, challenge.created_at);
  if (!claim.changes) return res.status(409).json({ error: 'A resend is already in progress.' });
  const mobile = decryptPii(registration.mobile_number);
  if (!mobile) {
    return res.status(503).json({
      error: 'OTP delivery is blocked because PII_ENCRYPTION_KEY is not configured.',
      status: 'BLOCKED',
    });
  }
  const otp = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  let delivery;
  try {
    delivery = await sendSms({
      mobile,
      otp,
      purpose: 'owner-verification',
      message: `LaneLens verification code: ${otp}. Valid for 10 minutes. Do not share this code.`,
    });
  } catch (error) {
    return res.status(error.status || 503).json({ error: error.message, status: 'BLOCKED' });
  }
  const expiresAt = new Date(Date.now() + 10 * 60000).toISOString();
  const update = db.prepare(`
    UPDATE owner_verifications
    SET otp_hash = ?, expires_at = ?, provider = ?, delivery_status = ?,
        provider_reference = ?
    WHERE id = ? AND verified_at IS NULL
  `).run(
    hashValue(otp),
    expiresAt,
    delivery.provider,
    delivery.status,
    delivery.reference,
    challenge.id
  );
  if (!update.changes) {
    return res.status(409).json({ error: 'Verification challenge changed. Request a new code.' });
  }
  audit(req, 'OWNER_OTP_RESENT', 'owner_registration', id, {});
  return res.json({ status: delivery.status, provider: delivery.provider, expiresAt });
});

function authorizeOwner(req, res, next) {
  if (req.user && ['admin', 'reviewer'].includes(req.user.role)) return next();
  const token = String(req.headers['x-owner-token'] || '');
  const id = Number(req.params.id);
  const registration = db.prepare('SELECT * FROM owner_registrations WHERE id = ?').get(id);
  if (!registration) return res.status(404).json({ error: 'Registration not found.' });
  if (!token || !registration.owner_session_hash || hashValue(token) !== registration.owner_session_hash) {
    return res.status(403).json({ error: 'Owner verification token or reviewer permission is required.' });
  }
  req.ownerRegistration = registration;
  return next();
}

router.get('/owner-registrations', authenticate, requireRole('viewer'), (_req, res) => {
  const rows = db.prepare('SELECT * FROM owner_registrations ORDER BY id DESC').all();
  res.json({ registrations: rows.map(formatOwner) });
});

router.patch('/owner-registrations/:id', authenticate, authorizeOwner, (req, res) => {
  const current = req.ownerRegistration || db.prepare('SELECT * FROM owner_registrations WHERE id = ?').get(Number(req.params.id));
  if (!current) return res.status(404).json({ error: 'Registration not found.' });
  const vehicleType = String(req.body?.vehicleType ?? current.vehicle_type).trim();
  const ownerName = String(req.body?.ownerName ?? current.owner_name).trim();
  const emailRaw = req.body?.emailAddress;
  if (!vehicleType || !ownerName || ownerName.length > 120) return res.status(400).json({ error: 'Vehicle type and owner name are required.' });
  const email = emailRaw === '' ? null : String(emailRaw || decryptPii(current.email_address) || '').trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Enter a valid email address or leave it blank.' });
  }
  db.prepare(`
    UPDATE owner_registrations
    SET vehicle_type = ?, owner_name = ?, email_address = ?, updated_at = ?
    WHERE id = ?
  `).run(vehicleType, ownerName, email ? encryptPii(email) : null, now(), current.id);
  audit(req, 'OWNER_REGISTRATION_UPDATED', 'owner_registration', current.id, { registrationNumber: current.registration_number });
  res.json({ registration: formatOwner(db.prepare('SELECT * FROM owner_registrations WHERE id = ?').get(current.id)) });
});

router.delete('/owner-registrations/:id', authenticate, authorizeOwner, (req, res) => {
  const current = req.ownerRegistration || db.prepare('SELECT * FROM owner_registrations WHERE id = ?').get(Number(req.params.id));
  if (!current) return res.status(404).json({ error: 'Registration not found.' });
  db.prepare('DELETE FROM owner_registrations WHERE id = ?').run(current.id);
  audit(req, 'OWNER_REGISTRATION_REMOVED', 'owner_registration', current.id, { registrationNumber: current.registration_number });
  res.json({ message: 'Owner registration removed.' });
});

async function governmentStatus() {
  return governmentIntegrationStatus();
}

router.get('/integrations', authenticate, requireRole('viewer'), async (_req, res) => {
  let ocr = { status: 'NOT CONFIGURED', reason: 'CV service OCR status unavailable.' };
  try {
    const response = await fetch(`${CV_SERVICE_URL}/ocr-status`, { signal: AbortSignal.timeout(5000) });
    if (response.ok) ocr = await response.json();
  } catch {
    // Keep the blocked status explicit.
  }
  res.json({
    government: await governmentStatus(),
    sms: smsProviderStatus(),
    ocr,
    piEncryption: PII_KEY && PII_KEY.length === 32 ? 'CONFIGURED' : 'BLOCKED',
    notificationPolicy: {
      internalRecordLabel: 'INTERNAL VIOLATION RECORD',
      officialChallanRequiresAuthority: true,
      unverifiedRecipientsBlocked: true,
      expiringEvidenceLinksRequired: true,
    },
  });
});

router.get('/fine-rules', authenticate, requireRole('viewer'), (_req, res) => {
  res.json({ rules: db.prepare('SELECT * FROM fine_rules ORDER BY id DESC').all() });
});

router.post('/fine-rules', authenticate, requireRole('admin'), (req, res) => {
  const ruleCode = String(req.body?.ruleCode || '').trim().toUpperCase();
  const vehicleCategory = String(req.body?.vehicleCategory || '').trim();
  const description = String(req.body?.description || '').trim();
  const legalSource = String(req.body?.legalSource || '').trim();
  const effectiveFrom = String(req.body?.effectiveFrom || '').trim();
  const amount = req.body?.amount == null || req.body?.amount === '' ? null : Number(req.body.amount);
  if (!ruleCode || !vehicleCategory || !description || !legalSource || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) {
    return res.status(400).json({ error: 'Rule code, category, description, verified source and effective date are required.' });
  }
  if (amount !== null && (!Number.isFinite(amount) || amount < 0)) {
    return res.status(400).json({ error: 'Fine amount must be zero or positive, or omitted when unknown.' });
  }
  try {
    const result = db.prepare(`
      INSERT INTO fine_rules (
        rule_code, vehicle_category, description, amount, currency, legal_source,
        effective_from, effective_to, active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      ruleCode,
      vehicleCategory,
      description,
      amount,
      String(req.body?.currency || 'INR').trim().slice(0, 8),
      legalSource,
      effectiveFrom,
      String(req.body?.effectiveTo || '').trim() || null,
      now(),
      now()
    );
    audit(req, 'FINE_RULE_CREATED', 'fine_rule', result.lastInsertRowid, { ruleCode, amount });
    res.status(201).json({ rule: db.prepare('SELECT * FROM fine_rules WHERE id = ?').get(result.lastInsertRowid) });
  } catch (error) {
    res.status(409).json({ error: 'Fine rule could not be saved.', details: error.message });
  }
});

export function resolveFineRule(vehicleCategory, capturedAt) {
  const timestamp = Date.parse(capturedAt) ? capturedAt : now();
  return db.prepare(`
    SELECT * FROM fine_rules
    WHERE active = 1
      AND (vehicle_category = ? COLLATE NOCASE OR vehicle_category = 'ANY')
      AND effective_from <= ?
      AND (effective_to IS NULL OR effective_to >= ?)
    ORDER BY CASE WHEN vehicle_category = ? COLLATE NOCASE THEN 0 ELSE 1 END, id DESC
    LIMIT 1
  `).get(vehicleCategory, timestamp.slice(0, 10), timestamp.slice(0, 10), vehicleCategory) || null;
}

router.post('/violations/:id/notify', authenticate, requireRole('reviewer'), async (req, res) => {
  const id = Number(req.params.id);
  const violation = db.prepare('SELECT * FROM violations WHERE id = ?').get(id);
  if (!violation) return res.status(404).json({ error: 'Violation not found.' });
  if (violation.status !== 'Approved') {
    return res.status(409).json({ error: 'Only accepted violation records can generate notifications.' });
  }
  if (violation.owner_match_status !== 'MATCHED VERIFIED' || !violation.owner_registration_id) {
    return res.status(409).json({ error: 'Notification blocked: no verified, authorized owner match.' });
  }
  const owner = db.prepare('SELECT * FROM owner_registrations WHERE id = ?').get(violation.owner_registration_id);
  const mobile = decryptPii(owner?.mobile_number);
  if (!mobile) {
    return res.status(503).json({ error: 'Notification blocked: owner contact is unavailable.', status: 'BLOCKED' });
  }
  const existing = db.prepare(`
    SELECT * FROM notification_deliveries WHERE violation_id = ? AND channel = 'SMS'
  `).get(id);
  const confirmedStatuses = new Set([
    'sent', 'accepted', 'queued', 'delivered', 'LOCAL_TEST_ONLY', 'TEST_PROVIDER',
  ]);
  if (existing && confirmedStatuses.has(existing.status)) {
    return res.status(409).json({ error: 'Notification already recorded for this violation.', delivery: existing });
  }
  const challan = db.prepare('SELECT * FROM challans WHERE violation_id = ?').get(id);
  const messageParts = [
    `Vehicle ${violation.registration_number || 'registration pending'}`,
    `Reason: ${violation.violation_reason || 'Overspeed'}`,
    `Measured ${violation.measured_speed_kmh} km/h against ${violation.applicable_limit_kmh} km/h limit`,
    `Reference: ${challan?.reference || violation.violation_code}`,
    `Date: ${violation.captured_at}`,
    'Evidence is available through the secure reviewer portal only.',
  ];
  const provider = smsProviderStatus();
  let delivery = {
    status: provider.enabled ? 'PENDING' : 'BLOCKED',
    reference: null,
    error: provider.reason || null,
  };
  let attempts = existing?.attempts || 0;
  if (provider.enabled) {
    try {
      attempts += 1;
      const sent = await sendSms({ mobile, message: messageParts.join('. '), purpose: 'violation-notification' });
      delivery = { status: sent.status, reference: sent.reference, error: null };
    } catch (error) {
      delivery = { status: 'FAILED', reference: null, error: error.message };
    }
  }

  if (existing) {
    db.prepare(`
      UPDATE notification_deliveries
      SET provider = ?, recipient_hash = ?, recipient_masked = ?, status = ?, provider_reference = ?,
          attempts = ?, last_error = ?, sent_at = ?, challan_id = ?, updated_at = ?
      WHERE id = ?
    `).run(
      provider.provider,
      hashValue(mobile),
      maskMobile(mobile),
      delivery.status,
      delivery.reference,
      attempts,
      delivery.error,
      delivery.status === 'BLOCKED' || delivery.status === 'FAILED' ? null : now(),
      challan?.id || null,
      now(),
      existing.id
    );
  } else {
    db.prepare(`
      INSERT INTO notification_deliveries (
        violation_id, challan_id, channel, provider, recipient_hash, recipient_masked,
        status, provider_reference, attempts, last_error, sent_at, created_at, updated_at
      ) VALUES (?, ?, 'SMS', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      challan?.id || null,
      provider.provider,
      hashValue(mobile),
      maskMobile(mobile),
      delivery.status,
      delivery.reference,
      attempts,
      delivery.error,
      delivery.status === 'BLOCKED' || delivery.status === 'FAILED' ? null : now(),
      now(),
      now()
    );
  }
  audit(req, 'NOTIFICATION_ATTEMPTED', 'violation', id, { status: delivery.status, provider: provider.provider });
  const record = db.prepare(`
    SELECT * FROM notification_deliveries WHERE violation_id = ? AND channel = 'SMS'
  `).get(id);
  const realProviderConfirmed = ['sent', 'accepted', 'queued', 'delivered'].includes(delivery.status);
  const testProviderAccepted = ['LOCAL_TEST_ONLY', 'TEST_PROVIDER'].includes(delivery.status);
  res.status(delivery.status === 'BLOCKED' ? 503 : delivery.status === 'FAILED' ? 502 : 200).json({
    delivery: {
      ...record,
      recipient_hash: undefined,
      sent: realProviderConfirmed,
      testProviderAccepted,
    },
    message: delivery.status === 'BLOCKED'
      ? 'SMS notification is BLOCKED until a provider is configured.'
      : delivery.status === 'FAILED'
        ? 'SMS provider did not confirm delivery.'
        : testProviderAccepted
          ? 'Test provider accepted the message. No real SMS was sent.'
          : 'SMS provider confirmed the notification.',
  });
});

router.get('/notifications', authenticate, requireRole('viewer'), (_req, res) => {
  const rows = db.prepare(`
    SELECT n.*, v.registration_number, v.violation_code
    FROM notification_deliveries n
    JOIN violations v ON v.id = n.violation_id
    ORDER BY n.id DESC
  `).all();
  res.json({
    notifications: rows.map((row) => ({
      id: row.id,
      violationCode: row.violation_code,
      registrationNumber: row.registration_number,
      provider: row.provider,
      recipientMasked: row.recipient_masked,
      status: row.status,
      attempts: row.attempts,
      lastError: row.last_error,
      sentAt: row.sent_at,
    })),
  });
});

router.get('/audit-logs', authenticate, requireRole('admin'), (req, res) => {
  const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
  res.json({
    logs: db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?').all(limit),
  });
});

export { smsProviderStatus, governmentStatus, encryptPii, decryptPii, isIndianPlate };
export default router;
