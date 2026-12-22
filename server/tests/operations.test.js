import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.DB_PATH = path.join(os.tmpdir(), `lanelens-test-${process.pid}.db`);
process.env.LANELENS_AUTH_DISABLED = 'true';
process.env.SMS_PROVIDER = 'test';
process.env.NODE_ENV = 'test';
process.env.PII_ENCRYPTION_KEY = 'a'.repeat(64);

const fakeCvServer = http.createServer((req, res) => {
  if (req.url === '/validate-motion-file') {
    let requestBody = '';
    req.on('data', (chunk) => { requestBody += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(requestBody || '{}');
      const movement = String(parsed.videoIdentifier || '').includes('MOVEMENT');
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({
        type: 'progress',
        frameNumber: 0,
        timestampSeconds: 0,
        cameraMotionStatus: movement ? 'MOVEMENT DETECTED' : 'STABLE',
        movementDetected: movement,
        progress: 50,
        processedFrames: 1,
      })}\n`);
      res.end(`${JSON.stringify({
        type: 'final',
        status: movement ? 'CAMERA MOVEMENT DETECTED' : 'STABLE',
        movementDetected: movement,
        movementTimestamps: movement ? [0] : [],
        movementFrames: movement ? [0] : [],
        processedFrames: 1,
        frameCount: 1,
        fps: 30,
        frameWidth: 640,
        frameHeight: 360,
        progress: 100,
      })}\n`);
    });
    return;
  }
  let requestBody = '';
  req.on('data', (chunk) => { requestBody += chunk; });
  req.on('end', () => {
    const parsed = JSON.parse(requestBody || '{}');
    const overspeed = String(parsed.sessionId || '').includes('overspeed');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
    cameraId: 1,
    frameWidth: 640,
    frameHeight: 360,
    detections: [{
      trackingId: 1,
      vehicleCategory: 'Car',
      confidence: 0.95,
      bbox: [100, 100, 240, 240],
      vehicleCrop: null,
      ocr: null,
    }],
    speedMeasurements: [{
      trackingId: 1,
      speedKmh: 90,
      confidence: 0.95,
      reliable: true,
    }],
    cameraMotionStatus: overspeed ? 'STABLE' : 'MOVEMENT DETECTED',
    cameraMovementDetected: !overspeed,
    cameraMotion: {
      status: overspeed ? 'STABLE' : 'MOVEMENT DETECTED',
      detected: overspeed ? false : true,
      translationPixels: 5,
      rotationDegrees: 0,
      scaleChange: 0,
      inlierCount: 100,
    },
    }));
  });
});
await new Promise((resolve) => fakeCvServer.listen(0, '127.0.0.1', resolve));
process.env.CV_SERVICE_URL = `http://127.0.0.1:${fakeCvServer.address().port}`;

const [
  { default: db },
  { default: express },
  { default: operationsRouter },
  { default: complianceRouter, getTestOtp },
] = await Promise.all([
  import('../db.js'),
  import('express'),
  import('../routes/operations.js'),
  import('../routes/compliance.js'),
]);

const app = express();
app.use(express.json());
app.use('/api', operationsRouter);
app.use('/api', complianceRouter);
app.use((_req, res) => res.status(404).json({ error: 'Not found.' }));
const server = app.listen(0);

test.after(() => {
  server.close();
  fakeCvServer.close();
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
    'validation_records',
    'recorded_video_validations',
    'users',
    'sessions',
    'audit_logs',
    'owner_registrations',
    'owner_verifications',
    'plate_readings',
    'fine_rules',
    'challans',
    'notification_deliveries',
  ]) {
    assert.ok(tables.includes(name), `missing table: ${name}`);
  }
});

test('legacy manual-speed endpoints are removed', async () => {
  const response = await fetch(apiUrl('/api/readings'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ speed: 200, vehicleId: 'FAKE' }),
  });
  assert.equal(response.status, 404);
});

test('owner registration verifies OTP, masks contact details and prevents duplicates', async () => {
  const registrationBody = {
    registrationNumber: 'MH12AB1234',
    vehicleType: 'Car',
    ownerName: 'Test Owner',
    mobileNumber: '9876543210',
    emailAddress: 'owner@example.test',
    consentConfirmed: true,
    consentText: 'I confirm I am authorized to register this vehicle.',
  };
  const createdResponse = await fetch(apiUrl('/api/owner-registrations'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(registrationBody),
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.registration.verificationStatus, 'PENDING OTP');

  const duplicateResponse = await fetch(apiUrl('/api/owner-registrations'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(registrationBody),
  });
  assert.equal(duplicateResponse.status, 409);

  const otp = getTestOtp('9876543210');
  assert.match(otp || '', /^\d{6}$/);
  const verifiedResponse = await fetch(
    apiUrl(`/api/owner-registrations/${created.registration.id}/verify-otp`),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ otp }),
    }
  );
  assert.equal(verifiedResponse.status, 200);
  const verified = await verifiedResponse.json();
  assert.ok(verified.ownerToken);
  assert.equal(verified.registration.verificationStatus, 'VERIFIED');

  const listResponse = await fetch(apiUrl('/api/owner-registrations'));
  const list = await listResponse.json();
  const saved = list.registrations.find((item) => item.id === created.registration.id);
  assert.equal(saved.mobileMasked, 'XXXXXX3210');
  assert.equal(JSON.stringify(list).includes('9876543210'), false);
});

test('validation registry distinguishes implementation and actual test status', async () => {
  const response = await fetch(apiUrl('/api/validation'));
  assert.equal(response.status, 200);
  const payload = await response.json();
  const reviewer = payload.records.find((record) => record.key === 'reviewer_workflow');
  assert.ok(reviewer);
  assert.equal(reviewer.implementationStatus, 'IMPLEMENTED');
  assert.equal(reviewer.testStatus, 'PASSED');
  assert.equal(reviewer.testType, 'AUTOMATED');
  const cameraMovement = payload.records.find(
    (record) => record.key === 'camera_movement_detection'
  );
  assert.equal(cameraMovement.testStatus, 'NOT TESTED');
  assert.equal(cameraMovement.testType, 'SYNTHETIC TESTS RUN — REAL CAMERA TEST NOT PERFORMED');
  assert.equal(cameraMovement.externalStatus, 'EXTERNALLY UNVERIFIED');

  const updateResponse = await fetch(
    apiUrl('/api/validation/camera_movement_detection'),
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        testStatus: 'PASSED',
        testType: 'REAL CAMERA',
        externalStatus: 'EXTERNALLY UNVERIFIED',
        testedBy: 'Test operator',
        evidence: 'Test log reference',
        notes: 'Physical test completed.',
      }),
    }
  );
  assert.equal(updateResponse.status, 200);
  const updated = await updateResponse.json();
  assert.equal(updated.record.testStatus, 'PASSED');
  assert.ok(updated.record.testedAt);

  const missingEvidenceResponse = await fetch(
    apiUrl('/api/validation/speed_estimation'),
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        testStatus: 'PASSED',
        testType: 'REAL CAMERA',
        externalStatus: 'EXTERNALLY UNVERIFIED',
        testedBy: 'Test operator',
        evidence: '',
      }),
    }
  );
  assert.equal(missingEvidenceResponse.status, 400);
});

test('camera movement invalidates calibration and disables speed generation', async () => {
  const cameraResult = db.prepare(`
    INSERT INTO cameras (
      camera_code, name, source_type, status, calibrated,
      calibration_quality, created_at, updated_at
    ) VALUES (?, 'Motion Test Camera', 'Webcam', 'Configured', 1, 'Valid', ?, ?)
  `).run(
    `MOTION-${process.pid}`,
    new Date().toISOString(),
    new Date().toISOString()
  );
  const cameraId = Number(cameraResult.lastInsertRowid);
  const version = `CAL-MOTION-${process.pid}`;
  db.prepare(`
    INSERT INTO camera_calibrations (
      camera_id, image_width, image_height, homography_json,
      calibration_points_json, quality, calibrated_at, version,
      camera_signature_json, test_result_json, active, validity_status
    ) VALUES (?, 640, 360, ?, ?, 'Valid', ?, ?, ?, ?, 1, 'VALID')
  `).run(
    cameraId,
    JSON.stringify([[0.1, 0, 0], [0, 0.1, 0], [0, 0, 1]]),
    JSON.stringify({
      imagePoints: [[0, 0], [640, 0], [640, 360], [0, 360]],
      worldPoints: [[0, 0], [10, 0], [10, 5], [0, 5]],
    }),
    new Date().toISOString(),
    version,
    JSON.stringify({
      deviceId: 'motion-test',
      facingMode: 'environment',
      width: 640,
      height: 360,
    }),
    JSON.stringify({ passed: true, status: 'PASS' })
  );

  const response = await fetch(apiUrl('/api/live/detect'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      image: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ',
      cameraId,
      cameraLabel: 'Motion Test Camera',
      confidence: 0.25,
      sessionId: 'motion-test-session',
      cameraStable: true,
      cameraSignature: {
        deviceId: 'motion-test',
        facingMode: 'environment',
        width: 640,
        height: 360,
      },
    }),
  });

  test('recorded video validation upload, processing, and report work', async () => {
    const form = new FormData();
    form.append(
      'video',
      new Blob([Buffer.from('synthetic integration fixture')], { type: 'video/mp4' }),
      'synthetic.mp4'
    );
    form.append('videoIdentifier', 'SYNTHETIC-VIDEO-001');
    form.append('testerName', 'Synthetic Test Operator');
    form.append('testScenario', 'Synthetic integration fixture');
    form.append('sourceClassification', 'SYNTHETIC TEST FOOTAGE');

    const uploadResponse = await fetch(apiUrl('/api/video-validation/upload'), {
      method: 'POST',
      body: form,
    });

    test('recorded movement invalidates associated camera calibration', async () => {
      const cameraResult = db.prepare(`
        INSERT INTO cameras (
          camera_code, name, source_type, status, calibrated,
          calibration_quality, created_at, updated_at
        ) VALUES (?, 'Recorded Validation Camera', 'Webcam', 'Configured', 1, 'Valid', ?, ?)
      `).run(
        `RECORDED-CAM-${process.pid}`,
        new Date().toISOString(),
        new Date().toISOString()
      );
      const cameraId = Number(cameraResult.lastInsertRowid);
      const version = `CAL-RECORDED-${process.pid}`;
      db.prepare(`
        INSERT INTO camera_calibrations (
          camera_id, image_width, image_height, homography_json,
          calibration_points_json, quality, calibrated_at, version,
          camera_signature_json, test_result_json, active, validity_status
        ) VALUES (?, 640, 360, ?, ?, 'Valid', ?, ?, ?, ?, 1, 'VALID')
      `).run(
        cameraId,
        JSON.stringify([[0.1, 0, 0], [0, 0.1, 0], [0, 0, 1]]),
        JSON.stringify({
          imagePoints: [[0, 0], [640, 0], [640, 360], [0, 360]],
          worldPoints: [[0, 0], [10, 0], [10, 5], [0, 5]],
        }),
        new Date().toISOString(),
        version,
        JSON.stringify({
          deviceId: 'recorded-validation',
          facingMode: 'environment',
          width: 640,
          height: 360,
        }),
        JSON.stringify({ passed: true, status: 'PASS' })
      );

      const form = new FormData();
      form.append(
        'video',
        new Blob([Buffer.from('synthetic movement fixture')], { type: 'video/mp4' }),
        'movement.mp4'
      );
      form.append('videoIdentifier', 'RECORDED-MOVEMENT-001');
      form.append('testerName', 'Synthetic Test Operator');
      form.append('sourceClassification', 'SYNTHETIC TEST FOOTAGE');
      form.append('cameraId', String(cameraId));
      const uploadResponse = await fetch(apiUrl('/api/video-validation/upload'), {
        method: 'POST',
        body: form,
      });
      assert.equal(uploadResponse.status, 201);
      const uploaded = await uploadResponse.json();
      const processResponse = await fetch(
        apiUrl(`/api/video-validation/${uploaded.run.id}/process`),
        { method: 'POST' }
      );
      assert.equal(processResponse.status, 202);

      let run = null;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const runsResponse = await fetch(apiUrl('/api/video-validation'));
        const runsPayload = await runsResponse.json();
        run = runsPayload.runs.find((item) => item.id === uploaded.run.id);
        if (run?.status === 'Completed') break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(run);
      assert.equal(run.camera_movement_status, 'CAMERA MOVEMENT DETECTED');
      assert.equal(run.calibration_invalidated, 1);
      assert.equal(run.calibration_valid, 0);
      assert.equal(run.speed_generation_disabled, 1);
      assert.equal(run.challan_generation_disabled, 1);

      const calibration = db.prepare(`
        SELECT active FROM camera_calibrations
        WHERE camera_id = ? AND version = ?
      `).get(cameraId, version);
      assert.equal(calibration.active, 0);
      const camera = db.prepare(
        'SELECT calibrated, status FROM cameras WHERE id = ?'
      ).get(cameraId);
      assert.equal(camera.calibrated, 0);
      assert.equal(camera.status, 'Not Configured');

      const reportResponse = await fetch(
        apiUrl(`/api/video-validation/${uploaded.run.id}/report`)
      );
      const report = await reportResponse.json();
      assert.equal(report.calibrationInvalidated, true);
      assert.equal(report.calibrationValidity, 'INVALID');
      assert.equal(report.movementDetectionTimestampsSeconds[0], 0);
    });
    assert.equal(uploadResponse.status, 201);
    const uploaded = await uploadResponse.json();
    assert.equal(uploaded.run.status, 'Queued');
    assert.equal(uploaded.run.camera_movement_status, 'NOT TESTED');

    const processResponse = await fetch(
      apiUrl(`/api/video-validation/${uploaded.run.id}/process`),
      { method: 'POST' }
    );
    assert.equal(processResponse.status, 202);

    let completedRun = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const runsResponse = await fetch(apiUrl('/api/video-validation'));
      const runsPayload = await runsResponse.json();
      completedRun = runsPayload.runs.find((run) => run.id === uploaded.run.id);
      if (completedRun?.status === 'Completed') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(completedRun);
    assert.equal(completedRun.status, 'Completed');
    assert.equal(completedRun.progress, 100);
    assert.equal(completedRun.camera_movement_status, 'STABLE');
    assert.equal(completedRun.speed_generation_disabled, 1);
    assert.equal(completedRun.challan_generation_disabled, 1);

    const reportResponse = await fetch(
      apiUrl(`/api/video-validation/${uploaded.run.id}/report`)
    );
    assert.equal(reportResponse.status, 200);
    const report = await reportResponse.json();
    assert.equal(report.reportType, 'RECORDED CAMERA VIDEO VALIDATION');
    assert.equal(report.videoIdentifier, 'SYNTHETIC-VIDEO-001');
    assert.equal(report.testDate, completedRun.completed_at);
    assert.equal(report.sourceClassification, 'SYNTHETIC TEST FOOTAGE');
    assert.ok(report.limitations.some((item) =>
      item.includes('does not prove real-world enforcement accuracy')
    ));

    const observationsResponse = await fetch(
      apiUrl(`/api/video-validation/${uploaded.run.id}`),
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          testerName: 'Synthetic Test Operator',
          falsePositiveObservations: 'Synthetic frame observation',
        }),
      }
    );
    assert.equal(observationsResponse.status, 200);
    const observationsPayload = await observationsResponse.json();
    assert.equal(
      observationsPayload.run.false_positive_observations,
      'Synthetic frame observation'
    );

    const refreshedResponse = await fetch(apiUrl('/api/video-validation'));
    const refreshedPayload = await refreshedResponse.json();
    const refreshedRun = refreshedPayload.runs.find(
      (run) => run.id === uploaded.run.id
    );
    assert.equal(
      refreshedRun.false_positive_observations,
      'Synthetic frame observation'
    );
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.calibrationStatus, 'CAMERA MOVEMENT DETECTED');
  assert.equal(payload.speedChallanEnabled, false);
  assert.equal(payload.calibrationInvalidated, true);

  const activeCalibration = db.prepare(`
    SELECT active FROM camera_calibrations
    WHERE camera_id = ? AND version = ?
  `).get(cameraId, version);
  assert.equal(activeCalibration.active, 0);
  const camera = db.prepare('SELECT calibrated, status FROM cameras WHERE id = ?')
    .get(cameraId);
  assert.equal(camera.calibrated, 0);
  assert.equal(camera.status, 'Not Configured');
  const violationCount = db.prepare(
    'SELECT COUNT(*) AS count FROM violations WHERE camera_id = ?'
  ).get(cameraId).count;
  assert.equal(violationCount, 0);

  const repeatResponse = await fetch(apiUrl('/api/live/detect'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      image: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ',
      cameraId,
      cameraLabel: 'Motion Test Camera',
      sessionId: 'motion-test-session',
      cameraStable: true,
      cameraSignature: {
        deviceId: 'motion-test',
        facingMode: 'environment',
        width: 640,
        height: 360,
      },
    }),
  });
  assert.equal(repeatResponse.status, 200);
  const repeatPayload = await repeatResponse.json();
  assert.equal(repeatPayload.calibrationStatus, 'CAMERA MOVEMENT DETECTED');
  assert.equal(repeatPayload.speedChallanEnabled, false);
  assert.equal(repeatPayload.calibrationInvalidated, false);
});

test('road segment, limit, and camera management APIs work', async () => {
  const segmentResponse = await fetch(apiUrl('/api/road-segments'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Test Road', location: 'Test location' }),
  });

  test('valid calibrated overspeed creates a review event and approval creates one challan', async () => {
    const cameraResult = db.prepare(`
      INSERT INTO cameras (
        camera_code, name, source_type, status, calibrated,
        calibration_quality, created_at, updated_at
      ) VALUES (?, 'Overspeed Test Camera', 'Webcam', 'Configured', 1, 'Valid', ?, ?)
    `).run(
      `OVERSPEED-${process.pid}`,
      new Date().toISOString(),
      new Date().toISOString()
    );
    const cameraId = Number(cameraResult.lastInsertRowid);
    const version = `CAL-OVERSPEED-${process.pid}`;
    db.prepare(`
      INSERT INTO camera_calibrations (
        camera_id, image_width, image_height, homography_json,
        calibration_points_json, quality, calibrated_at, version,
        camera_signature_json, test_result_json, active, validity_status
      ) VALUES (?, 640, 360, ?, ?, 'Valid', ?, ?, ?, ?, 1, 'VALID')
    `).run(
      cameraId,
      JSON.stringify([[0.1, 0, 0], [0, 0.1, 0], [0, 0, 1]]),
      JSON.stringify({
        imagePoints: [[0, 0], [640, 0], [640, 360], [0, 360]],
        worldPoints: [[0, 0], [10, 0], [10, 5], [0, 5]],
      }),
      new Date().toISOString(),
      version,
      JSON.stringify({
        deviceId: 'overspeed-test',
        facingMode: 'environment',
        width: 640,
        height: 360,
      }),
      JSON.stringify({ passed: true, status: 'PASS' })
    );

    const settingsResponse = await fetch(apiUrl('/api/settings'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaultSpeedLimitKmh: 80,
        defaultLimitSource: 'Automated test limit',
        defaultLimitEffectiveFrom: '2026-01-01',
        detectionConfidence: 0.25,
        ocrConfidence: 0.75,
      }),
    });
    assert.equal(settingsResponse.status, 200);

    const detectionResponse = await fetch(apiUrl('/api/live/detect'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        image: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ',
        cameraId,
        cameraLabel: 'Overspeed Test Camera',
        sessionId: 'overspeed-test-session',
        cameraStable: true,
        cameraSignature: {
          deviceId: 'overspeed-test',
          facingMode: 'environment',
          width: 640,
          height: 360,
        },
      }),
    });
    assert.equal(detectionResponse.status, 200);
    const detectionPayload = await detectionResponse.json();
    assert.equal(detectionPayload.violationCreated, true);

    const violationsResponse = await fetch(apiUrl('/api/violations'));
    const violationsPayload = await violationsResponse.json();
    const violation = violationsPayload.violations.find(
      (item) => item.camera_id === cameraId
    );
    assert.ok(violation);
    assert.equal(violation.status, 'NEEDS REVIEW');
    assert.equal(violation.measured_speed_kmh, 90);

    const approveResponse = await fetch(
      apiUrl(`/api/violations/${violation.id}`),
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          decision: 'Approved',
          registrationNumber: 'MH12AB1234',
          reason: 'Automated QA approval.',
        }),
      }
    );
    assert.equal(approveResponse.status, 200);
    const approved = await approveResponse.json();
    assert.ok(approved.challanId);
    assert.equal(approved.recordType, 'INTERNAL VIOLATION RECORD');
    const challan = db.prepare('SELECT * FROM challans WHERE violation_id = ?').get(violation.id);
    assert.ok(challan);
    assert.equal(challan.record_type, 'INTERNAL VIOLATION RECORD');

    const repeatResponse = await fetch(
      apiUrl(`/api/violations/${violation.id}`),
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          decision: 'Approved',
          registrationNumber: 'MH12AB1234',
        }),
      }
    );
    const repeated = await repeatResponse.json();
    assert.equal(repeated.challanId, approved.challanId);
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
  assert.equal(payload.violationCandidates, 1);
  assert.equal(payload.pendingReviews, 0);
});

test('violation review creates one internal record and rejects cannot be approved', async () => {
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
