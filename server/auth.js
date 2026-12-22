import crypto from 'node:crypto';
import db from './db.js';

if (process.env.NODE_ENV === 'production' && process.env.LANELENS_AUTH_DISABLED === 'true') {
  throw new Error('Authentication cannot be disabled in production.');
}
const AUTH_DISABLED = process.env.LANELENS_AUTH_DISABLED === 'true';
const configuredSessionTtl = Number(process.env.SESSION_TTL_HOURS || 12);
const SESSION_TTL_HOURS = Number.isFinite(configuredSessionTtl) && configuredSessionTtl > 0 ? Math.min(24, configuredSessionTtl) : 12;
const ASSET_LINK_SECRET = process.env.ASSET_LINK_SECRET
  || process.env.PII_ENCRYPTION_KEY
  || process.env.ADMIN_PASSWORD;
const ASSET_LINK_TTL_SECONDS = Math.max(
  30,
  Math.min(3600, Number(process.env.ASSET_LINK_TTL_SECONDS || 300))
);

const ROLE_LEVEL = {
  viewer: 0,
  operator: 1,
  reviewer: 2,
  admin: 3,
};

function hashValue(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.startsWith('scrypt:')) return false;
  const [, salt, expected] = stored.split(':');
  if (!salt || !expected) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const expectedBuffer = Buffer.from(expected, 'hex');
  return derived.length === expectedBuffer.length && crypto.timingSafeEqual(derived, expectedBuffer);
}

function bootstrapAdmin() {
  const username = process.env.ADMIN_USERNAME;
  const password = process.env.ADMIN_PASSWORD;
  if (!username || !password) return;
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username.toLowerCase());
  if (existing) return;
  db.prepare(`
    INSERT INTO users (username, password_hash, role, created_at, updated_at)
    VALUES (?, ?, 'admin', ?, ?)
  `).run(username.toLowerCase(), hashPassword(password), new Date().toISOString(), new Date().toISOString());
}

bootstrapAdmin();

export function authStatus() {
  return {
    authRequired: !AUTH_DISABLED,
    adminConfigured: Boolean(db.prepare('SELECT id FROM users WHERE role = ? LIMIT 1').get('admin')),
    sessionTtlHours: SESSION_TTL_HOURS,
  };
}

export function issueSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 3600000).toISOString();
  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `).run(hashValue(token), userId, expiresAt, new Date().toISOString());
  return { token, expiresAt };
}

export function revokeSession(token) {
  if (!token) return;
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashValue(token));
}

export function userFromToken(token) {
  if (!token) return null;
  const row = db.prepare(`
    SELECT u.id, u.username, u.role, s.expires_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(hashValue(token));
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashValue(token));
    return null;
  }
  return { id: row.id, username: row.username, role: row.role };
}

function bearerToken(req) {
  const header = String(req.headers.authorization || '');
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  return null;
}

function stableSigningSecret() {
  if (ASSET_LINK_SECRET) return ASSET_LINK_SECRET;
  if (!globalThis.__lanelensAssetSecret) {
    globalThis.__lanelensAssetSecret = crypto.randomBytes(32).toString('hex');
  }
  return globalThis.__lanelensAssetSecret;
}

function signAssetPayload(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', stableSigningSecret())
    .update(body)
    .digest('base64url');
  return `${body}.${signature}`;
}

export function createSignedAssetUrl(req, path, ttlSeconds = ASSET_LINK_TTL_SECONDS) {
  const expiresAt = Date.now() + Math.max(30, Math.min(3600, ttlSeconds)) * 1000;
  const token = bearerToken(req);
  const payload = {
    path,
    userId: req.user?.id ?? null,
    sessionHash: token ? hashValue(token) : null,
    expiresAt,
  };
  return `${path}?asset=${signAssetPayload(payload)}`;
}

function userFromSignedAsset(req) {
  const raw = String(req.query?.asset || '');
  const separator = raw.lastIndexOf('.');
  if (separator < 1) return null;
  const body = raw.slice(0, separator);
  const signature = raw.slice(separator + 1);
  const expected = crypto.createHmac('sha256', stableSigningSecret())
    .update(body)
    .digest('base64url');
  const providedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(providedBuffer, expectedBuffer)) {
    return null;
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const requestPath = String(req.originalUrl || '').split('?')[0];
  if (payload.path !== requestPath || Number(payload.expiresAt) <= Date.now()) {
    return null;
  }
  if (!payload.sessionHash) return null;
  const user = db.prepare(`
    SELECT u.id, u.username, u.role, s.expires_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(payload.sessionHash);
  if (!user || Date.parse(user.expires_at) <= Date.now()) return null;
  if (payload.userId != null && Number(payload.userId) !== Number(user.id)) return null;
  return { id: user.id, username: user.username, role: user.role };
}

export function authenticate(req, res, next) {
  if (AUTH_DISABLED) {
    req.user = { id: null, username: 'local-development', role: 'admin' };
    return next();
  }
  const user = userFromToken(bearerToken(req)) ||
    (['GET', 'HEAD'].includes(req.method) ? userFromSignedAsset(req) : null);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  req.user = user;
  return next();
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (AUTH_DISABLED) return next();
    const actual = ROLE_LEVEL[req.user?.role] ?? -1;
    const needed = Math.min(...roles.map((role) => ROLE_LEVEL[role] ?? 99));
    if (actual < needed) {
      return res.status(403).json({ error: 'Insufficient permissions for this operation.' });
    }
    return next();
  };
}

export function audit(req, action, entityType, entityId, details = null) {
  try {
    db.prepare(`
      INSERT INTO audit_logs (
        actor_user_id, actor_username, action, entity_type, entity_id,
        details_json, ip_address, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      req?.user?.id ?? null,
      req?.user?.username ?? 'system',
      action,
      entityType,
      entityId == null ? null : String(entityId),
      details ? JSON.stringify(details) : null,
      req?.ip || null,
      new Date().toISOString()
    );
  } catch {
    // Auditing must never break the primary workflow.
  }
}

export function publicUser(user) {
  return { username: user.username, role: user.role };
}
