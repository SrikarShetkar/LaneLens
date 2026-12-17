import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DB_PATH = path.join(os.tmpdir(), `lanelens-test-${process.pid}.db`);

const [{ default: db }, { default: express }, { default: operationsRouter }] =
  await Promise.all([
    import('../db.js'),
    import('express'),
    import('../routes/operations.js'),
  ]);

const app = express();
app.use(express.json());
app.use('/api', operationsRouter);
const server = app.listen(0);

test.after(() => {
  server.close();
  db.close();
  fs.rmSync(process.env.DB_PATH, { force: true });
});

function apiUrl(pathname) {
  const address = server.address();
  return `http://127.0.0.1:${address.port}${pathname}`;
}

test('database foundation creates required tables', () => {
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table'"
  ).all().map((row) => row.name);
  for (const name of [
    'road_segments',
    'speed_limits',
    'cameras',
    'camera_calibrations',
    'processing_jobs',
    'vehicle_detections',
    'violations',
  ]) {
    assert.ok(tables.includes(name), `missing table: ${name}`);
  }
});

test('road segment, limit, and camera management APIs work', async () => {
  const segmentResponse = await fetch(apiUrl('/api/road-segments'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Test Road', location: 'Test location' }),
  });
  assert.equal(segmentResponse.status, 201);
  const segmentPayload = await segmentResponse.json();
  const segmentId = segmentPayload.segment.id;

  const limitResponse = await fetch(apiUrl(`/api/road-segments/${segmentId}/speed-limits`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      vehicleCategory: 'Car',
      limitKmh: 80,
      source: 'Test verified source',
      effectiveFrom: '2026-01-01',
    }),
  });
  assert.equal(limitResponse.status, 201);

  const cameraResponse = await fetch(apiUrl('/api/cameras'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      cameraCode: 'TEST-CAM',
      name: 'Test Camera',
      sourceType: 'Upload',
      roadSegmentId: segmentId,
    }),
  });
  assert.equal(cameraResponse.status, 201);
});

test('dashboard reports database counts without fabricated live activity', async () => {
  const response = await fetch(apiUrl('/api/dashboard'));
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.activeCameraCount, 0);
  assert.equal(payload.violationCandidates, 0);
  assert.equal(payload.pendingReviews, 0);
});

test('violation review creates one demo challan and rejects cannot be approved', async () => {
  const approvedResult = db.prepare(`
    INSERT INTO violations (
      violation_code, vehicle_category, measured_speed_kmh, speed_confidence,
      applicable_limit_kmh, excess_speed_kmh, status, captured_at, created_at
    ) VALUES (?, 'Car', 82, 0.91, 80, 2, 'Pending Review', ?, ?)
  `).run('VIOL-TEST-APPROVE', new Date().toISOString(), new Date().toISOString());
  const approvedId = Number(approvedResult.lastInsertRowid);

  const approveResponse = await fetch(apiUrl(`/api/violations/${approvedId}`), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      decision: 'Approved',
      registrationNumber: 'MH12AB1234',
      reason: 'Registration visually verified.',
    }),
  });
  assert.equal(approveResponse.status, 200);
  const approvedPayload = await approveResponse.json();
  assert.ok(approvedPayload.challanId);

  const repeatResponse = await fetch(apiUrl(`/api/violations/${approvedId}`), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      decision: 'Approved',
      registrationNumber: 'MH12AB1234',
    }),
  });
  assert.equal(repeatResponse.status, 200);
  const repeatedPayload = await repeatResponse.json();
  assert.equal(repeatedPayload.challanId, approvedPayload.challanId);

  const rejectedResult = db.prepare(`
    INSERT INTO violations (
      violation_code, vehicle_category, measured_speed_kmh, speed_confidence,
      applicable_limit_kmh, excess_speed_kmh, status, captured_at, created_at
    ) VALUES (?, 'Car', 81, 0.91, 80, 1, 'Pending Review', ?, ?)
  `).run('VIOL-TEST-REJECT', new Date().toISOString(), new Date().toISOString());
  const rejectedId = Number(rejectedResult.lastInsertRowid);

  const rejectResponse = await fetch(apiUrl(`/api/violations/${rejectedId}`), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      decision: 'Rejected',
      reason: 'Evidence is not clear.',
    }),
  });
  assert.equal(rejectResponse.status, 200);
  const rejectedPayload = await rejectResponse.json();
  assert.equal(rejectedPayload.challanId, null);

  const invalidApproveResponse = await fetch(apiUrl(`/api/violations/${rejectedId}`), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      decision: 'Approved',
      registrationNumber: 'MH12AB1234',
    }),
  });
  assert.equal(invalidApproveResponse.status, 409);
});
