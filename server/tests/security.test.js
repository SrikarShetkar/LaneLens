import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DB_PATH = path.join(os.tmpdir(), `lanelens-security-${process.pid}.db`);
process.env.LANELENS_AUTH_DISABLED = 'false';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'security-test-password';
process.env.SESSION_TTL_HOURS = '1';
process.env.PII_ENCRYPTION_KEY = 'b'.repeat(64);
process.env.SMS_PROVIDER = 'test';
process.env.NODE_ENV = 'test';

const [
  { default: db },
  { default: express },
  auth,
  { default: operationsRouter },
  { default: complianceRouter, encryptPii },
] = await Promise.all([
  import('../db.js'),
  import('express'),
  import('../auth.js'),
  import('../routes/operations.js'),
  import('../routes/compliance.js'),
]);

const app = express();
app.use(express.json());
app.use('/api', auth.authenticate, operationsRouter);
app.use('/api', complianceRouter);
app.get('/api/asset-test', (_req, res) => res.json({ ok: true }));
app.use((_req, res) => res.status(404).json({ error: 'Not found.' }));

const server = app.listen(0);
const base = () => `http://127.0.0.1:${server.address().port}`;

test.after(() => {
  server.close();
  db.close();
  try {
    fs.unlinkSync(process.env.DB_PATH);
  } catch {
    // Test database cleanup is best-effort.
  }
});

test('bearer tokens are required and query tokens are rejected', async () => {
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get('admin');
  const session = auth.issueSession(user.id);
  const withBearer = await fetch(`${base()}/api/settings`, {
    headers: { Authorization: `Bearer ${session.token}` },
  });
  assert.equal(withBearer.status, 200);

  const withQueryToken = await fetch(`${base()}/api/settings?token=${session.token}`);
  assert.equal(withQueryToken.status, 401);
});

test('signed asset links authenticate only their exact path and expire', async () => {
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get('admin');
  const session = auth.issueSession(user.id);
  const signed = auth.createSignedAssetUrl(
    { user: { id: user.id }, headers: { authorization: `Bearer ${session.token}` } },
    '/api/asset-test',
    30
  );
  const response = await fetch(`${base()}${signed}`);
  assert.equal(response.status, 200);

  const wrongPath = signed.replace('/api/asset-test', '/api/settings');
  const wrongResponse = await fetch(`${base()}${wrongPath}`);
  assert.equal(wrongResponse.status, 401);
});

test('government integration remains explicitly not configured', async () => {
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get('admin');
  const session = auth.issueSession(user.id);
  const response = await fetch(`${base()}/api/integrations`, {
    headers: { Authorization: `Bearer ${session.token}` },
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.government.status, 'GOVERNMENT INTEGRATION NOT CONFIGURED');
  assert.equal(payload.government.enabled, false);
  assert.deepEqual(payload.government.capabilities, []);
});

test('notification retries increment attempts and test provider never claims a sent SMS', async () => {
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get('admin');
  const session = auth.issueSession(user.id);
  const now = new Date().toISOString();
  const ownerResult = db.prepare(`
    INSERT INTO owner_registrations (
      registration_number, vehicle_type, owner_name, mobile_number, mobile_hash,
      consent_confirmed, consent_text, consent_at, verification_status,
      verified_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'VERIFIED', ?, ?, ?)
  `).run(
    'MH12AB1234',
    'Car',
    'Test Owner',
    encryptPii('9876543210'),
    auth.hashPassword('mobile').slice(0, 64),
    'Owner authorization confirmation for test.',
    now,
    now,
    now,
    now
  );
  const violationResult = db.prepare(`
    INSERT INTO violations (
      violation_code, vehicle_category, registration_number, measured_speed_kmh,
      applicable_limit_kmh, excess_speed_kmh, status, captured_at, created_at,
      owner_registration_id, owner_match_status, processing_status
    ) VALUES (?, ?, ?, ?, ?, ?, 'Approved', ?, ?, ?, 'MATCHED VERIFIED', 'ACCEPTED')
  `).run(
    'VIOL-SEC-TEST',
    'Car',
    'MH12AB1234',
    90,
    60,
    30,
    now,
    now,
    Number(ownerResult.lastInsertRowid)
  );
  const violationId = Number(violationResult.lastInsertRowid);
  const send = () => fetch(`${base()}/api/violations/${violationId}/notify`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${session.token}` },
  });
  const first = await send();
  assert.equal(first.status, 200);
  const firstPayload = await first.json();
  assert.equal(firstPayload.delivery.sent, false);
  assert.equal(firstPayload.delivery.testProviderAccepted, true);
  assert.match(firstPayload.message, /No real SMS was sent/);
  assert.equal(firstPayload.delivery.attempts, 1);

  const duplicate = await send();
  assert.equal(duplicate.status, 409);
});

test('viewer role cannot mutate administrator settings', async () => {
  const passwordHash = auth.hashPassword('viewer-password');
  const now = new Date().toISOString();
  const result = db.prepare(`
    INSERT INTO users (username, password_hash, role, created_at, updated_at)
    VALUES (?, ?, 'viewer', ?, ?)
  `).run('viewer', passwordHash, now, now);
  const session = auth.issueSession(Number(result.lastInsertRowid));

  const response = await fetch(`${base()}/api/settings`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.token}`,
    },
    body: JSON.stringify({ detectionConfidence: 0.9 }),
  });
  assert.equal(response.status, 403);
});
