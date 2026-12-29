import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..', '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lanelens-pipeline-'));
const storageDir = path.join(tmpRoot, 'storage');
fs.mkdirSync(storageDir, { recursive: true });

process.env.DB_PATH = path.join(tmpRoot, 'pipeline.db');
process.env.LANELENS_STORAGE_DIR = storageDir;
process.env.LANELENS_STORAGE_ROOT = storageDir;
process.env.LANELENS_AUTH_DISABLED = 'false';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'PipelineAdmin!2026';
process.env.SESSION_TTL_HOURS = '2';
process.env.PII_ENCRYPTION_KEY = 'c'.repeat(64);
process.env.ASSET_LINK_SECRET = 'd'.repeat(64);
process.env.SMS_PROVIDER = 'none';
process.env.NODE_ENV = 'test';

const RECORD_LABEL = 'INTERNAL VIOLATION RECORD — NOT AN OFFICIAL GOVERNMENT CHALLAN';
const UNAVAILABLE_MSG = 'PHYSICAL SPEED CALIBRATION UNAVAILABLE';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

let cvProc = null;
let cvLogStream = null;
let cvLogTail = '';
let appServer = null;
let mockServer = null;
let db = null;

const state = {
  cvUrl: null,
  base: null,
  adminToken: null,
  viewerToken: null,
  operatorToken: null,
  fixtures: null,
  jobs: {},
  violations: {},
  ownerId: null,
  challanFirstRef: null,
  mockMessages: [],
  smsProvider: 'none',
};

test.after(async () => {
  for (const srv of [appServer, mockServer]) {
    if (srv) {
      await new Promise((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      });
    }
  }
  if (cvProc?.pid && cvProc.exitCode === null && cvProc.signalCode === null) {
    await new Promise(resolve => {
      const timer = setTimeout(() => cvProc.kill('SIGKILL'), 5000);
      cvProc.once('close', () => { clearTimeout(timer); resolve(); });
      cvProc.kill('SIGTERM');
    });
  }
  if (cvLogStream) cvLogStream.end();
  try {
    db?.close();
  } catch {
    // best effort
  }
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      break;
    } catch {
      await sleep(400);
    }
  }
});

async function api(pathname, { method = 'GET', token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) {
    payload = form;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${state.base}${pathname}`, { method, headers, body: payload });
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('json')
    ? await response.json()
    : await response.arrayBuffer();
  return { status: response.status, data, headers: response.headers };
}

async function waitForJob(jobId, { timeoutMs = 240000, label = 'job' } = {}) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const res = await api(`/api/processing/jobs/${jobId}`, { token: state.adminToken });
    assert.equal(res.status, 200, `job fetch failed: ${JSON.stringify(res.data)}`);
    last = res.data;
    if (last.job.status === 'Completed' || last.job.status === 'Failed') {
      return last;
    }
    await sleep(1000);
  }
  throw new Error(`${label} did not finish within ${timeoutMs}ms: last status=${last?.job?.status} progress=${last?.job?.progress} stage=${last?.job?.stage}`);
}

function videoForm(videoPath, fields = {}) {
  const form = new FormData();
  const bytes = fs.readFileSync(videoPath);
  form.append('video', new Blob([bytes], { type: 'video/mp4' }), path.basename(videoPath));
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    form.append(key, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return form;
}

test('full calibrated video, review, challan, owner OTP and SMS pipeline (real CV service)', { timeout: 1200000 }, async (t) => {
  await t.test('start real CV uvicorn service and generate ground-truth video fixtures', async () => {
    const cvPort = await getFreePort();
    state.cvUrl = `http://127.0.0.1:${cvPort}`;
    process.env.CV_SERVICE_URL = state.cvUrl;

    const logPath = path.join(tmpRoot, 'cv-service.log');
    cvLogStream = fs.createWriteStream(logPath, { flags: 'a' });
    cvProc = spawn(
      'python',
      ['-m', 'uvicorn', 'app:app', '--app-dir', 'computer-vision', '--host', '127.0.0.1', '--port', String(cvPort)],
      {
        cwd: projectRoot,
        env: { ...process.env, PYTHONUNBUFFERED: '1', LANELENS_YOLO_MODEL: process.env.LANELENS_YOLO_MODEL || 'yolo11n.pt' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );
    const captureChunk = (chunk) => {
      const text = chunk.toString();
      cvLogStream.write(text);
      cvLogTail = (cvLogTail + text).slice(-6000);
    };
    cvProc.stdout.on('data', captureChunk);
    cvProc.stderr.on('data', captureChunk);

    const healthStart = Date.now();
    let healthy = false;
    while (Date.now() - healthStart < 240000) {
      if (cvProc.exitCode !== null) {
        throw new Error(`CV uvicorn exited early (code ${cvProc.exitCode}):\n${cvLogTail}`);
      }
      try {
        const res = await fetch(`${state.cvUrl}/health`, { signal: AbortSignal.timeout(3000) });
        if (res.ok) {
          const payload = await res.json();
          if (payload.modelLoaded === true) {
            healthy = true;
            break;
          }
        }
      } catch {
        // Service not listening yet.
      }
      await sleep(1000);
    }
    assert.ok(healthy, `CV service did not become healthy:\n${cvLogTail}`);

    // Generate all fixtures in one Python process so imports happen once.
    const fixtureScript = `
import base64, json, sys
from pathlib import Path
import cv2
import numpy as np
sys.path.insert(0, str(Path.cwd() / 'computer-vision'))
sys.path.insert(0, str(Path.cwd() / 'computer-vision' / 'tests'))
import fixture_video as fx
out_dir = Path(sys.argv[1])
over = fx.generate_video(out_dir / 'over78.mp4', speed_kmh=78.0)
normal = fx.generate_video(out_dir / 'normal45.mp4', speed_kmh=45.0)
shake = fx.generate_video(out_dir / 'shake78.mp4', speed_kmh=78.0, shake_at_seconds=0.8)
h_height, _ = fx._homographies()
h_metric = (np.diag([fx.H_CAM_M, fx.H_CAM_M, 1.0]) @ np.asarray(h_height, dtype=np.float64)).tolist()
cap = cv2.VideoCapture(str(out_dir / 'over78.mp4'))
frames = []
for target in (12, 24):
    cap.set(cv2.CAP_PROP_POS_FRAMES, target)
    ok, frame = cap.read()
    if ok:
        ok2, buf = cv2.imencode('.jpg', frame, [int(cv2.IMWRITE_JPEG_QUALITY), 88])
        if ok2:
            frames.append('data:image/jpeg;base64,' + base64.b64encode(buf.tobytes()).decode('ascii'))
cap.release()
print('FIXTURE_JSON:' + json.dumps({
    'over': str(over['path']),
    'normal': str(normal['path']),
    'shake': str(shake['path']),
    'refDistance': fx.REF_DISTANCE_M,
    'refPoints': fx.reference_points_px(),
    'hfovDeg': fx.HFOV_DEG,
    'hMetric': h_metric,
    'liveFrames': frames,
}), flush=True)
`;
    const pyOut = execFileSync('python', ['-c', fixtureScript, tmpRoot], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 240000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const markerLine = pyOut.split(/\r?\n/).find((line) => line.startsWith('FIXTURE_JSON:'));
    assert.ok(markerLine, `Fixture generator did not emit JSON metadata: ${pyOut.slice(-1000)}`);
    state.fixtures = JSON.parse(markerLine.slice('FIXTURE_JSON:'.length));
    assert.equal(state.fixtures.liveFrames.length, 2);

    // Import backend modules AFTER env is configured.
    const [
      { default: database },
      { default: express },
      authModule,
      { default: operationsRouter },
      { default: complianceRouter },
    ] = await Promise.all([
      import('../db.js'),
      import('express'),
      import('../auth.js'),
      import('../routes/operations.js'),
      import('../routes/compliance.js'),
    ]);
    db = database;

    const app = express();
    app.use(express.json({ limit: '8mb' }));
    app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
    app.post('/api/auth/login', (req, res) => {
      const username = String(req.body?.username || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      const user = db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(username);
      if (!user || !authModule.verifyPassword(password, user.password_hash)) {
        return res.status(401).json({ error: 'Invalid username or password.' });
      }
      const session = authModule.issueSession(user.id);
      return res.json({ user: authModule.publicUser(user), token: session.token });
    });
    app.use('/api', complianceRouter);
    app.use('/api', authModule.authenticate, operationsRouter);
    app.use((_req, res) => res.status(404).json({ error: 'API endpoint not found.' }));
    app.use((err, _req, res, _next) => {
      res.status(err.status || 500).json({ error: err.message || 'Unexpected server error.' });
    });
    await new Promise((resolve) => {
      appServer = app.listen(0, '127.0.0.1', resolve);
    });
    state.base = `http://127.0.0.1:${appServer.address().port}`;

    for (const [username, password, role] of [
      ['viewer1', 'ViewerPass!2026', 'viewer'],
      ['operator1', 'OperatorPass!2026', 'operator'],
    ]) {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO users (username, password_hash, role, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(username, authModule.hashPassword(password), role, now, now);
    }

    const adminLogin = await api('/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: process.env.ADMIN_PASSWORD },
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.data.user.role, 'admin');
    state.adminToken = adminLogin.data.token;

    const viewerLogin = await api('/api/auth/login', {
      method: 'POST',
      body: { username: 'viewer1', password: 'ViewerPass!2026' },
    });
    assert.equal(viewerLogin.status, 200);
    state.viewerToken = viewerLogin.data.token;

    const operatorLogin = await api('/api/auth/login', {
      method: 'POST',
      body: { username: 'operator1', password: 'OperatorPass!2026' },
    });
    assert.equal(operatorLogin.status, 200);
    state.operatorToken = operatorLogin.data.token;

    // Seed CASE 1 camera with validated metric homography.
    const now = new Date().toISOString();
    const camResult = db.prepare(`
      INSERT INTO cameras (camera_code, name, source_type, status, calibrated, calibration_quality, created_at, updated_at)
      VALUES ('CASE1-CAM', 'Validated Homography Camera', 'Upload', 'Configured', 1, 'Valid', ?, ?)
    `).run(now, now);
    state.case1CameraId = Number(camResult.lastInsertRowid);
    db.prepare(`
      INSERT INTO camera_calibrations (
        camera_id, image_width, image_height, homography_json, calibration_points_json,
        quality, calibrated_at, version, test_result_json, active
      ) VALUES (?, 1280, 720, ?, '[]', 'Valid', ?, 'CAL-CASE1', ?, 1)
    `).run(
      state.case1CameraId,
      JSON.stringify(state.fixtures.hMetric),
      now,
      JSON.stringify({ passed: true, status: 'PASS' })
    );
  });

  await t.test('default speed limit is 60 km/h, editable without source/date; auth enforced', async () => {
    const noAuth = await api('/api/settings');
    assert.equal(noAuth.status, 401);

    const settingsRes = await api('/api/settings', { token: state.adminToken });
    assert.equal(settingsRes.status, 200);
    assert.equal(settingsRes.data.settings.defaultSpeedLimitKmh, 60);
    assert.ok(Number.isFinite(settingsRes.data.settings.defaultFineAmount));

    const updateOnlyLimit = await api('/api/settings', {
      method: 'PUT',
      token: state.adminToken,
      body: { defaultSpeedLimitKmh: 60 },
    });
    assert.equal(updateOnlyLimit.status, 200);
    assert.equal(updateOnlyLimit.data.settings.defaultSpeedLimitKmh, 60);

    const badLimit = await api('/api/settings', {
      method: 'PUT',
      token: state.adminToken,
      body: { defaultSpeedLimitKmh: -10 },
    });
    assert.equal(badLimit.status, 400);

    const badRefUpload = await api('/api/videos/analyze', {
      method: 'POST',
      token: state.adminToken,
      form: videoForm(state.fixtures.over, { referenceDistanceMetres: '-5' }),
    });
    assert.equal(badRefUpload.status, 400);

    const txtUpload = await api('/api/videos/analyze', {
      method: 'POST',
      token: state.adminToken,
      form: (() => {
        const f = new FormData();
        f.append('video', new Blob([Buffer.from('plain text')], { type: 'text/plain' }), 'notes.txt');
        return f;
      })(),
    });
    assert.equal(txtUpload.status, 400);
  });

  await t.test('CASE 2: no metric scale -> exact unavailable status, OCR continues, zero speed violations', async () => {
    const upload = await api('/api/videos/analyze', {
      method: 'POST',
      token: state.operatorToken,
      form: videoForm(state.fixtures.over),
    });
    assert.equal(upload.status, 202, JSON.stringify(upload.data));
    assert.equal(upload.data.autoStarted, true);
    const jobId = upload.data.job.id;
    state.jobs.case2 = jobId;

    const done = await waitForJob(jobId, { label: 'CASE 2 job' });
    assert.equal(done.job.status, 'Completed', done.job.error_message || JSON.stringify(done.job));
    assert.equal(done.job.progress, 100);
    assert.equal(done.job.physicalScaleEstablished, false);
    assert.equal(done.job.speedPermitted, false);
    assert.equal(done.job.calibrationStatus, UNAVAILABLE_MSG);
    assert.equal(done.job.speedUnavailableReason, UNAVAILABLE_MSG);
    assert.equal(done.job.cameraMovementDetected, false);
    assert.ok(done.job.frameWidth > 0 && done.job.frameHeight > 0 && done.job.durationSeconds > 0);
    assert.equal(done.violations.length, 0);
    assert.ok(done.job.previewFrameUrl, 'expected calibration preview URL');
    assert.ok(done.job.autoCalibration && !('previewFrame' in done.job.autoCalibration));

    const detRes = await api(`/api/processing/jobs/${jobId}/detections`, { token: state.adminToken });
    assert.equal(detRes.status, 200);
    assert.ok(detRes.data.detections.length > 0);
    const plates = detRes.data.detections.map((d) => d.plate_registration_number);
    assert.ok(plates.includes('MH12AB1234'), `expected MH12AB1234 in ${JSON.stringify(plates)}`);
    for (const d of detRes.data.detections) {
      assert.equal(d.measured_speed_kmh, null);
      assert.equal(d.speedReliable, false);
      assert.equal(d.speedUnavailableReason, UNAVAILABLE_MSG);
    }

    // Signed evidence works without Bearer token; unsigned/tampered requests are rejected.
    const sample = detRes.data.detections.find((d) => d.evidenceLinks.vehicle);
    assert.ok(sample);
    const signedImg = await fetch(`${state.base}${sample.evidenceLinks.vehicle}`);
    assert.equal(signedImg.status, 200);
    assert.match(signedImg.headers.get('content-type') || '', /image\//);

    const unsignedImg = await fetch(`${state.base}/api/detection-evidence/${sample.id}/vehicle`);
    assert.equal(unsignedImg.status, 401);

    const tamperedUrl = sample.evidenceLinks.vehicle.replace(`/vehicle?`, `/frame?`);
    const tamperedImg = await fetch(`${state.base}${tamperedUrl}`);
    assert.equal(tamperedImg.status, 401);

    const unsignedJobs = await api('/api/processing/jobs');
    assert.equal(unsignedJobs.status, 401);

    // Live webcam auto-detect path with cameraId omitted/null.
    const liveRes1 = await api('/api/live/detect', {
      method: 'POST',
      token: state.operatorToken,
      body: { image: state.fixtures.liveFrames[0], autoCalibrate: true, sessionId: 'pipeline-live-case2' },
    });
    assert.equal(liveRes1.status, 200, JSON.stringify(liveRes1.data));
    assert.equal(liveRes1.data.speedPermitted, false);
    assert.ok(Array.isArray(liveRes1.data.detections));
    for (const d of liveRes1.data.detections) {
      assert.equal(d.measuredSpeedKmh, null);
      assert.equal(d.speedReliable, false);
    }
    const liveRes2 = await api('/api/live/detect', {
      method: 'POST',
      token: state.operatorToken,
      body: {
        image: state.fixtures.liveFrames[1],
        autoCalibrate: true,
        sessionId: 'pipeline-live-case2',
        cameraId: null,
      },
    });
    assert.equal(liveRes2.status, 200, JSON.stringify(liveRes2.data));
    assert.equal(liveRes2.data.physicalScaleEstablished, false);
  });

  await t.test('CASE 3 overspeed: measured reference establishes metric scale and flags only >60 km/h tracks', async () => {
    const fx = state.fixtures;
    const upload = await api('/api/videos/analyze', {
      method: 'POST',
      token: state.operatorToken,
      form: videoForm(fx.over, {
        referenceDistanceMetres: fx.refDistance,
        referencePoints: JSON.stringify(fx.refPoints),
        hfovDeg: fx.hfovDeg,
      }),
    });
    assert.equal(upload.status, 202, JSON.stringify(upload.data));
    const jobId = upload.data.job.id;
    state.jobs.case3Over = jobId;

    const done = await waitForJob(jobId, { label: 'CASE 3 overspeed job' });
    assert.equal(done.job.status, 'Completed', done.job.error_message || JSON.stringify(done.job));
    assert.equal(done.job.progress, 100);
    assert.equal(done.job.physicalScaleEstablished, true);
    assert.equal(done.job.speedPermitted, true);
    assert.equal(done.job.speedUnavailableReason, null);
    assert.equal(done.job.speedLimit, 60);
    assert.ok(done.job.speedMeasurements >= 1);

    const detRes = await api(`/api/processing/jobs/${jobId}/detections`, { token: state.adminToken });
    const mainDetections = detRes.data.detections.filter(
      (d) => d.plate_registration_number === 'MH12AB1234' && d.speedReliable
    );
    assert.ok(mainDetections.length > 0, 'expected reliable speed on MH12AB1234');
    const bestMain = mainDetections.reduce((a, b) => (b.measured_speed_kmh > a.measured_speed_kmh ? b : a));
    assert.ok(bestMain.measured_speed_kmh > 60, `expected >60 km/h, got ${bestMain.measured_speed_kmh}`);
    assert.ok(Math.abs(bestMain.measured_speed_kmh - 78) < 78 * 0.18, `expected ~78 km/h, got ${bestMain.measured_speed_kmh}`);

    const normalDetections = detRes.data.detections.filter(
      (d) => d.plate_registration_number === 'KA05CD4821' && d.speedReliable
    );
    for (const nd of normalDetections) {
      assert.ok(nd.measured_speed_kmh < 60, `52 km/h vehicle measured above limit: ${nd.measured_speed_kmh}`);
      assert.equal(nd.violationId, null);
    }

    assert.ok(done.violations.length >= 1);
    for (const v of done.violations) {
      assert.ok(v.measured_speed_kmh > 60);
      assert.ok(v.measured_speed_kmh !== null);
    }

    const listRes = await api('/api/violations?status=open&limit=100', { token: state.viewerToken });
    assert.equal(listRes.status, 200);
    const jobOpen = listRes.data.violations.filter((v) => v.job_id === jobId);
    assert.ok(jobOpen.length >= 1);
    for (const v of jobOpen) {
      assert.equal(v.recordLabel, RECORD_LABEL);
      assert.equal(v.record_type, 'INTERNAL VIOLATION RECORD');
      assert.equal(v.applicable_limit_kmh, 60);
      assert.ok(v.measured_speed_kmh > v.applicable_limit_kmh);
      assert.ok(v.evidenceLinks.vehicle && v.evidenceLinks.plate && v.evidenceLinks.frame && v.evidenceLinks.video);
    }
    state.violations.overOpen = jobOpen.filter((v) => v.registration_number === 'MH12AB1234');
    assert.ok(state.violations.overOpen.length >= 1);

    // Check browser-playable video evidence streaming via signed URLs (no Bearer header).
    const jobVideoRes = await fetch(`${state.base}${done.job.videoUrl}`);
    assert.equal(jobVideoRes.status, 200);
    assert.match(jobVideoRes.headers.get('content-type') || '', /video\/mp4/);
    const jobVideoBytes = Buffer.from(await jobVideoRes.arrayBuffer());
    assert.ok(jobVideoBytes.length > 10000);
    assert.equal(jobVideoBytes.subarray(4, 8).toString('ascii'), 'ftyp');

    const violVideoRes = await fetch(`${state.base}${jobOpen[0].evidenceLinks.video}`);
    assert.equal(violVideoRes.status, 200);
    assert.match(violVideoRes.headers.get('content-type') || '', /video\/mp4/);

    const previewRes = await fetch(`${state.base}${done.job.previewFrameUrl}`);
    assert.equal(previewRes.status, 200);
    assert.match(previewRes.headers.get('content-type') || '', /image\/jpeg/);

    // Status filter and search behavior.
    const needsReviewSearch = await api(`/api/violations?status=open&search=${jobOpen[0].violation_code}`, {
      token: state.viewerToken,
    });
    assert.equal(needsReviewSearch.status, 200);
    assert.equal(needsReviewSearch.data.violations.length, 1);
  });

  await t.test('CASE 3 normal speed (45 km/h vs 60 limit) produces zero violations', async () => {
    const fx = state.fixtures;
    const upload = await api('/api/videos/analyze', {
      method: 'POST',
      token: state.adminToken,
      form: videoForm(fx.normal, {
        referenceDistanceMetres: fx.refDistance,
        referencePoints: fx.refPoints,
        hfovDeg: fx.hfovDeg,
      }),
    });
    assert.equal(upload.status, 202, JSON.stringify(upload.data));
    const done = await waitForJob(upload.data.job.id, { label: 'CASE 3 normal job' });
    assert.equal(done.job.status, 'Completed', done.job.error_message || JSON.stringify(done.job));
    assert.equal(done.job.speedPermitted, true);
    assert.equal(done.violations.length, 0, `unexpected violations: ${JSON.stringify(done.violations)}`);

    const detRes = await api(`/api/processing/jobs/${done.job.id}/detections`, { token: state.adminToken });
    const main = detRes.data.detections.filter(
      (d) => d.plate_registration_number === 'MH12AB1234' && d.speedReliable
    );
    assert.ok(main.length > 0);
    for (const m of main) {
      assert.ok(m.measured_speed_kmh > 30 && m.measured_speed_kmh < 60, `expected ~45 km/h, got ${m.measured_speed_kmh}`);
    }
  });

  await t.test('CASE 1: previously validated DB homography yields metric speed without new reference input', async () => {
    const fx = state.fixtures;
    const upload = await api('/api/processing/jobs/upload', {
      method: 'POST',
      token: state.operatorToken,
      form: videoForm(fx.over, { cameraId: String(state.case1CameraId), autoStart: 'true' }),
    });
    assert.equal(upload.status, 201, JSON.stringify(upload.data));
    assert.equal(upload.data.autoStarted, true);
    const jobId = upload.data.job.id;

    const done = await waitForJob(jobId, { label: 'CASE 1 validated homography job' });
    assert.equal(done.job.status, 'Completed', done.job.error_message || JSON.stringify(done.job));
    assert.equal(done.job.physicalScaleEstablished, true);
    assert.equal(done.job.speedPermitted, true);
    assert.equal(done.job.autoCalibration?.method, 'validated-db-homography');
    assert.ok(done.violations.length >= 1, 'expected overspeed violation from CASE 1 job');
    for (const v of done.violations) {
      assert.ok(v.measured_speed_kmh > 60);
    }
    state.violations.case1OverOpen = done.violations.filter((v) => v.registration_number === 'MH12AB1234');
    assert.ok(state.violations.case1OverOpen.length >= 1);
  });

  await t.test('camera movement latches CAM MOVEMENT status, disables speed, keeps OCR and creates no violations', async () => {
    const fx = state.fixtures;
    const upload = await api('/api/videos/analyze', {
      method: 'POST',
      token: state.adminToken,
      form: videoForm(fx.shake, {
        referenceDistanceMetres: fx.refDistance,
        referencePoints: JSON.stringify(fx.refPoints),
        hfovDeg: fx.hfovDeg,
      }),
    });
    assert.equal(upload.status, 202);
    const done = await waitForJob(upload.data.job.id, { label: 'camera movement job' });
    assert.equal(done.job.status, 'Completed', done.job.error_message || JSON.stringify(done.job));
    assert.equal(done.job.physicalScaleEstablished, true);
    assert.equal(done.job.cameraMovementDetected, true);
    assert.equal(done.job.speedPermitted, false);
    assert.equal(done.job.calibrationStatus, 'CAMERA MOVEMENT DETECTED');
    assert.equal(done.violations.length, 0);

    const detRes = await api(`/api/processing/jobs/${done.job.id}/detections`, { token: state.adminToken });
    assert.ok(detRes.data.detections.length > 0);
    for (const d of detRes.data.detections) {
      assert.equal(d.measured_speed_kmh, null);
      assert.equal(d.speedReliable, false);
      assert.equal(d.speedUnavailableReason, 'CAMERA MOVEMENT DETECTED');
    }
    assert.ok(detRes.data.detections.some((d) => d.plate_registration_number === 'MH12AB1234'));
  });

  await t.test('corrupt video fails cleanly with error message and progress below 100; /process guards work', async () => {
    const corruptForm = new FormData();
    corruptForm.append(
      'video',
      new Blob([Buffer.from('this is not a valid mp4 container at all')], { type: 'video/mp4' }),
      'corrupt.mp4'
    );
    const upload = await api('/api/videos/analyze', { method: 'POST', token: state.adminToken, form: corruptForm });
    assert.equal(upload.status, 202);
    const jobId = upload.data.job.id;
    state.jobs.corrupt = jobId;

    const done = await waitForJob(jobId, { label: 'corrupt video job', timeoutMs: 90000 });
    assert.equal(done.job.status, 'Failed');
    assert.ok(done.job.progress < 100);
    assert.ok(done.job.error_message && done.job.error_message.length > 5);
    assert.equal(done.violations.length, 0);

    // Manual process endpoint can be invoked on a failed job; invalid reference input is rejected first.
    const badOpts = await api(`/api/processing/jobs/${jobId}/process`, {
      method: 'POST',
      token: state.operatorToken,
      body: { referencePoints: 'not-json' },
    });
    assert.equal(badOpts.status, 400);

    const retry = await api(`/api/processing/jobs/${jobId}/process`, {
      method: 'POST',
      token: state.operatorToken,
      body: {},
    });
    assert.equal(retry.status, 202);
    const immediateAgain = await api(`/api/processing/jobs/${jobId}/process`, {
      method: 'POST',
      token: state.operatorToken,
      body: {},
    });
    assert.equal(immediateAgain.status, 409);
    const failedAgain = await waitForJob(jobId, { label: 'retried corrupt job', timeoutMs: 90000 });
    assert.equal(failedAgain.job.status, 'Failed');

    const missingJob = await api('/api/processing/jobs/999999', { token: state.adminToken });
    assert.equal(missingJob.status, 404);
    const missingProcess = await api('/api/processing/jobs/999999/process', {
      method: 'POST',
      token: state.operatorToken,
      body: {},
    });
    assert.equal(missingProcess.status, 404);
  });

  await t.test('RBAC: viewer cannot mutate settings, review, upload or notify; operator cannot review', async () => {
    const targetId = state.violations.overOpen[0].id;
    const checks = [
      ['PUT', '/api/settings', { defaultSpeedLimitKmh: 70 }, state.viewerToken],
      ['PATCH', `/api/violations/${targetId}`, { decision: 'Approved', registrationNumber: 'MH12AB1234' }, state.viewerToken],
      ['PATCH', `/api/violations/${targetId}`, { decision: 'Rejected', reason: 'viewer attempt' }, state.viewerToken],
      ['POST', '/api/videos/analyze', null, state.viewerToken],
      ['POST', `/api/violations/${targetId}/notify`, {}, state.viewerToken],
      ['PATCH', `/api/violations/${targetId}`, { decision: 'Rejected', reason: 'operator attempt' }, state.operatorToken],
      ['PUT', '/api/settings', { defaultSpeedLimitKmh: 70 }, state.operatorToken],
    ];
    for (const [method, pathName, body, token] of checks) {
      const form = pathName === '/api/videos/analyze' ? videoForm(state.fixtures.over) : undefined;
      const res = await api(pathName, { method, token, body: form ? undefined : body, form });
      assert.equal(res.status, 403, `${method} ${pathName} expected 403, got ${res.status}`);
    }
    const stillOpen = await api('/api/violations?status=open&limit=100', { token: state.viewerToken });
    const found = stillOpen.data.violations.find((v) => v.id === targetId);
    assert.ok(found, 'viewer 403 attempt must not modify violation');
    assert.equal(found.status, 'Pending Review');
  });

  await t.test('owner OTP delivery BLOCKED when SMS unconfigured; no full mobile ever exposed', async () => {
    process.env.SMS_PROVIDER = 'none';
    const createRes = await api('/api/owner-registrations', {
      method: 'POST',
      body: {
        registrationNumber: 'MH12AB1234',
        vehicleType: 'Car',
        ownerName: 'Test Owner',
        mobileNumber: '9876543210',
        consentConfirmed: true,
        consentText: 'I confirm authorization for this vehicle.',
      },
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.data.verification.status, 'BLOCKED');
    assert.equal(createRes.data.registration.mobileMasked, 'XXXXXX3210');
    assert.equal(createRes.data.registration.verificationStatus, 'PENDING OTP');
    assert.equal(JSON.stringify(createRes.data).includes('9876543210'), false);
    state.ownerId = createRes.data.registration.id;

    const resend = await api(`/api/owner-registrations/${state.ownerId}/resend-otp`, { method: 'POST' });
    assert.equal(resend.status, 503);
    assert.equal(resend.data.status, 'BLOCKED');

    const verifyBlocked = await api(`/api/owner-registrations/${state.ownerId}/verify-otp`, {
      method: 'POST',
      body: { otp: '123456' },
    });
    assert.equal(verifyBlocked.status, 503);
    assert.equal(verifyBlocked.data.status, 'BLOCKED');

    const list = await api('/api/owner-registrations', { token: state.adminToken });
    assert.equal(list.status, 200);
    assert.equal(JSON.stringify(list.data).includes('9876543210'), false);
  });

  await t.test('accept/reject state machine, internal challan dedupe, persistence and LANELENS_CHALLAN_AUTHORITY ignored', async () => {
    // Insert deterministic unmatched + reject candidates alongside real pipeline violations.
    const now = new Date().toISOString();
    const insertSynthetic = (code, plate) => {
      const r = db.prepare(`
        INSERT INTO violations (
          violation_code, vehicle_category, registration_number, measured_speed_kmh,
          applicable_limit_kmh, excess_speed_kmh, status, captured_at, created_at,
          violation_reason, record_type, record_label, processing_status
        ) VALUES (?, 'Car', ?, 78, 60, 18, 'Pending Review', ?, ?, 'Overspeed', 'INTERNAL VIOLATION RECORD', ?, 'PENDING REVIEW')
      `).run(code, plate, now, now, RECORD_LABEL);
      return Number(r.lastInsertRowid);
    };
    const rejectId = insertSynthetic('VIOL-SYN-REJECT', 'MH14ZZ8888');
    const unmatchedId = insertSynthetic('VIOL-SYN-UNMATCHED', 'MH14ZZ9999');
    const plateReviewId = insertSynthetic('VIOL-SYN-PLATEREV', null);
    state.violations.syntheticRejectId = rejectId;
    state.violations.unmatchedId = unmatchedId;

    const firstId = state.violations.overOpen[0].id;
    state.violations.firstId = firstId;

    // Reject requires reason.
    const noReason = await api(`/api/violations/${rejectId}`, {
      method: 'PATCH',
      token: state.adminToken,
      body: { decision: 'Rejected' },
    });
    assert.equal(noReason.status, 400);

    const rejected = await api(`/api/violations/${rejectId}`, {
      method: 'PATCH',
      token: state.adminToken,
      body: { decision: 'Rejected', reason: 'Plate region blurred beyond verification.' },
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.data.challanId, null);
    assert.equal(rejected.data.challan, null);

    const approveAfterReject = await api(`/api/violations/${rejectId}`, {
      method: 'PATCH',
      token: state.adminToken,
      body: { decision: 'Approved', registrationNumber: 'MH12AB1234' },
    });
    assert.equal(approveAfterReject.status, 409);

    const repeatReject = await api(`/api/violations/${rejectId}`, {
      method: 'PATCH',
      token: state.adminToken,
      body: { decision: 'Rejected', reason: 'Plate region blurred beyond verification.' },
    });
    assert.equal(repeatReject.status, 200);
    assert.equal(repeatReject.data.challanId, null);

    // Plate verification required updates registration and match status.
    const plateReview = await api(`/api/violations/${plateReviewId}`, {
      method: 'PATCH',
      token: state.adminToken,
      body: { decision: 'Plate Verification Required', registrationNumber: 'MH12AB1234', reason: 'Re-read plate crop.' },
    });
    assert.equal(plateReview.status, 200);
    assert.equal(plateReview.data.violation.status, 'Plate Verification Required');

    // First-time approve on overOpen[0] (owner still PENDING OTP -> not matched verified).
    process.env.SMS_PROVIDER = 'none';
    process.env.LANELENS_CHALLAN_AUTHORITY = 'Pretend Government Authority';
    const approve = await api(`/api/violations/${firstId}`, {
      method: 'PATCH',
      token: state.adminToken,
      body: { decision: 'Approved', registrationNumber: 'MH12AB1234', reason: 'Evidence reviewed.' },
    });
    delete process.env.LANELENS_CHALLAN_AUTHORITY;
    assert.equal(approve.status, 200, JSON.stringify(approve.data));
    assert.match(approve.data.challanId || '', /^IRV-/);
    assert.equal(approve.data.recordType, 'INTERNAL VIOLATION RECORD');
    assert.equal(approve.data.recordLabel, RECORD_LABEL);
    assert.equal(approve.data.challan.record_type, 'INTERNAL VIOLATION RECORD');
    assert.equal(approve.data.challan.record_label, RECORD_LABEL);
    state.challanFirstRef = approve.data.challanId;

    const dbChallan = db.prepare('SELECT * FROM challans WHERE violation_id = ?').get(firstId);
    assert.ok(dbChallan);
    assert.equal(dbChallan.record_type, 'INTERNAL VIOLATION RECORD');
    assert.equal(dbChallan.record_label, RECORD_LABEL);
    assert.equal(dbChallan.limit_kmh, 60);
    assert.ok(dbChallan.measured_speed_kmh > 60);
    assert.equal(dbChallan.registration_number, 'MH12AB1234');
    assert.ok(dbChallan.vehicle_image_path && dbChallan.evidence_frame_path);

    // Repeat approval returns identical record and inserts nothing.
    const repeat = await api(`/api/violations/${firstId}`, {
      method: 'PATCH',
      token: state.adminToken,
      body: { decision: 'Approved', registrationNumber: 'MH12AB1234' },
    });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.data.challanId, approve.data.challanId);
    assert.equal(repeat.data.recordLabel, RECORD_LABEL);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM challans WHERE violation_id = ?').get(firstId).c, 1);

    const rejectAfterApprove = await api(`/api/violations/${firstId}`, {
      method: 'PATCH',
      token: state.adminToken,
      body: { decision: 'Rejected', reason: 'Too late to reject.' },
    });
    assert.equal(rejectAfterApprove.status, 409);

    // Approved list via API returns challan object with exact label.
    const approvedList = await api('/api/violations?status=Approved&limit=100', { token: state.viewerToken });
    const foundApproved = approvedList.data.violations.find((v) => v.id === firstId);
    assert.ok(foundApproved);
    assert.ok(foundApproved.challan);
    assert.equal(foundApproved.challan.recordLabel, RECORD_LABEL);
    assert.equal(foundApproved.challan.record_type, 'INTERNAL VIOLATION RECORD');

    // Approve unmatched owner violation -> notify still blocked with 409 for owner mismatch.
    process.env.SMS_PROVIDER = 'none';
    const approveUnmatched = await api(`/api/violations/${unmatchedId}`, {
      method: 'PATCH',
      token: state.adminToken,
      body: { decision: 'Approved', registrationNumber: 'MH14ZZ9999', reason: 'Valid plate, no registered owner.' },
    });
    assert.equal(approveUnmatched.status, 200);
    assert.equal(approveUnmatched.data.violation.owner_match_status, 'UNMATCHED');
    assert.equal(approveUnmatched.data.violation.owner_name, null);
    const unmatchedNotify = await api(`/api/violations/${unmatchedId}/notify`, {
      method: 'POST',
      token: state.adminToken,
    });
    assert.equal(unmatchedNotify.status, 409);
  });

  await t.test('OTP verification via mock SMS webhook, manual notify BLOCKED/sent/DUPLICATE_BLOCKED, auto-send on approve', async () => {
    // Start local HTTP mock SMS webhook.
    state.mockMessages = [];
    let mockCounter = 0;
    mockServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch { /* ignore */ }
        mockCounter += 1;
        state.mockMessages.push({ ...parsed, id: `mock-${mockCounter}`, auth: req.headers.authorization });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'sent', id: `mock-${mockCounter}` }));
      });
    });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    process.env.SMS_WEBHOOK_URL = `http://127.0.0.1:${mockServer.address().port}/sms`;
    process.env.SMS_PROVIDER = 'webhook';

    // Resend OTP now succeeds via webhook.
    const resend = await api(`/api/owner-registrations/${state.ownerId}/resend-otp`, { method: 'POST' });
    assert.equal(resend.status, 200, JSON.stringify(resend.data));
    const otpMessages = state.mockMessages.filter((m) => m.purpose === 'owner-verification');
    assert.ok(otpMessages.length >= 1);
    const latestOtpMsg = otpMessages[otpMessages.length - 1];
    const otpMatch = String(latestOtpMsg.message).match(/LaneLens verification code: (\d{6})/);
    assert.ok(otpMatch, `OTP not found in message: ${latestOtpMsg.message}`);
    const otp = otpMatch[1];

    const wrongOtp = await api(`/api/owner-registrations/${state.ownerId}/verify-otp`, {
      method: 'POST',
      body: { otp: otp === '000000' ? '111111' : '000000' },
    });
    assert.equal(wrongOtp.status, 400);

    const verify = await api(`/api/owner-registrations/${state.ownerId}/verify-otp`, {
      method: 'POST',
      body: { otp },
    });
    assert.equal(verify.status, 200, JSON.stringify(verify.data));
    assert.ok(verify.data.ownerToken);
    assert.equal(verify.data.registration.verificationStatus, 'VERIFIED');
    assert.equal(JSON.stringify(verify.data).includes('9876543210'), false);

    // Now firstId is MATCHED VERIFIED (verify-otp updates open/approved non-rejected rows for that plate).
    const firstId = state.violations.firstId;
    const refreshedViolations = await api('/api/violations?status=Approved&limit=100', { token: state.adminToken });
    const firstRow = refreshedViolations.data.violations.find((v) => v.id === firstId);
    assert.equal(firstRow.owner_match_status, 'MATCHED VERIFIED');
    assert.equal(firstRow.ownerName, 'Test Owner');
    assert.equal(firstRow.ownerMobileMasked, 'XXXXXX3210');

    // Manual notify when provider unconfigured -> 503 BLOCKED, sent:false, attempts unchanged (0).
    process.env.SMS_PROVIDER = 'none';
    const blockedNotify = await api(`/api/violations/${firstId}/notify`, {
      method: 'POST',
      token: state.adminToken,
    });
    assert.equal(blockedNotify.status, 503, JSON.stringify(blockedNotify.data));
    assert.equal(blockedNotify.data.status, 'BLOCKED');
    assert.equal(blockedNotify.data.delivery.sent, false);
    assert.equal(blockedNotify.data.delivery.attempts, 0);

    const notifList1 = await api('/api/notifications', { token: state.adminToken });
    const blockedEntry = notifList1.data.notifications.find((n) => n.violationId === firstId);
    assert.ok(blockedEntry);
    assert.equal(blockedEntry.status, 'BLOCKED');
    assert.equal(blockedEntry.recipientMasked, 'XXXXXX3210');
    assert.equal(JSON.stringify(notifList1.data).includes('9876543210'), false);

    // Manual notify with webhook provider -> sent:true; repeat -> 409 DUPLICATE_BLOCKED.
    process.env.SMS_PROVIDER = 'webhook';
    const sentNotify = await api(`/api/violations/${firstId}/notify`, {
      method: 'POST',
      token: state.adminToken,
    });
    assert.equal(sentNotify.status, 200, JSON.stringify(sentNotify.data));
    assert.equal(sentNotify.data.delivery.sent, true);
    assert.equal(sentNotify.data.delivery.status, 'sent');
    assert.equal(sentNotify.data.delivery.attempts, 1);
    assert.ok(sentNotify.data.delivery.sentAt);
    const sentToMock = state.mockMessages.find(
      (m) => m.purpose === 'violation-notification' && String(m.message).includes(`Reference: ${state.challanFirstRef}`)
    );
    assert.ok(sentToMock, 'expected mock webhook to receive violation notification SMS');
    assert.equal(sentToMock.to, '9876543210');

    const dupNotify = await api(`/api/violations/${firstId}/notify`, {
      method: 'POST',
      token: state.adminToken,
    });
    assert.equal(dupNotify.status, 409);
    assert.equal(dupNotify.data.status, 'DUPLICATE_BLOCKED');

    // Auto-send on first-time approve of a SECOND MH12AB1234 violation (from CASE 1 job) with webhook enabled.
    const secondCandidates = (state.violations.case1OverOpen || [])
      .filter((v) => v.id !== firstId);
    assert.ok(secondCandidates.length >= 1, 'expected at least two distinct MH12AB1234 overspeed violations');
    const secondId = secondCandidates[0].id;

    process.env.LANELENS_CHALLAN_AUTHORITY = 'Should Never Make It Official';
    const secondApprove = await api(`/api/violations/${secondId}`, {
      method: 'PATCH',
      token: state.adminToken,
      body: { decision: 'Approved', registrationNumber: 'MH12AB1234', reason: 'Second vehicle event accepted.' },
    });
    delete process.env.LANELENS_CHALLAN_AUTHORITY;
    assert.equal(secondApprove.status, 200, JSON.stringify(secondApprove.data));
    assert.equal(secondApprove.data.recordType, 'INTERNAL VIOLATION RECORD');
    assert.equal(secondApprove.data.recordLabel, RECORD_LABEL);
    assert.notEqual(secondApprove.data.challanId, state.challanFirstRef);
    const secondRef = secondApprove.data.challanId;

    const deadline = Date.now() + 20000;
    let autoEntry = null;
    while (Date.now() < deadline) {
      const list = await api('/api/notifications', { token: state.adminToken });
      autoEntry = list.data.notifications.find((n) => n.violationId === secondId) || null;
      if (autoEntry && autoEntry.status === 'sent') break;
      await sleep(300);
    }
    assert.ok(autoEntry, 'auto-send did not create a notification delivery row');
    assert.equal(autoEntry.status, 'sent', `auto-send status: ${autoEntry.status} err=${autoEntry.lastError}`);
    assert.ok(
      state.mockMessages.some(
        (m) => m.purpose === 'violation-notification' && String(m.message).includes(`Reference: ${secondRef}`)
      ),
      'mock webhook did not receive auto-send SMS'
    );

    // Persisted on disk: open a separate SQLite connection to the database file.
    const { DatabaseSync } = await import('node:sqlite');
    const reader = new DatabaseSync(process.env.DB_PATH, { readOnly: true });
    const persistedRows = reader.prepare('SELECT record_type, record_label, reference FROM challans').all();
    reader.close();
    assert.ok(persistedRows.length >= 3);
    assert.ok(persistedRows.every((r) => r.record_type === 'INTERNAL VIOLATION RECORD' && r.record_label === RECORD_LABEL));
    assert.ok(persistedRows.some((r) => r.reference === state.challanFirstRef) && secondRef);
  });
});
