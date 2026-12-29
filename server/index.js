import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import { SERVER_CONFIG } from './config.js';
import operationsRouter from './routes/operations.js';
import complianceRouter, { smsProviderStatus } from './routes/compliance.js';
import db from './db.js';
import {
  authStatus,
  authenticate,
  issueSession,
  revokeSession,
  userFromToken,
  verifyPassword,
  audit,
  publicUser,
} from './auth.js';

// One worker owns this SQLite database. A restarted process cannot resume an
// in-memory CV stream. Leave the source intact for an explicit retry.
for (const table of ['processing_jobs', 'recorded_video_validations']) {
  db.prepare(`UPDATE ${table} SET status = 'Failed', error_message = ?
              WHERE status = 'Processing'`).run('Interrupted by server restart. Run analysis again.');
}

const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const corsOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
app.use(cors({
  origin: corsOrigins.length ? corsOrigins : false,
}));
app.use(express.json({ limit: '8mb' }));

if (process.env.LANELENS_SERVE_UI !== 'true') app.get('/', (_req, res) => {
  res.json({
    status: 'ok',
    project: SERVER_CONFIG.projectName,
    frontendUrl: process.env.FRONTEND_URL || null,
    healthUrl: '/api/health',
  });
});

app.get('/api/health', (_req, res) => {
  const liveCameraCount = db.prepare(
    "SELECT COUNT(*) AS count FROM cameras WHERE status = 'Active'"
  ).get().count;
  res.json({
    status: 'ok',
    project: SERVER_CONFIG.projectName,
    mode: SERVER_CONFIG.mode,
    liveMonitoringConfigured: Number(liveCameraCount) > 0,
    liveCameraCount: Number(liveCameraCount),
    auth: authStatus(),
  });
});

const authRouter = express.Router();

authRouter.get('/status', (_req, res) => {
  res.json(authStatus());
});

const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
authRouter.post('/login', (req, res) => {
  const now = Date.now();
  for (const [key, value] of loginAttempts) if (value.until <= now) loginAttempts.delete(key);
  const key = req.ip;
  if (!loginAttempts.has(key) && loginAttempts.size >= 10000) return res.status(429).json({ error: 'Login temporarily limited.' });
  const record = loginAttempts.get(key) || { count: 0, until: now + LOGIN_WINDOW_MS };
  if (record.count >= 10) {
    res.setHeader('Retry-After', String(Math.ceil((record.until - now) / 1000)));
    return res.status(429).json({ error: 'Too many login attempts. Try again later.' });
  }
  record.count++;
  loginAttempts.set(key, record);
  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const user = db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(username);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid username or password.' });
  }
  loginAttempts.delete(key);
  const session = issueSession(user.id);
  audit({ user, ip: req.ip }, 'AUTH_LOGIN', 'user', user.id, { username: user.username });
  return res.json({
    user: publicUser(user),
    token: session.token,
    expiresAt: session.expiresAt,
  });
});

authRouter.post('/logout', (req, res) => {
  const header = String(req.headers.authorization || '');
  revokeSession(header.startsWith('Bearer ') ? header.slice(7).trim() : null);
  res.json({ message: 'Session ended.' });
});

authRouter.get('/me', (req, res) => {
  const header = String(req.headers.authorization || '');
  const user = userFromToken(header.startsWith('Bearer ') ? header.slice(7).trim() : null);
  if (!user) return res.status(401).json({ error: 'Authentication required.' });
  res.json({ user: publicUser(user) });
});

app.use('/api/auth', authRouter);
app.use('/api', authenticate, operationsRouter);
// The UI operates inside the authenticated workspace. Block unserviceable registrations
// before storing personal details, while allowing retries for existing owners.
app.post('/api/owner-registrations', (_req, res, next) => {
  const sms = smsProviderStatus();
  if (!sms.enabled) return res.status(503).json({ status: 'BLOCKED', error: sms.reason });
  next();
});
app.use('/api', complianceRouter);

if (process.env.LANELENS_SERVE_UI === 'true') {
  const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
  app.use(express.static(dist));
  app.get(/^(?!\/api(?:\/|$)).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}
app.use((_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

app.use((err, _req, res, _next) => {
  const status = err.status || (err.code?.startsWith('LIMIT_') ? 413 : 500);
  res.status(status).json({
    error: status === 500 ? 'Unexpected server error.' : err.message,
  });
});

export default app;
if (process.env.LANELENS_NO_LISTEN !== 'true') app.listen(SERVER_CONFIG.port, () => {
  console.log(`${SERVER_CONFIG.projectName} backend running on http://localhost:${SERVER_CONFIG.port}`);
});
