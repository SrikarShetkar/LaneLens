import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import db from '../db.js';
import {
  getActiveCalibration,
  invalidateCalibration,
  saveCalibration,
  saveCalibrationTest,
  usesPostgresCalibration,
} from '../calibrationStore.js';

const router = express.Router();
const cvServiceUrl = process.env.CV_SERVICE_URL || 'http://127.0.0.1:8000';
const storageDir = process.env.LANELENS_STORAGE_DIR
  ? path.resolve(process.env.LANELENS_STORAGE_DIR)
  : path.join(process.cwd(), 'server', 'storage');
const videoDir = path.join(storageDir, 'videos');
const processedDir = path.join(storageDir, 'processed');
const evidenceDir = path.join(storageDir, 'evidence');
fs.mkdirSync(videoDir, { recursive: true });
fs.mkdirSync(processedDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const videoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, videoDir),
    filename: (_req, file, callback) => {
      const safeExtension = path.extname(file.originalname).toLowerCase();
      callback(null, `${crypto.randomUUID()}${safeExtension}`);
    },
  }),
  limits: { fileSize: 500 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    const allowedMimeTypes = new Set([
      'video/mp4',
      'video/webm',
      'video/quicktime',
      'video/x-m4v',
    ]);
    const allowedExtensions = new Set(['.mp4', '.webm', '.mov', '.m4v']);
    const extension = path.extname(file.originalname).toLowerCase();
    if (!allowedMimeTypes.has(file.mimetype) || !allowedExtensions.has(extension)) {
      return callback(new Error('Only MP4, WebM, MOV, or M4V video files are accepted.'));
    }
    callback(null, true);
  },
});

function isoNow() {
  return new Date().toISOString();
}

function getSystemSettings() {
  return db.prepare('SELECT * FROM system_settings WHERE id = 1').get();
}

function normalizeVehicleCategory(category) {
  const value = String(category || '').trim().toLowerCase();
  if (value === 'motorbike' || value === 'motorcycle') return 'Motorcycle';
  if (value === 'bus') return 'Bus';
  if (value === 'truck') return 'Truck';
  if (value === 'car') return 'Car';
  return 'Other';
}

function getApplicableLimit(camera, category, capturedAt = isoNow()) {
  const normalizedCategory = normalizeVehicleCategory(category);
  if (camera?.road_segment_id) {
    const roadLimit = db.prepare(`
      SELECT *
      FROM speed_limits
      WHERE road_segment_id = ?
        AND LOWER(vehicle_category) = LOWER(?)
        AND effective_from <= ?
        AND (effective_to IS NULL OR effective_to >= ?)
      ORDER BY effective_from DESC
      LIMIT 1
    `).get(camera.road_segment_id, normalizedCategory, capturedAt, capturedAt);
    if (roadLimit) {
      return {
        limitKmh: Number(roadLimit.limit_kmh),
        source: roadLimit.source,
        effectiveFrom: roadLimit.effective_from,
      };
    }
  }

  const settings = getSystemSettings();
  if (settings?.default_speed_limit_kmh != null) {
    return {
      limitKmh: Number(settings.default_speed_limit_kmh),
      source: settings.default_limit_source || 'Administrator default',
      effectiveFrom: settings.default_limit_effective_from || null,
    };
  }
  return null;
}

function saveEvidenceImage(value, prefix) {
  if (typeof value !== 'string' || !value) return null;
  const base64 = value.includes(',') ? value.split(',', 2)[1] : value;
  if (!/^[A-Za-z0-9+/=]+$/.test(base64)) return null;
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length || buffer.length > 8 * 1024 * 1024) return null;
  const filePath = path.join(evidenceDir, `${prefix}-${crypto.randomUUID()}.jpg`);
  fs.writeFileSync(filePath, buffer);
  return filePath;
}

function normalizeRegistration(value) {
  return typeof value === 'string'
    ? value.toUpperCase().replace(/[^A-Z0-9]/g, '')
    : '';
}

function normalizeCalibrationRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    camera_id: row.camera_id,
    version: row.version,
    homography_json:
      typeof row.homography_json === 'string'
        ? row.homography_json
        : JSON.stringify(row.homography_json),
    calibration_points_json:
      typeof row.calibration_points_json === 'string'
        ? row.calibration_points_json
        : JSON.stringify(row.calibration_points_json),
    image_width: row.image_width,
    image_height: row.image_height,
    quality: row.quality,
    calibrated_by: row.calibrated_by,
    calibrated_at: row.calibrated_at,
    active: row.active,
    camera_signature:
      typeof (row.camera_signature ?? row.camera_signature_json) === 'string'
        ? (row.camera_signature ?? row.camera_signature_json)
        : JSON.stringify(row.camera_signature || row.camera_signature_json || {}),
    test_result:
      typeof (row.test_result ?? row.test_result_json) === 'string'
        ? (row.test_result ?? row.test_result_json)
        : JSON.stringify(row.test_result || row.test_result_json || null),
  };
}

function cameraSignatureMatches(saved, current) {
  if (!saved || !current) return false;
  if (Object.keys(saved).length === 0) return false;
  const savedSignature = typeof saved === 'string' ? JSON.parse(saved) : saved;
  const stableKeys = ['deviceId', 'facingMode', 'width', 'height', 'zoom', 'orientation'];
  return stableKeys.every((key) => {
    if (savedSignature[key] == null || current[key] == null) return true;
    return String(savedSignature[key]) === String(current[key]);
  });
}

async function loadActiveCalibration(cameraId) {
  if (usesPostgresCalibration()) {
    return normalizeCalibrationRow(await getActiveCalibration(cameraId));
  }
  return db.prepare(`
    SELECT * FROM camera_calibrations
    WHERE camera_id = ? AND active = 1
    ORDER BY id DESC
    LIMIT 1
  `).get(cameraId);
}

function isIndianPlate(value) {
  return /^[A-Z]{2}[0-9]{2}[A-Z]{1,2}[0-9]{4}$/.test(normalizeRegistration(value));
}

function requireText(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    const error = new Error(`${field} is required.`);
    error.status = 400;
    throw error;
  }
  return value.trim();
}

function requirePositiveNumber(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    const error = new Error(`${field} must be a positive number.`);
    error.status = 400;
    throw error;
  }
  return number;
}

router.get('/dashboard', (_req, res) => {
  const activeCameras = db.prepare(
    "SELECT COUNT(*) AS count FROM cameras WHERE status = 'Active'"
  ).get().count;
  const processedVehicles = db.prepare(`
    SELECT (
      (SELECT COUNT(*) FROM vehicle_detections) +
      (SELECT COUNT(*) FROM live_detections)
    ) AS count
  `).get().count;
  const trackedVehicles = db.prepare(`
    SELECT COUNT(DISTINCT tracking_id) AS count
    FROM live_detections
    WHERE timestamp >= datetime('now', '-30 seconds')
  `).get().count;
  const violationCandidates = db.prepare(
    "SELECT COUNT(*) AS count FROM violations WHERE status != 'Rejected'"
  ).get().count;
  const pendingReviews = db.prepare(
    "SELECT COUNT(*) AS count FROM violations WHERE status = 'Pending Review' OR status = 'Plate Verification Required'"
  ).get().count;
  const approvedChallans = db.prepare(
    "SELECT COUNT(*) AS count FROM violations WHERE status = 'Approved' AND challan_code IS NOT NULL"
  ).get().count;
  const verifiedOverspeeding = db.prepare(
    "SELECT COUNT(*) AS count FROM violations WHERE measured_speed_kmh IS NOT NULL AND applicable_limit_kmh IS NOT NULL AND excess_speed_kmh IS NOT NULL"
  ).get().count;
  const recentActivity = db.prepare(`
    SELECT 'job:' || job_code AS activity_id,
           source_name AS label,
           status AS detail,
           created_at AS timestamp
    FROM processing_jobs
    UNION ALL
    SELECT 'live:' || id AS activity_id,
           vehicle_category AS label,
           'Tracking #' || tracking_id || ' · ' || printf('%.1f%%', confidence * 100) AS detail,
           timestamp AS timestamp
    FROM live_detections
    ORDER BY timestamp DESC
    LIMIT 8
  `).all();

  res.json({
    activeCameraCount: Number(activeCameras),
    vehiclesCurrentlyTracked: Number(trackedVehicles),
    totalProcessedVehicles: Number(processedVehicles),
    violationCandidates: Number(violationCandidates),
    verifiedOverspeeding: Number(verifiedOverspeeding),
    pendingReviews: Number(pendingReviews),
    approvedDemoChallans: Number(approvedChallans),
    recentActivity,
  });
});

router.get('/settings', (_req, res) => {
    const settings = getSystemSettings();
    res.json({
      settings: {
        defaultSpeedLimitKmh: settings?.default_speed_limit_kmh ?? null,
        defaultLimitSource: settings?.default_limit_source || null,
        defaultLimitEffectiveFrom: settings?.default_limit_effective_from || null,
        detectionConfidence: Number(settings?.detection_confidence ?? 0.25),
        ocrConfidence: Number(settings?.ocr_confidence ?? 0.75),
      },
    });
});

router.put('/settings', (req, res) => {
    try {
      const current = getSystemSettings();
      const defaultSpeedLimit = Object.prototype.hasOwnProperty.call(
        req.body || {},
        'defaultSpeedLimitKmh'
      )
        ? (req.body.defaultSpeedLimitKmh == null
            ? null
            : requirePositiveNumber(req.body.defaultSpeedLimitKmh, 'Default speed limit'))
        : current.default_speed_limit_kmh;
      const defaultLimitSource = typeof req.body?.defaultLimitSource === 'string'
        ? req.body.defaultLimitSource.trim() || null
        : current.default_limit_source;
      const defaultLimitEffectiveFrom = typeof req.body?.defaultLimitEffectiveFrom === 'string'
        ? req.body.defaultLimitEffectiveFrom.trim() || null
        : current.default_limit_effective_from;
      if (defaultLimitEffectiveFrom && !Number.isFinite(Date.parse(defaultLimitEffectiveFrom))) {
        return res.status(400).json({ error: 'Default limit effective date must be valid.' });
      }
      const detectionConfidence = req.body?.detectionConfidence == null
        ? current.detection_confidence
        : Number(req.body.detectionConfidence);
      const ocrConfidence = req.body?.ocrConfidence == null
        ? current.ocr_confidence
        : Number(req.body.ocrConfidence);
      if (!Number.isFinite(detectionConfidence) || detectionConfidence < 0.05 || detectionConfidence > 0.95) {
        return res.status(400).json({ error: 'Detection confidence must be between 0.05 and 0.95.' });
      }
      if (!Number.isFinite(ocrConfidence) || ocrConfidence < 0 || ocrConfidence > 1) {
        return res.status(400).json({ error: 'OCR confidence must be between 0 and 1.' });
      }
      db.prepare(`
        UPDATE system_settings
        SET default_speed_limit_kmh = ?,
            default_limit_source = ?,
            default_limit_effective_from = ?,
            detection_confidence = ?,
            ocr_confidence = ?,
            updated_at = ?
        WHERE id = 1
      `).run(
        defaultSpeedLimit,
        defaultLimitSource,
        defaultLimitEffectiveFrom,
        detectionConfidence,
        ocrConfidence,
        isoNow()
      );
      const updated = getSystemSettings();
      res.json({
        settings: {
          defaultSpeedLimitKmh: updated.default_speed_limit_kmh,
          defaultLimitSource: updated.default_limit_source,
          defaultLimitEffectiveFrom: updated.default_limit_effective_from,
          detectionConfidence: updated.detection_confidence,
          ocrConfidence: updated.ocr_confidence,
        },
      });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message });
    }
});

router.get('/road-segments', (_req, res) => {
  const segments = db.prepare(`
    SELECT r.*, (
      SELECT COUNT(*) FROM speed_limits s
      WHERE s.road_segment_id = r.id
    ) AS limit_count
    FROM road_segments r
    ORDER BY r.id DESC
  `).all();
  res.json({ segments });
});

router.post('/road-segments', (req, res) => {
  try {
    const name = requireText(req.body?.name, 'Segment name');
    const location = typeof req.body?.location === 'string' ? req.body.location.trim() : null;
    const direction = typeof req.body?.direction === 'string' ? req.body.direction.trim() : null;
    const now = isoNow();
    const result = db.prepare(`
      INSERT INTO road_segments (name, location, direction, status, created_at, updated_at)
      VALUES (?, ?, ?, 'Active', ?, ?)
    `).run(name, location, direction, now, now);
    const segment = db.prepare('SELECT * FROM road_segments WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json({ segment });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

router.get('/road-segments/:id/speed-limits', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid road segment ID.' });
  }
  const segment = db.prepare('SELECT * FROM road_segments WHERE id = ?').get(id);
  if (!segment) {
    return res.status(404).json({ error: 'Road segment not found.' });
  }
  const limits = db.prepare(`
    SELECT * FROM speed_limits
    WHERE road_segment_id = ?
    ORDER BY effective_from DESC, vehicle_category
  `).all(id);
  res.json({ segment, limits });
});

router.post('/road-segments/:id/speed-limits', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid road segment ID.' });
  }
  try {
    if (!db.prepare('SELECT id FROM road_segments WHERE id = ?').get(id)) {
      return res.status(404).json({ error: 'Road segment not found.' });
    }
    const vehicleCategory = requireText(req.body?.vehicleCategory, 'Vehicle category');
    const limitKmh = requirePositiveNumber(req.body?.limitKmh, 'Speed limit');
    const source = requireText(req.body?.source, 'Limit source');
    const effectiveFrom = requireText(req.body?.effectiveFrom, 'Effective date');
    if (!Number.isFinite(Date.parse(effectiveFrom))) {
      return res.status(400).json({ error: 'Effective date must be a valid date.' });
    }
    const effectiveTo = typeof req.body?.effectiveTo === 'string' && req.body.effectiveTo.trim()
      ? req.body.effectiveTo.trim()
      : null;
    const result = db.prepare(`
      INSERT INTO speed_limits (
        road_segment_id, vehicle_category, limit_kmh, source, effective_from, effective_to, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, vehicleCategory, limitKmh, source, effectiveFrom, effectiveTo, isoNow());
    const limit = db.prepare('SELECT * FROM speed_limits WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json({ limit });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

router.get('/cameras', (_req, res) => {
  const cameras = db.prepare(`
    SELECT c.id, c.camera_code, c.name, c.source_type, c.road_segment_id, c.location,
           c.status, c.calibrated, c.calibration_quality, c.created_at, c.updated_at,
           r.name AS road_segment_name
    FROM cameras c
    LEFT JOIN road_segments r ON r.id = c.road_segment_id
    ORDER BY c.id DESC
  `).all();
  res.json({ cameras });
});

router.post('/cameras', (req, res) => {
  try {
    const cameraCode = requireText(req.body?.cameraCode, 'Camera code');
    const name = requireText(req.body?.name, 'Camera name');
    const sourceType = requireText(req.body?.sourceType, 'Source type');
    if (!['Upload', 'Webcam', 'RTSP', 'IP'].includes(sourceType)) {
      return res.status(400).json({ error: 'Source type must be Upload, Webcam, RTSP, or IP.' });
    }
    const sourceUri = typeof req.body?.sourceUri === 'string' ? req.body.sourceUri.trim() : null;
    const location = typeof req.body?.location === 'string' ? req.body.location.trim() : null;
    const roadSegmentId = req.body?.roadSegmentId == null ? null : Number(req.body.roadSegmentId);
    if (roadSegmentId !== null && (!Number.isInteger(roadSegmentId) || roadSegmentId <= 0)) {
      return res.status(400).json({ error: 'Invalid road segment ID.' });
    }
    if (roadSegmentId !== null && !db.prepare('SELECT id FROM road_segments WHERE id = ?').get(roadSegmentId)) {
      return res.status(404).json({ error: 'Road segment not found.' });
    }
    const now = isoNow();
    const result = db.prepare(`
      INSERT INTO cameras (
        camera_code, name, source_type, source_uri, location, road_segment_id,
        status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'Not Configured', ?, ?)
    `).run(cameraCode, name, sourceType, sourceUri, location, roadSegmentId, now, now);
    const camera = db.prepare('SELECT * FROM cameras WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json({ camera });
  } catch (error) {
    if (String(error.message).includes('UNIQUE constraint')) {
      return res.status(409).json({ error: 'Camera code already exists.' });
    }
    res.status(error.status || 500).json({ error: error.message });
  }
});

router.post('/cameras/:id/connect', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid camera ID.' });
  }
  const camera = db.prepare('SELECT * FROM cameras WHERE id = ?').get(id);
  if (!camera) {
    return res.status(404).json({ error: 'Camera not found.' });
  }
  if (!['RTSP', 'IP'].includes(camera.source_type)) {
    return res.status(400).json({ error: 'This endpoint is for network camera sources only.' });
  }
  const sourceUri = typeof req.body?.sourceUri === 'string' ? req.body.sourceUri.trim() : camera.source_uri;
  if (typeof sourceUri !== 'string' || !/^rtsps?:\/\//i.test(sourceUri)) {
    db.prepare("UPDATE cameras SET status = 'Offline', updated_at = ? WHERE id = ?")
      .run(isoNow(), id);
    return res.status(400).json({ error: 'Enter a valid RTSP or RTSP/S URL.' });
  }

  db.prepare(`
    UPDATE cameras
    SET source_uri = ?, status = 'Testing', updated_at = ?
    WHERE id = ?
  `).run(sourceUri, isoNow(), id);

  const probe = spawn(ffmpegPath || 'ffmpeg', [
    '-v', 'error',
    '-rtsp_transport', 'tcp',
    '-stimeout', '5000000',
    '-i', sourceUri,
    '-t', '5',
    '-f', 'null',
    '-',
  ], { windowsHide: true });

  let stderr = '';
  let stdout = '';
  probe.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  probe.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  probe.on('error', () => {
    db.prepare("UPDATE cameras SET status = 'Offline', updated_at = ? WHERE id = ?")
      .run(isoNow(), id);
  });
  probe.on('close', (code) => {
    const status = code === 0 ? 'Active' : 'Offline';
    db.prepare('UPDATE cameras SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, isoNow(), id);
  });

  res.status(202).json({
    status: 'Testing',
    message: 'Backend connection test started. Refresh the camera status for the result.',
  });
});

router.get('/cameras/:id/stream', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid camera ID.' });
  }
  const camera = db.prepare('SELECT * FROM cameras WHERE id = ?').get(id);
  if (!camera) {
    return res.status(404).json({ error: 'Camera not found.' });
  }
  if (!camera.source_uri || !/^rtsps?:\/\//i.test(camera.source_uri)) {
    return res.status(422).json({ error: 'No valid RTSP source is configured.' });
  }

  res.setHeader('Content-Type', 'multipart/x-mixed-replace; boundary=laneLensFrame');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const ffmpeg = spawn(ffmpegPath || 'ffmpeg', [
    '-rtsp_transport', 'tcp',
    '-i', camera.source_uri,
    '-an',
    '-vf', 'scale=1280:-2',
    '-q:v', '3',
    '-f', 'mpjpeg',
    '-',
  ], { windowsHide: true });

  ffmpeg.stderr.on('data', () => {});
  ffmpeg.stdout.pipe(res);
  ffmpeg.on('error', () => {
    db.prepare("UPDATE cameras SET status = 'Offline', updated_at = ? WHERE id = ?")
      .run(isoNow(), id);
    if (!res.headersSent) res.status(503).end();
  });
  ffmpeg.on('close', (code) => {
    db.prepare("UPDATE cameras SET status = ?, updated_at = ? WHERE id = ?")
      .run(code === 0 ? 'Offline' : 'Offline', isoNow(), id);
    if (!res.writableEnded) res.end();
  });
  req.on('close', () => {
    if (!ffmpeg.killed) ffmpeg.kill();
  });
});

router.post('/live/detect', async (req, res) => {
  const image = typeof req.body?.image === 'string' ? req.body.image : '';
  if (!image) {
    return res.status(400).json({ error: 'An image frame is required.' });
  }
  const cameraId = req.body?.cameraId == null ? null : Number(req.body.cameraId);
  const cameraLabel = typeof req.body?.cameraLabel === 'string'
    ? req.body.cameraLabel.trim().slice(0, 200)
    : 'Browser webcam';
  const confidence = Number(req.body?.confidence ?? 0.25);
  const sessionId = typeof req.body?.sessionId === 'string'
    ? req.body.sessionId.trim().slice(0, 100)
    : null;
  const cameraStable = req.body?.cameraStable === true;
  const cameraSignature = req.body?.cameraSignature || null;
  const camera = cameraId == null
    ? null
    : db.prepare('SELECT * FROM cameras WHERE id = ?').get(cameraId);
  if (cameraId != null && !camera) {
    return res.status(404).json({ error: 'Camera not found.' });
  }
  const activeCalibration = cameraId == null
    ? null
    : await loadActiveCalibration(cameraId);
  const parsedSignature = activeCalibration?.camera_signature
    ? (typeof activeCalibration.camera_signature === 'string'
        ? JSON.parse(activeCalibration.camera_signature)
        : activeCalibration.camera_signature)
    : null;
  const parsedTestResult = activeCalibration?.test_result
    ? (typeof activeCalibration.test_result === 'string'
        ? JSON.parse(activeCalibration.test_result)
        : activeCalibration.test_result)
    : null;
  const calibrationAgeDays = activeCalibration?.calibrated_at
    ? (Date.now() - Date.parse(activeCalibration.calibrated_at)) / 86400000
    : 0;
  const maxAgeDays = Number(process.env.CALIBRATION_MAX_AGE_DAYS || 30);
  const signatureMatches = cameraSignatureMatches(parsedSignature, cameraSignature);
  const calibrationStatus = !activeCalibration
    ? 'NOT CALIBRATED'
    : !cameraStable
      ? 'CALIBRATION REQUIRED'
      : !signatureMatches
        ? 'CALIBRATION INVALID'
        : calibrationAgeDays > maxAgeDays
          ? 'CALIBRATION OUTDATED'
          : parsedTestResult?.passed !== true
            ? 'CALIBRATION TEST REQUIRED'
            : 'CALIBRATED';
  const speedChallanEnabled = calibrationStatus === 'CALIBRATED';
  const settings = getSystemSettings();
  try {
    const response = await fetch(`${cvServiceUrl}/detect-frame`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        image,
        cameraId,
        cameraLabel,
        confidence: Number.isFinite(confidence) ? confidence : 0.25,
        timestamp: req.body?.timestamp || isoNow(),
        sessionId,
        cameraStable: speedChallanEnabled,
        calibrationVersion: activeCalibration?.version || null,
        calibration: speedChallanEnabled && activeCalibration?.homography_json
          ? JSON.parse(activeCalibration.homography_json)
          : null,
      }),
      signal: AbortSignal.timeout(60000),
    });
    const payload = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({
        error: payload.detail || 'Frame processing failed.',
      });
    }

    const now = isoNow();
    const speedByTrackingId = new Map(
      (payload.speedMeasurements || [])
        .filter((measurement) => measurement.reliable)
        .map((measurement) => [Number(measurement.trackingId), measurement])
    );
    let violationCreated = false;
    db.exec('BEGIN');
    try {
      for (const detection of payload.detections || []) {
        const measurement = speedByTrackingId.get(Number(detection.trackingId));
        db.prepare(`
          INSERT INTO live_detections (
            camera_id, camera_label, tracking_id, vehicle_category, confidence,
            frame_width, frame_height, bbox_json, measured_speed_kmh,
            speed_confidence, calibration_reliable, camera_session_id,
            calibration_version, timestamp
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          cameraId,
          cameraLabel,
          detection.trackingId,
          detection.vehicleCategory,
          detection.confidence,
          payload.frameWidth,
          payload.frameHeight,
          JSON.stringify(detection.bbox),
          measurement?.speedKmh ?? null,
          measurement?.confidence ?? null,
          measurement ? 1 : 0,
          sessionId,
          speedChallanEnabled ? activeCalibration?.version || null : null,
          now
        );

        if (!camera || !measurement || !sessionId || !speedChallanEnabled) continue;
        const applicableLimit = getApplicableLimit(camera, detection.vehicleCategory, now);
        if (!applicableLimit || measurement.speedKmh <= applicableLimit.limitKmh) continue;
        const trackingEventKey = `${camera.id}:${sessionId}:${detection.trackingId}`;
        const existingViolation = db.prepare(`
          SELECT id FROM violations WHERE tracking_event_key = ?
        `).get(trackingEventKey);
        if (existingViolation) continue;

        const ocr = detection.ocr || {};
        const plateCandidate = normalizeRegistration(ocr.registrationNumber);
        const plateConfidence = Number(ocr.confidence ?? 0);
        const ocrThreshold = Number(settings?.ocr_confidence ?? 0.75);
        const verifiedPlate = isIndianPlate(plateCandidate) &&
          plateConfidence >= ocrThreshold
          ? plateCandidate
          : null;
        const framePath = saveEvidenceImage(image, 'frame');
        const vehiclePath = saveEvidenceImage(detection.vehicleCrop, 'vehicle');
        const platePath = saveEvidenceImage(ocr.plateCrop, 'plate');
        const violationCode = `VIOL-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        db.prepare(`
          INSERT INTO violations (
            violation_code, camera_id, road_segment_id, tracking_id,
            vehicle_category, registration_number, plate_confidence,
            measured_speed_kmh, speed_confidence, applicable_limit_kmh,
            applicable_limit_effective_from, excess_speed_kmh, status,
            evidence_frame_path, vehicle_image_path,
            plate_crop_path, applicable_limit_source, captured_at, created_at,
            tracking_event_key, calibration_id, calibration_version
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          violationCode,
          camera.id,
          camera.road_segment_id,
          Number(detection.trackingId),
          normalizeVehicleCategory(detection.vehicleCategory),
          verifiedPlate,
          Number.isFinite(plateConfidence) ? plateConfidence : null,
          measurement.speedKmh,
          measurement.confidence,
          applicableLimit.limitKmh,
          applicableLimit.effectiveFrom,
          measurement.speedKmh - applicableLimit.limitKmh,
          verifiedPlate ? 'Pending Review' : 'Plate Verification Required',
          framePath,
          vehiclePath,
          platePath,
          applicableLimit.source,
          now,
          now,
          trackingEventKey,
          activeCalibration?.id || null,
          activeCalibration?.version || null
        );
        violationCreated = true;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    res.json({
      ...payload,
      calibrationStatus,
      calibrationVersion: activeCalibration?.version || null,
      speedChallanEnabled,
      testResult: parsedTestResult,
      applicableLimit: camera
        ? getApplicableLimit(camera, payload.detections?.[0]?.vehicleCategory, now)
        : null,
      violationCreated,
    });
  } catch (error) {
    if (error.name === 'TimeoutError') {
      return res.status(504).json({ error: 'Frame processing timed out.' });
    }
    res.status(503).json({ error: 'Computer vision service is unavailable.' });
  }
});

router.get('/live/detections', (req, res) => {
  const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
  const rows = db.prepare(`
    SELECT * FROM live_detections
    ORDER BY id DESC
    LIMIT ?
  `).all(limit);
  res.json({ detections: rows });
});

router.put('/cameras/:id/calibration', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid camera ID.' });
  }
  const camera = db.prepare('SELECT * FROM cameras WHERE id = ?').get(id);
  if (!camera) {
    return res.status(404).json({ error: 'Camera not found.' });
  }
  try {
    const homographyJson = typeof req.body?.homography === 'object'
      ? JSON.stringify(req.body.homography)
      : null;
    const pointsJson = typeof req.body?.calibrationPoints === 'object'
      ? JSON.stringify(req.body.calibrationPoints)
      : null;
    const metersPerPixel = req.body?.metersPerPixel == null
      ? null
      : requirePositiveNumber(req.body.metersPerPixel, 'Meters per pixel');
    const quality = requireText(req.body?.quality, 'Calibration quality');
    if (!homographyJson && metersPerPixel === null) {
      return res.status(400).json({
        error: 'Provide homography calibration or meters-per-pixel calibration.',
      });
    }
    const now = isoNow();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE camera_calibrations SET active = 0 WHERE camera_id = ?').run(id);
      const result = db.prepare(`
        INSERT INTO camera_calibrations (
          camera_id, image_width, image_height, homography_json, meters_per_pixel,
          calibration_points_json, quality, calibrated_by, calibrated_at, active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      `).run(
        id,
        Number.isInteger(Number(req.body?.imageWidth)) ? Number(req.body.imageWidth) : null,
        Number.isInteger(Number(req.body?.imageHeight)) ? Number(req.body.imageHeight) : null,
        homographyJson,
        metersPerPixel,
        pointsJson,
        quality,
        typeof req.body?.calibratedBy === 'string' ? req.body.calibratedBy.trim() : null,
        now
      );
      db.prepare(`
        UPDATE cameras
        SET calibrated = 1, calibration_quality = ?, status = 'Configured', updated_at = ?
        WHERE id = ?
      `).run(quality, now, id);
      db.exec('COMMIT');
      const calibration = db.prepare(
        'SELECT * FROM camera_calibrations WHERE id = ?'
      ).get(result.lastInsertRowid);
      res.json({ calibration });
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

router.get('/cameras/:id/calibration', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid camera ID.' });
  }
  const camera = db.prepare('SELECT * FROM cameras WHERE id = ?').get(id);
  if (!camera) {
    return res.status(404).json({ error: 'Camera not found.' });
  }
  const calibration = await loadActiveCalibration(id);
  res.json({
    camera: {
      id: camera.id,
      name: camera.name,
      calibrated: Boolean(camera.calibrated),
      calibrationQuality: camera.calibration_quality,
    },
    calibration,
  });
});

router.post('/cameras/:id/calibrate', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid camera ID.' });
  }
  const camera = db.prepare('SELECT * FROM cameras WHERE id = ?').get(id);
  if (!camera) {
    return res.status(404).json({ error: 'Camera not found.' });
  }
  const imagePoints = req.body?.imagePoints;
  const worldPoints = req.body?.worldPoints;
  const cameraSignature = req.body?.cameraSignature;
  if (!Array.isArray(imagePoints) || imagePoints.length !== 4 ||
      !Array.isArray(worldPoints) || worldPoints.length !== 4) {
    return res.status(400).json({ error: 'Four image points and four world points are required.' });
  }
  try {
    const response = await fetch(`${cvServiceUrl}/calibrate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imagePoints,
        worldPoints,
        imageWidth: req.body?.imageWidth,
        imageHeight: req.body?.imageHeight,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const payload = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({ error: payload.detail || 'Calibration failed.' });
    }
    const now = isoNow();
    let calibration;
    if (usesPostgresCalibration()) {
      calibration = normalizeCalibrationRow(await saveCalibration({
        cameraId: id,
        homography: payload.homography,
        imagePoints,
        worldPoints,
        imageWidth: Number(req.body?.imageWidth) || null,
        imageHeight: Number(req.body?.imageHeight) || null,
        calibratedBy: req.body?.calibratedBy,
        cameraSignature,
      }));
    } else {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE camera_calibrations SET active = 0 WHERE camera_id = ?').run(id);
        const result = db.prepare(`
          INSERT INTO camera_calibrations (
            camera_id, image_width, image_height, homography_json,
            calibration_points_json, quality, calibrated_by, calibrated_at,
            version, camera_signature_json, active
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        `).run(
          id,
          Number(req.body?.imageWidth) || null,
          Number(req.body?.imageHeight) || null,
          JSON.stringify(payload.homography),
          JSON.stringify({ imagePoints, worldPoints }),
          'Valid',
          typeof req.body?.calibratedBy === 'string' ? req.body.calibratedBy.trim() : null,
          now,
          `CAL-${crypto.randomUUID().slice(0, 12).toUpperCase()}`,
          JSON.stringify(cameraSignature || {})
        );
        db.exec('COMMIT');
        calibration = db.prepare(
          'SELECT * FROM camera_calibrations WHERE id = ?'
        ).get(result.lastInsertRowid);
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    if (calibration) {
      db.prepare(`
        UPDATE cameras
        SET calibrated = 1, calibration_quality = 'Valid', status = 'Configured', updated_at = ?
        WHERE id = ?
      `).run(now, id);
    }
    res.json({ calibration, status: 'CALIBRATED' });
  } catch (error) {
    res.status(503).json({ error: error.message || 'Computer vision calibration service is unavailable.' });
  }
});

router.post('/cameras/:id/calibration/invalidate', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid camera ID.' });
  }
  if (usesPostgresCalibration()) {
    await invalidateCalibration(id);
  } else {
    db.prepare('UPDATE camera_calibrations SET active = 0 WHERE camera_id = ?').run(id);
  }
  db.prepare(`
    UPDATE cameras
    SET calibrated = 0, calibration_quality = 'Invalidated', status = 'Not Configured', updated_at = ?
    WHERE id = ?
  `).run(isoNow(), id);
  res.json({ status: 'CALIBRATION INVALID' });
});

router.post('/cameras/:id/calibration/test', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid camera ID.' });
  }
  const active = await loadActiveCalibration(id);
  if (!active) {
    return res.status(409).json({ error: 'Calibrate the camera before testing.' });
  }
  const testPoints = req.body?.testPoints;
  if (!Array.isArray(testPoints) || testPoints.length !== 2) {
    return res.status(400).json({ error: 'Select two test points.' });
  }
  const referenceDistance = Number(req.body?.referenceDistanceMetres);
  const referenceTime = Number(req.body?.referenceElapsedSeconds);
  if (!Number.isFinite(referenceDistance) || referenceDistance <= 0 ||
      !Number.isFinite(referenceTime) || referenceTime <= 0) {
    return res.status(400).json({
      error: 'Enter a positive known distance and elapsed time.',
    });
  }
  try {
    const response = await fetch(`${cvServiceUrl}/test-calibration`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        homography: JSON.parse(active.homography_json),
        testPoints,
        referenceDistanceMetres: referenceDistance,
        referenceElapsedSeconds: referenceTime,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const payload = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({ error: payload.detail || 'Calibration test failed.' });
    }
    if (usesPostgresCalibration()) {
      await saveCalibrationTest(id, active.version, payload);
    } else {
      db.prepare(`
        UPDATE camera_calibrations
        SET test_result_json = ?
        WHERE camera_id = ? AND version = ? AND active = 1
      `).run(JSON.stringify(payload), id, active.version);
    }
    res.json({ testResult: payload, calibrationVersion: active.version });
  } catch (error) {
    res.status(503).json({ error: error.message || 'Calibration test service is unavailable.' });
  }
});

router.get('/violations', (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
  const offset = (page - 1) * limit;
  const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const params = [];
  let where = ' WHERE 1 = 1';
  if (status) {
    where += ' AND v.status = ?';
    params.push(status);
  }
  if (search) {
    where += ' AND (v.registration_number LIKE ? OR v.violation_code LIKE ?)';
    params.push(`%${search}%`, `%${search}%`);
  }
  const total = db.prepare(
    `SELECT COUNT(*) AS count FROM violations v${where}`
  ).get(...params).count;
  const violations = db.prepare(`
    SELECT v.*, c.name AS camera_name, c.camera_code, c.location,
           r.name AS road_segment_name
    FROM violations v
    LEFT JOIN cameras c ON c.id = v.camera_id
    LEFT JOIN road_segments r ON r.id = v.road_segment_id
    ${where}
    ORDER BY v.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset);
  res.json({
    violations,
    pagination: {
      page,
      limit,
      total: Number(total),
      pages: Math.max(1, Math.ceil(total / limit)),
    },
  });

});

router.patch('/violations/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid violation ID.' });
  }
  const decision = typeof req.body?.decision === 'string' ? req.body.decision.trim() : '';
  const registrationNumber = typeof req.body?.registrationNumber === 'string'
    ? normalizeRegistration(req.body.registrationNumber)
    : null;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : null;
  if (!['Approved', 'Rejected', 'Plate Verification Required'].includes(decision)) {
    return res.status(400).json({ error: 'Invalid review decision.' });
  }

  try {
    db.exec('BEGIN IMMEDIATE');
    const existing = db.prepare('SELECT * FROM violations WHERE id = ?').get(id);
    if (!existing) {
      db.exec('ROLLBACK');
      return res.status(404).json({ error: 'Violation not found.' });
    }
    if (existing.status === 'Approved' || existing.status === 'Rejected') {
      if (existing.status !== decision) {
        db.exec('ROLLBACK');
        return res.status(409).json({ error: 'A finalized violation cannot be changed.' });
      }
      db.exec('COMMIT');
      return res.json({
        violation: existing,
        challanId: existing.challan_code || null,
        message: `Violation is already ${existing.status}.`,
      });
    }

    if (decision === 'Plate Verification Required') {
      db.prepare(`
        UPDATE violations
        SET status = 'Plate Verification Required',
            registration_number = ?,
            review_notes = ?
        WHERE id = ?
      `).run(registrationNumber || null, reason, id);
    } else if (decision === 'Rejected') {
      if (!reason) {
        db.exec('ROLLBACK');
        return res.status(400).json({ error: 'A rejection reason is required.' });
      }
      db.prepare(`
        UPDATE violations
        SET status = 'Rejected',
            registration_number = ?,
            review_notes = ?,
            reviewed_at = ?,
            challan_code = NULL
        WHERE id = ?
      `).run(registrationNumber, reason, isoNow(), id);
    } else {
      if (!registrationNumber || !isIndianPlate(registrationNumber)) {
        db.exec('ROLLBACK');
        return res.status(400).json({
          error: 'Enter a valid Indian registration number before approval.',
        });
      }
      if (existing.measured_speed_kmh == null ||
          existing.applicable_limit_kmh == null ||
          existing.excess_speed_kmh == null) {
        db.exec('ROLLBACK');
        return res.status(400).json({
          error: 'The violation lacks a calibrated speed measurement or configured speed limit.',
        });
      }
      const challanCode = existing.challan_code ||
        `DEMO-CH-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      db.prepare(`
        UPDATE violations
        SET status = 'Approved',
            registration_number = ?,
            review_notes = ?,
            reviewed_at = ?,
            challan_code = ?
        WHERE id = ?
      `).run(registrationNumber, reason, isoNow(), challanCode, id);
    }

    db.exec('COMMIT');
    const updated = db.prepare('SELECT * FROM violations WHERE id = ?').get(id);
    res.json({
      violation: updated,
      challanId: updated.challan_code || null,
      message: decision === 'Approved'
        ? `Violation approved. Demo challan ${updated.challan_code} generated.`
        : `Violation marked ${decision}.`,
    });
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Transaction is already closed.
    }
    res.status(500).json({ error: 'Failed to update violation.', details: error.message });
  }
});

router.get('/evidence/:id/:kind', (req, res) => {
  const id = Number(req.params.id);
  const kind = req.params.kind;
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid violation ID.' });
  }
  const violation = db.prepare('SELECT * FROM violations WHERE id = ?').get(id);
  if (!violation) {
    return res.status(404).json({ error: 'Violation not found.' });
  }
  const field = {
    vehicle: 'vehicle_image_path',
    frame: 'evidence_frame_path',
    plate: 'plate_crop_path',
  }[kind];
  if (!field) {
    return res.status(400).json({ error: 'Invalid evidence type.' });
  }
  const filePath = violation[field];
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Evidence file is unavailable.' });
  }
  const resolved = path.resolve(filePath);
  const storageRoot = path.resolve(storageDir);
  if (resolved !== storageRoot && !resolved.startsWith(`${storageRoot}${path.sep}`)) {
    return res.status(403).json({ error: 'Evidence file is outside configured storage.' });
  }
  res.sendFile(resolved);
});

router.get('/processing/jobs/:id/detections', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid processing job ID.' });
  }
  const job = db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(id);
  if (!job) {
    return res.status(404).json({ error: 'Processing job not found.' });
  }
  const detections = db.prepare(`
    SELECT * FROM vehicle_detections
    WHERE job_id = ?
    ORDER BY frame_number, tracking_id
  `).all(id);
  res.json({ job, detections });
});

router.get('/processing/jobs/:id/video', (req, res) => {
  const id = Number(req.params.id);
  const job = db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(id);
  if (!job) return res.status(404).json({ error: 'Processing job not found.' });
  const kind = req.query.kind === 'processed' ? 'processed' : 'original';
  const filePath = kind === 'processed' ? job.output_path : job.source_path;
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: `${kind === 'processed' ? 'Processed' : 'Original'} video is unavailable.` });
  }
  res.sendFile(path.resolve(filePath));
});

router.get('/processing/jobs', (_req, res) => {
  const jobs = db.prepare(`
    SELECT * FROM processing_jobs
    ORDER BY id DESC
    LIMIT 50
  `).all();
  res.json({ jobs });
});

router.get('/processing/health', async (_req, res) => {
  try {
    const response = await fetch(`${cvServiceUrl}/health`, { signal: AbortSignal.timeout(5000) });
    const payload = await response.json();
    res.status(response.ok ? 200 : 503).json(payload);
  } catch (error) {
    res.status(503).json({
      status: 'unavailable',
      modelLoaded: false,
      detail: 'Computer vision service is not reachable.',
    });
  }
});

router.post('/processing/jobs/upload', videoUpload.single('video'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'A video file is required.' });
  }
  const cameraId = req.body?.cameraId == null ? null : Number(req.body.cameraId);
  if (cameraId !== null && (!Number.isInteger(cameraId) || cameraId <= 0)) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: 'Invalid camera ID.' });
  }
  if (cameraId !== null && !db.prepare('SELECT id FROM cameras WHERE id = ?').get(cameraId)) {
    fs.unlinkSync(req.file.path);
    return res.status(404).json({ error: 'Camera not found.' });
  }
  const now = isoNow();
  const jobCode = `JOB-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const result = db.prepare(`
    INSERT INTO processing_jobs (
      job_code, camera_id, source_type, source_name, source_path,
      status, progress, cv_service_url, created_at
    ) VALUES (?, ?, 'Upload', ?, ?, 'Queued', 0, ?, ?)
  `).run(
    jobCode,
    cameraId,
    req.file.originalname,
    req.file.path,
    cvServiceUrl,
    now
  );
  const job = db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json({ job });
});

router.post('/processing/jobs/:id/process', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid processing job ID.' });
  }
  const job = db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(id);
  if (!job) {
    return res.status(404).json({ error: 'Processing job not found.' });
  }
  if (job.status === 'Processing') {
    return res.status(409).json({ error: 'This job is already processing.' });
  }
  if (!job.source_path || !fs.existsSync(job.source_path)) {
    return res.status(422).json({ error: 'The uploaded video file is unavailable.' });
  }

  const startedAt = isoNow();
  db.prepare(`
    UPDATE processing_jobs
    SET status = 'Processing', progress = 0, error_message = NULL, started_at = ?
    WHERE id = ?
  `).run(startedAt, id);

  res.status(202).json({
    job: db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(id),
    message: 'Video processing started.',
  });

  setImmediate(async () => {
    try {
      const response = await fetch(`${cvServiceUrl}/process-file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoPath: job.source_path,
          cameraId: job.camera_id,
          confidence: Number(req.body?.confidence ?? 0.25),
          outputPath: path.join(processedDir, `${job.job_code}.mp4`),
        }),
        signal: AbortSignal.timeout(30 * 60 * 1000),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.detail || payload.error || 'Computer vision processing failed.');
      }

      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM vehicle_detections WHERE job_id = ?').run(id);
        for (const detection of payload.detections || []) {
          db.prepare(`
            INSERT INTO vehicle_detections (
              job_id, tracking_id, vehicle_category, confidence,
              measured_speed_kmh, speed_confidence, calibration_reliable,
              frame_number, timestamp, bbox_json
            ) VALUES (?, ?, ?, ?, NULL, NULL, 0, ?, ?, ?)
          `).run(
            id,
            detection.trackingId,
            detection.vehicleCategory,
            detection.confidence,
            detection.frameNumber,
            isoNow(),
            JSON.stringify(detection.bbox)
          );
        }
        db.prepare(`
          UPDATE processing_jobs
          SET status = 'Completed', progress = 100, error_message = NULL,
              output_path = ?, completed_at = ?
          WHERE id = ?
        `).run(payload.outputPath || null, isoNow(), id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } catch (error) {
      db.prepare(`
        UPDATE processing_jobs
        SET status = 'Failed', progress = 0, error_message = ?, completed_at = ?
        WHERE id = ?
      `).run(error.message, isoNow(), id);
    }
  });
});

export default router;
