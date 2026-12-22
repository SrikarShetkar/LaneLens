import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import { spawn } from 'node:child_process';
import installedFfmpegPath from 'ffmpeg-static';
const ffmpegPath = process.env.FFMPEG_PATH || (installedFfmpegPath && fs.existsSync(installedFfmpegPath) ? installedFfmpegPath : 'ffmpeg');
import db from '../db.js';
import { VALIDATION_FEATURES } from '../validation.js';
import { audit, createSignedAssetUrl, requireRole } from '../auth.js';
import { matchOwnerByRegistration, resolveFineRule } from './compliance.js';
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
const previewDir = path.join(storageDir, 'previews');
fs.mkdirSync(videoDir, { recursive: true });
fs.mkdirSync(processedDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });
fs.mkdirSync(previewDir, { recursive: true });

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
      return callback(Object.assign(new Error('Only MP4, WebM, MOV, or M4V video files are accepted.'), { status: 400 }));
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
        AND julianday(effective_from) <= julianday(?)
        AND (effective_to IS NULL OR julianday(effective_to) >= julianday(?))
      ORDER BY julianday(effective_from) DESC, id DESC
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
  if (settings?.default_speed_limit_kmh != null && settings.default_limit_source &&
      settings.default_limit_effective_from && Date.parse(settings.default_limit_effective_from) <= Date.parse(capturedAt)) {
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

function resolveStoredPath(filePath) {
  const resolved = path.resolve(filePath);
  const storageRoot = path.resolve(storageDir);
  if (resolved !== storageRoot && !resolved.startsWith(`${storageRoot}${path.sep}`)) {
    const error = new Error('Stored file path is outside configured storage.');
    error.status = 403;
    throw error;
  }
  return resolved;
}

async function hashStoredFile(filename) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(resolveStoredPath(filename))) hash.update(chunk);
  return hash.digest('hex');
}

function normalizeRegistration(value) {
  return typeof value === 'string'
    ? value.toUpperCase().replace(/[^A-Z0-9]/g, '')
    : '';
}

function parseJsonArray(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function buildRecordedVideoReport(row) {
  const summary = row.report_json
    ? (() => {
        try {
          return JSON.parse(row.report_json);
        } catch {
          return {};
        }
      })()
    : {};
  return {
    reportType: 'RECORDED CAMERA VIDEO VALIDATION',
    testDate: row.completed_at || row.created_at,
    videoIdentifier: row.video_identifier,
    sourceName: row.source_name,
    testerName: row.tester_name,
    testScenario: row.test_scenario || null,
    status: row.status,
    cameraMovementStatus: row.camera_movement_status,
    movementDetected: Boolean(row.movement_detected),
    movementDetectionTimestampsSeconds: parseJsonArray(
      row.movement_timestamps_json
    ),
    movementDetectionFrames: parseJsonArray(row.movement_frames_json),
    falsePositiveObservations: row.false_positive_observations || null,
    sourceClassification: row.source_classification || 'UNCLASSIFIED',
    calibrationValidity:
      row.calibration_valid == null
        ? 'NOT CONFIGURED'
        : row.calibration_valid
          ? 'VALID'
          : 'INVALID',
    calibrationVersion: row.calibration_version || null,
    calibrationInvalidated: Boolean(row.calibration_invalidated),
    speedGenerationDisabled: Boolean(row.speed_generation_disabled),
    challanGenerationDisabled: Boolean(row.challan_generation_disabled),
    processedFrames: Number(row.processed_frames || 0),
    frameCount: row.frame_count == null ? null : Number(row.frame_count),
    fps: row.fps == null ? null : Number(row.fps),
    frameWidth: row.frame_width == null ? null : Number(row.frame_width),
    frameHeight: row.frame_height == null ? null : Number(row.frame_height),
    observedResults: summary.observedResults || [],
    limitations: [
      'This report records uploaded recorded-camera footage only.',
      'A recorded-video pass does not prove real-world enforcement accuracy.',
      'The report does not establish legal traffic-enforcement capability.',
      'The video validation mode does not generate speed or challan records.',
      'Real-world camera placement, road geometry, and independent speed accuracy require separate physical validation.',
    ],
  };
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
    road_dimensions:
      typeof (row.road_dimensions ?? row.road_dimensions_json) === 'string'
        ? (row.road_dimensions ?? row.road_dimensions_json)
        : JSON.stringify(row.road_dimensions || {}),
    validity_status: row.validity_status || 'TEST REQUIRED',
  };
}

function cameraSignatureMatches(saved, current) {
  if (!saved || !current) return false;
  if (Object.keys(saved).length === 0) return false;
  const savedSignature = typeof saved === 'string' ? JSON.parse(saved) : saved;
  const requiredKeys = ['deviceId', 'facingMode', 'width', 'height'];
  for (const key of requiredKeys) {
    if (savedSignature[key] == null || current[key] == null) return false;
    if (String(savedSignature[key]) !== String(current[key])) return false;
  }
  for (const key of ['zoom', 'orientation']) {
    const savedValue = savedSignature[key];
    const currentValue = current[key];
    if (savedValue == null && currentValue == null) continue;
    if (savedValue == null || currentValue == null) return false;
    if (String(savedValue) !== String(currentValue)) return false;
  }
  return true;
}

async function loadActiveCalibration(cameraId) {
  if (usesPostgresCalibration()) {
    return normalizeCalibrationRow(await getActiveCalibration(cameraId));
  }
  const calibration = db.prepare(`
    SELECT * FROM camera_calibrations
    WHERE camera_id = ? AND active = 1
    ORDER BY id DESC
    LIMIT 1
  `).get(cameraId);
  return normalizeCalibrationRow(calibration);
}

async function invalidateActiveCalibration(cameraId) {
  if (usesPostgresCalibration()) {
    await invalidateCalibration(cameraId);
  } else {
    db.prepare('UPDATE camera_calibrations SET active = 0 WHERE camera_id = ?')
      .run(cameraId);
  }
  db.prepare(`
    UPDATE cameras
    SET calibrated = 0, calibration_quality = 'Invalidated',
        status = 'Not Configured', updated_at = ?
    WHERE id = ?
  `).run(isoNow(), cameraId);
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
    "SELECT COUNT(*) AS count FROM violations WHERE status = 'Pending Review' OR status = 'Plate Verification Required' OR processing_status = 'NEEDS REVIEW'"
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
    approvedViolationRecords: Number(approvedChallans),
    recentActivity,
  });
});

router.get('/validation', (_req, res) => {
  const rows = db.prepare(`
    SELECT * FROM validation_records
  `).all();
  const rowsByKey = new Map(rows.map((row) => [row.feature_key, row]));
  const records = VALIDATION_FEATURES.map((feature) => {
    const record = rowsByKey.get(feature.key);
    return {
      key: feature.key,
      title: feature.title,
      implementationStatus: feature.implementationStatus,
      testStatus: record?.test_status || 'NOT TESTED',
      testType: record?.test_type || 'NOT RECORDED',
      externalStatus: record?.external_status || feature.externalStatus,
      testedAt: record?.tested_at || null,
      testedBy: record?.tested_by || null,
      evidence: record?.evidence || null,
      notes: record?.notes || null,
      procedure: feature.procedure,
      expectedResult: feature.expectedResult,
    };
  });
  res.json({ records });
});

router.patch('/validation/:key', requireRole('admin'), (req, res) => {
  const feature = VALIDATION_FEATURES.find((item) => item.key === req.params.key);
  if (!feature) {
    return res.status(404).json({ error: 'Validation feature not found.' });
  }
  const testStatus = req.body?.testStatus;
  const testType = req.body?.testType;
  const externalStatus = req.body?.externalStatus;
  const testedBy = typeof req.body?.testedBy === 'string'
    ? req.body.testedBy.trim()
    : '';
  const evidence = typeof req.body?.evidence === 'string'
    ? req.body.evidence.trim()
    : '';
  const notes = typeof req.body?.notes === 'string'
    ? req.body.notes.trim()
    : null;

  if (!['NOT TESTED', 'PASSED', 'FAILED'].includes(testStatus)) {
    return res.status(400).json({ error: 'Invalid test status.' });
  }
  if (![
    'NOT RECORDED',
    'AUTOMATED',
    'SYNTHETIC',
    'REAL CAMERA',
  ].includes(testType)) {
    return res.status(400).json({ error: 'Invalid test type.' });
  }
  if (![
    'NOT APPLICABLE',
    'NOT CONFIGURED',
    'CONFIGURED',
    'EXTERNALLY UNVERIFIED',
    'VERIFIED',
  ].includes(externalStatus)) {
    return res.status(400).json({ error: 'Invalid external status.' });
  }
  if (testStatus !== 'NOT TESTED' && (!testedBy || !evidence)) {
    return res.status(400).json({
      error: 'A tester name and evidence reference are required for a test result.',
    });
  }

  const testedAt = testStatus === 'NOT TESTED' ? null : isoNow();
  db.prepare(`
    UPDATE validation_records
    SET test_status = ?, test_type = ?, external_status = ?, tested_at = ?, tested_by = ?,
        evidence = ?, notes = ?, updated_at = ?
    WHERE feature_key = ?
  `).run(
    testStatus,
    testType,
    externalStatus,
    testedAt,
    testStatus === 'NOT TESTED' ? null : testedBy,
    testStatus === 'NOT TESTED' ? null : evidence,
    notes,
    isoNow(),
    feature.key
  );

  const record = db.prepare(
    'SELECT * FROM validation_records WHERE feature_key = ?'
  ).get(feature.key);
  res.json({
    record: {
      key: feature.key,
      title: feature.title,
      implementationStatus: feature.implementationStatus,
      testStatus: record.test_status,
      testType: record.test_type,
      externalStatus: record.external_status,
      testedAt: record.tested_at,
      testedBy: record.tested_by,
      evidence: record.evidence,
      notes: record.notes,
      procedure: feature.procedure,
      expectedResult: feature.expectedResult,
    },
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

router.put('/settings', requireRole('admin'), (req, res) => {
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

router.post('/road-segments', requireRole('admin'), (req, res) => {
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

router.post('/road-segments/:id/speed-limits', requireRole('admin'), (req, res) => {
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
    if (effectiveTo && (!Number.isFinite(Date.parse(effectiveTo)) || Date.parse(effectiveTo) < Date.parse(effectiveFrom))) {
      return res.status(400).json({ error: 'End date must be valid and not precede the start date.' });
    }
    const result = db.prepare(`
      INSERT INTO speed_limits (
        road_segment_id, vehicle_category, limit_kmh, source, effective_from, effective_to, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, normalizeVehicleCategory(vehicleCategory), limitKmh, source, new Date(effectiveFrom).toISOString(), effectiveTo ? new Date(effectiveTo).toISOString() : null, isoNow());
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

router.post('/cameras', requireRole('admin'), (req, res) => {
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
    if (!/^[A-Za-z0-9_-]+$/.test(cameraCode)) {
      return res.status(400).json({
        error: 'Camera code may contain only letters, numbers, hyphens, and underscores.',
      });
    }
    if (['RTSP', 'IP'].includes(sourceType) && !sourceUri) {
      return res.status(400).json({
        error: `An authorized ${sourceType} source URI is required.`,
      });
    }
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

router.post('/cameras/:id/connect', requireRole('admin'), (req, res) => {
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
  if (process.env.LANELENS_ENABLE_NETWORK_CAMERAS !== 'true') return res.status(503).json({ error: 'Network cameras are disabled; enable only on an isolated trusted camera network.' });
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
    '-timeout', '5000000',
    '-i', sourceUri,
    '-t', '5',
    '-f', 'null',
    '-',
  ], { windowsHide: true });

  const probeTimeout = setTimeout(() => probe.kill('SIGKILL'), 15000);
  probe.stdout.resume();
  probe.stderr.resume();
  probe.once('close', () => clearTimeout(probeTimeout));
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
  if (process.env.LANELENS_ENABLE_NETWORK_CAMERAS !== 'true') return res.status(503).json({ error: 'Network cameras are disabled.' });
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
  res.on('close', () => {
    if (!ffmpeg.killed) ffmpeg.kill();
  });
});

router.post('/live/detect', requireRole('operator'), async (req, res) => {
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
  const baseCalibrationStatus = !activeCalibration
    ? 'NOT CALIBRATED'
    : !cameraStable
      ? 'CALIBRATION REQUIRED'
      : !signatureMatches
        ? 'CALIBRATION INVALID'
        : calibrationAgeDays > maxAgeDays
          ? 'CALIBRATION OUTDATED'
          : parsedTestResult?.passed !== true || activeCalibration.validity_status !== 'VALID'
            ? 'CALIBRATION TEST REQUIRED'
            : 'CALIBRATED';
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
        cameraStable: baseCalibrationStatus === 'CALIBRATED',
        calibrationVersion: activeCalibration?.version || null,
        calibration: baseCalibrationStatus === 'CALIBRATED' && activeCalibration?.homography_json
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

    const calibrationDimensionMatches = activeCalibration
      ? Number(activeCalibration.image_width) === Number(payload.frameWidth) &&
        Number(activeCalibration.image_height) === Number(payload.frameHeight)
      : true;
    const calibrationConfigurationInvalid = activeCalibration &&
      (!signatureMatches || !calibrationDimensionMatches);
    const effectiveBaseCalibrationStatus = calibrationConfigurationInvalid
      ? 'CALIBRATION INVALID'
      : baseCalibrationStatus;
    const cameraMotionStatus = payload.cameraMotionStatus || 'INSUFFICIENT DATA';
    const cameraMotionStable = cameraMotionStatus === 'STABLE';
    const cameraMovementDetected = cameraMotionStatus === 'MOVEMENT DETECTED';
    if (
      (cameraMovementDetected || calibrationConfigurationInvalid) &&
      activeCalibration &&
      cameraId != null
    ) {
      await invalidateActiveCalibration(cameraId);
    }
    const speedChallanEnabled = effectiveBaseCalibrationStatus === 'CALIBRATED' &&
      cameraMotionStable;
    const calibrationStatus = cameraMovementDetected
      ? 'CAMERA MOVEMENT DETECTED'
      : calibrationConfigurationInvalid
        ? 'CALIBRATION INVALID'
      : effectiveBaseCalibrationStatus === 'CALIBRATED'
        ? cameraMotionStatus === 'STABLE'
          ? 'CALIBRATED'
          : 'CAMERA MOTION UNKNOWN'
        : effectiveBaseCalibrationStatus;
    const now = isoNow();
    const speedByTrackingId = new Map(
      (payload.speedMeasurements || [])
        .filter((measurement) => measurement.reliable)
        .map((measurement) => [Number(measurement.trackingId), measurement])
    );
    let violationCreated = false;
    const createdViolations = [];
    db.exec('BEGIN');
    try {
      for (const detection of payload.detections || []) {
        const measurement = speedByTrackingId.get(Number(detection.trackingId));
        const ocr = detection.ocr || {};
        const plateAggregate = detection.plateAggregate || {};
        const plateCandidate = normalizeRegistration(
          plateAggregate.registrationNumber || ocr.registrationNumber
        );
        const plateConfidence = Number(
          plateAggregate.confidence ?? ocr.confidence ?? 0
        );
        const ocrThreshold = Number(settings?.ocr_confidence ?? 0.75);
        const verifiedPlate = isIndianPlate(plateCandidate) &&
          plateConfidence >= ocrThreshold &&
          plateAggregate.status !== 'NEEDS REVIEW'
          ? plateCandidate
          : null;
        const reviewablePlate = verifiedPlate || (isIndianPlate(plateCandidate) ? plateCandidate : null);
        const ownerMatch = matchOwnerByRegistration(verifiedPlate || reviewablePlate);
        const vehicleCategory = normalizeVehicleCategory(detection.vehicleCategory);
        const platePath = saveEvidenceImage(ocr.plateCrop, 'plate');

        const detectionResult = db.prepare(`
          INSERT INTO live_detections (
            camera_id, camera_label, tracking_id, vehicle_category, confidence,
            frame_width, frame_height, bbox_json, measured_speed_kmh,
            speed_confidence, calibration_reliable, camera_session_id,
            calibration_version, timestamp, plate_registration_number,
            plate_confidence, plate_crop_path, plate_bbox_json, ocr_status,
            ocr_engine, plate_consensus_json, tracking_confidence,
            speed_unavailable_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          cameraId,
          cameraLabel,
          detection.trackingId,
          detection.vehicleCategory,
          detection.confidence,
          payload.frameWidth,
          payload.frameHeight,
          JSON.stringify(detection.bbox),
          speedChallanEnabled ? (measurement?.speedKmh ?? null) : null,
          speedChallanEnabled ? (measurement?.confidence ?? null) : null,
          speedChallanEnabled && measurement ? 1 : 0,
          sessionId,
          speedChallanEnabled ? activeCalibration?.version || null : null,
          now,
          reviewablePlate,
          Number.isFinite(plateConfidence) ? plateConfidence : null,
          platePath,
          ocr.plateBbox ? JSON.stringify(ocr.plateBbox) : null,
          ocr.status || 'NOT CAPTURED',
          ocr.engine || null,
          plateAggregate && Object.keys(plateAggregate).length
            ? JSON.stringify(plateAggregate)
            : null,
          detection.trackingConfidence ?? detection.confidence ?? null,
          detection.speedUnavailableReason || null
        );
        const liveDetectionId = Number(detectionResult.lastInsertRowid);

        if (plateCandidate || ocr.status === 'READ' || ocr.status === 'UNREADABLE') {
          db.prepare(`
            INSERT INTO plate_readings (
              live_detection_id, registration_number, confidence, ocr_status,
              ocr_engine, plate_bbox_json, plate_crop_path, frame_number, timestamp, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            liveDetectionId,
            reviewablePlate,
            Number.isFinite(plateConfidence) ? plateConfidence : null,
            ocr.status || 'NOT CAPTURED',
            ocr.engine || null,
            ocr.plateBbox ? JSON.stringify(ocr.plateBbox) : null,
            platePath,
            detection.frameNumber ?? null,
            now,
            now
          );
        }

        if (!camera || !measurement || !sessionId || !speedChallanEnabled) continue;
        const applicableLimit = getApplicableLimit(camera, detection.vehicleCategory, now);
        if (!applicableLimit || measurement.speedKmh <= applicableLimit.limitKmh) continue;
        const trackingEventKey = `${camera.id}:${sessionId}:${detection.trackingId}`;
        const existingViolation = db.prepare(`
          SELECT id FROM violations WHERE tracking_event_key = ?
        `).get(trackingEventKey);
        if (existingViolation) continue;

        const fineRule = resolveFineRule(vehicleCategory, now);
        const framePath = saveEvidenceImage(image, 'frame');
        const vehiclePath = saveEvidenceImage(detection.vehicleCrop, 'vehicle');
        const violationCode = `VIOL-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const violationStatus = verifiedPlate
          ? 'Pending Review'
          : reviewablePlate
            ? 'Plate Verification Required'
            : 'NEEDS REVIEW';
        const violationResult = db.prepare(`
          INSERT INTO violations (
            violation_code, camera_id, road_segment_id, tracking_id,
            vehicle_category, registration_number, plate_confidence,
            measured_speed_kmh, speed_confidence, applicable_limit_kmh,
            applicable_limit_effective_from, excess_speed_kmh, status,
            evidence_frame_path, vehicle_image_path,
            plate_crop_path, applicable_limit_source, captured_at, created_at,
            tracking_event_key, calibration_id, calibration_version,
            ocr_engine, ocr_status, plate_consensus_json, owner_registration_id,
            owner_match_status, fine_rule_id, fine_amount, liability_status,
            record_type, violation_reason, processing_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          violationCode,
          camera.id,
          camera.road_segment_id,
          Number(detection.trackingId),
          vehicleCategory,
          reviewablePlate,
          Number.isFinite(plateConfidence) ? plateConfidence : null,
          measurement.speedKmh,
          measurement.confidence,
          applicableLimit.limitKmh,
          applicableLimit.effectiveFrom,
          measurement.speedKmh - applicableLimit.limitKmh,
          violationStatus,
          framePath,
          vehiclePath,
          platePath,
          applicableLimit.source,
          now,
          now,
          trackingEventKey,
          activeCalibration?.id || null,
          activeCalibration?.version || null,
          ocr.engine || null,
          ocr.status || 'NOT CAPTURED',
          plateAggregate && Object.keys(plateAggregate).length
            ? JSON.stringify(plateAggregate)
            : null,
          ownerMatch.registrationId,
          ownerMatch.status,
          fineRule?.id || null,
          fineRule?.amount ?? null,
          fineRule?.amount != null ? 'RULE AVAILABLE' : 'NEEDS REVIEW',
          'INTERNAL VIOLATION RECORD',
          'Overspeed',
          'PENDING REVIEW'
        );
        createdViolations.push({
          id: Number(violationResult.lastInsertRowid),
          code: violationCode,
          registrationNumber: reviewablePlate,
        });
        violationCreated = true;
      }
      db.exec('COMMIT');
      for (const violation of createdViolations) {
        audit(req, 'VIOLATION_CREATED', 'violation', violation.id, {
          code: violation.code,
          registrationNumber: violation.registrationNumber,
        });
      }
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    res.json({
      ...payload,
      speedMeasurements: speedChallanEnabled ? payload.speedMeasurements : [],
      calibrationStatus,
      calibrationVersion: cameraMovementDetected || calibrationConfigurationInvalid
        ? null
        : activeCalibration?.version || null,
      speedChallanEnabled,
      cameraMotionStatus,
      cameraMovementDetected,
      calibrationInvalidated:
        (cameraMovementDetected || calibrationConfigurationInvalid) &&
        Boolean(activeCalibration),
      cameraMotion: payload.cameraMotion || null,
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
    res.status(503).json({
      error: `Computer vision service unavailable: ${error.message}`,
    });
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

router.put('/cameras/:id/calibration', requireRole('admin'), (req, res) => {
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

router.post('/cameras/:id/calibrate', requireRole('admin'), async (req, res) => {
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
  const roadDimensions = req.body?.roadDimensions;
  if (!Array.isArray(imagePoints) || imagePoints.length !== 4 ||
      !Array.isArray(worldPoints) || worldPoints.length !== 4) {
    return res.status(400).json({ error: 'Four image points and four world points are required.' });
  }
  const imageWidth = Number(req.body?.imageWidth);
  const imageHeight = Number(req.body?.imageHeight);
  const validPointArray = (points) =>
    points.every(
      (point) =>
        Array.isArray(point) &&
        point.length === 2 &&
        point.every((value) => Number.isFinite(Number(value)))
    );
  if (
    !validPointArray(imagePoints) ||
    !validPointArray(worldPoints)
  ) {
    return res.status(400).json({
      error: 'Every image and world point must contain two finite numeric coordinates.',
    });
  }
  if (
    !Number.isInteger(imageWidth) ||
    !Number.isInteger(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0
  ) {
    return res.status(400).json({
      error: 'Reference image width and height are required.',
    });
  }
  if (
    imagePoints.some(
      ([x, y]) =>
        Number(x) < 0 ||
        Number(y) < 0 ||
        Number(x) > imageWidth ||
        Number(y) > imageHeight
    )
  ) {
    return res.status(400).json({
      error: 'Image points must be inside the captured reference image.',
    });
  }
  if (
    !cameraSignature ||
    typeof cameraSignature !== 'object' ||
    !cameraSignature.deviceId ||
    !cameraSignature.facingMode
  ) {
    return res.status(400).json({
      error: 'A camera configuration signature is required for calibration.',
    });
  }
  if (
    !roadDimensions ||
    typeof roadDimensions !== 'object' ||
    !Number.isFinite(Number(roadDimensions.widthMetres)) ||
    !Number.isFinite(Number(roadDimensions.lengthMetres)) ||
    Number(roadDimensions.widthMetres) <= 0 ||
    Number(roadDimensions.lengthMetres) <= 0
  ) {
    return res.status(400).json({
      error: 'Measured road width and length in metres are required.',
    });
  }
  try {
    const response = await fetch(`${cvServiceUrl}/calibrate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imagePoints,
        worldPoints,
        imageWidth,
        imageHeight,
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
        imageWidth,
        imageHeight,
        calibratedBy: req.body?.calibratedBy,
        cameraSignature,
        roadDimensions,
      }));
    } else {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE camera_calibrations SET active = 0 WHERE camera_id = ?').run(id);
        const result = db.prepare(`
          INSERT INTO camera_calibrations (
            camera_id, image_width, image_height, homography_json,
            calibration_points_json, quality, calibrated_by, calibrated_at,
            version, camera_signature_json, road_dimensions_json,
            validity_status, active
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'TEST REQUIRED', 1)
        `).run(
          id,
          imageWidth,
          imageHeight,
          JSON.stringify(payload.homography),
          JSON.stringify({ imagePoints, worldPoints }),
          'Test Required',
          typeof req.body?.calibratedBy === 'string' ? req.body.calibratedBy.trim() : null,
          now,
          `CAL-${crypto.randomUUID().slice(0, 12).toUpperCase()}`,
          JSON.stringify(cameraSignature || {}),
          JSON.stringify(roadDimensions)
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
        SET calibrated = 0, calibration_quality = 'Test Required',
            status = 'Configured', updated_at = ?
        WHERE id = ?
      `).run(now, id);
    }
    res.json({ calibration, status: 'TEST REQUIRED' });
  } catch (error) {
    res.status(503).json({ error: error.message || 'Computer vision calibration service is unavailable.' });
  }
});

router.post('/cameras/:id/calibration/invalidate', requireRole('admin'), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid camera ID.' });
  }
  await invalidateActiveCalibration(id);
  res.json({ status: 'CALIBRATION INVALID' });
});

router.post('/cameras/:id/calibration/test', requireRole('admin'), async (req, res) => {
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
  if (
    testPoints.some(
      (point) =>
        !Array.isArray(point) ||
        point.length !== 2 ||
        point.some((value) => !Number.isFinite(Number(value)))
    )
  ) {
    return res.status(400).json({
      error: 'Start and end points must contain finite numeric coordinates.',
    });
  }
  if (
    testPoints.some(
      ([x, y]) =>
        Number(x) < 0 ||
        Number(y) < 0 ||
        Number(x) > Number(active.image_width) ||
        Number(y) > Number(active.image_height)
    )
  ) {
    return res.status(400).json({
      error: 'Test points must be inside the calibration reference image.',
    });
  }
  const referenceDistance = Number(req.body?.referenceDistanceMetres);
  const referenceTime = Number(req.body?.referenceElapsedSeconds);
  const referenceSpeed = req.body?.referenceSpeedKmh == null
    ? null
    : Number(req.body.referenceSpeedKmh);
  const independentTime = req.body?.independentElapsedSeconds == null
    ? null
    : Number(req.body.independentElapsedSeconds);
  if (!Number.isFinite(referenceDistance) || referenceDistance <= 0 ||
      !Number.isFinite(referenceTime) || referenceTime <= 0) {
    return res.status(400).json({
      error: 'Enter a positive known distance and elapsed time.',
    });
  }
  if (referenceSpeed !== null && (!Number.isFinite(referenceSpeed) || referenceSpeed <= 0)) {
    return res.status(400).json({ error: 'Independent reference speed must be positive.' });
  }
  if (independentTime !== null && (!Number.isFinite(independentTime) || independentTime <= 0)) {
    return res.status(400).json({ error: 'Independent elapsed time must be positive.' });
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
        referenceSpeedKmh: referenceSpeed,
        independentElapsedSeconds: independentTime,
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
    db.prepare(`
      UPDATE camera_calibrations
      SET validity_status = ?, quality = ?
      WHERE camera_id = ? AND version = ? AND active = 1
    `).run(
      payload.passed ? 'VALID' : 'TEST FAILED',
      payload.passed ? 'Valid' : 'Test Failed',
      id,
      active.version
    );
    db.prepare(`
      UPDATE cameras
      SET calibrated = ?, calibration_quality = ?, updated_at = ?
      WHERE id = ?
    `).run(
      payload.passed ? 1 : 0,
      payload.passed ? 'Valid' : 'Test Failed',
      isoNow(),
      id
    );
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
  if (status === 'NEEDS REVIEW') {
    where += " AND v.processing_status = 'NEEDS REVIEW'";
  } else if (status) {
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
    violations: violations.map((violation) => ({
      ...violation,
      evidenceLinks: {
        vehicle: violation.vehicle_image_path
          ? createSignedAssetUrl(req, `/api/evidence/${violation.id}/vehicle`)
          : null,
        frame: violation.evidence_frame_path
          ? createSignedAssetUrl(req, `/api/evidence/${violation.id}/frame`)
          : null,
        plate: violation.plate_crop_path
          ? createSignedAssetUrl(req, `/api/evidence/${violation.id}/plate`)
          : null,
      },
    })),
    pagination: {
      page,
      limit,
      total: Number(total),
      pages: Math.max(1, Math.ceil(total / limit)),
    },
  });

});

router.patch('/violations/:id', requireRole('reviewer'), (req, res) => {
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
      const correctedMatch = matchOwnerByRegistration(registrationNumber);
      db.prepare(`
        UPDATE violations
        SET status = 'Plate Verification Required',
            registration_number = ?,
            review_notes = ?,
            processing_status = 'NEEDS PLATE REVIEW',
            owner_registration_id = ?,
            owner_match_status = ?
        WHERE id = ?
      `).run(
        registrationNumber || null,
        reason,
        correctedMatch.registrationId,
        registrationNumber ? correctedMatch.status : 'UNMATCHED',
        id
      );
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
            challan_code = NULL,
            processing_status = 'REJECTED'
        WHERE id = ?
      `).run(registrationNumber, reason, isoNow(), id);
    } else {
      if (!registrationNumber || !isIndianPlate(registrationNumber)) {
        db.exec('ROLLBACK');
        return res.status(400).json({
          error: 'Enter a valid Indian registration number before approval.',
        });
      }
      if (!Number.isFinite(existing.measured_speed_kmh) ||
          !Number.isFinite(existing.applicable_limit_kmh) || existing.applicable_limit_kmh <= 0 ||
          !Number.isFinite(existing.excess_speed_kmh) || existing.excess_speed_kmh <= 0 ||
          existing.measured_speed_kmh <= existing.applicable_limit_kmh) {
        db.exec('ROLLBACK');
        return res.status(400).json({
          error: 'The violation lacks a calibrated speed measurement or configured speed limit.',
        });
      }
      // The adapter is deliberately unimplemented: an env label is not legal authorization.
      const authority = '';
      const recordType = authority ? 'OFFICIAL CHALLAN' : 'INTERNAL VIOLATION RECORD';
      const fineRule = existing.fine_rule_id
        ? db.prepare('SELECT * FROM fine_rules WHERE id = ?').get(existing.fine_rule_id)
        : resolveFineRule(existing.vehicle_category, existing.captured_at || isoNow());
      if (authority && !fineRule) {
        db.exec('ROLLBACK');
        return res.status(400).json({
          error: 'An official challan requires a configured, legally sourced fine rule.',
        });
      }
      const reference = existing.challan_code ||
        `${authority ? 'CH' : 'IRV'}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      const reviewedAt = isoNow();
      const correctedMatch = matchOwnerByRegistration(registrationNumber);
      db.prepare(`
        UPDATE violations
        SET status = 'Approved',
            registration_number = ?,
            review_notes = ?,
            reviewed_at = ?,
            challan_code = ?,
            fine_rule_id = ?,
            fine_amount = ?,
            record_type = ?,
            processing_status = 'ACCEPTED',
            liability_status = ?,
            owner_registration_id = ?,
            owner_match_status = ?
        WHERE id = ?
      `).run(
        registrationNumber,
        reason,
        reviewedAt,
        reference,
        fineRule?.id || null,
        existing.fine_amount ?? fineRule?.amount ?? null,
        recordType,
        fineRule?.amount != null ? 'RULE AVAILABLE' : 'NEEDS REVIEW',
        correctedMatch.registrationId,
        correctedMatch.status,
        id
      );
      if (!db.prepare('SELECT id FROM challans WHERE violation_id = ?').get(id)) {
        db.prepare(`
          INSERT INTO challans (
            violation_id, reference, record_type, authority, fine_rule_id,
            fine_amount, currency, status, issued_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'RECORDED', ?, ?)
        `).run(
          id,
          reference,
          recordType,
          authority || 'INTERNAL REVIEW WORKFLOW',
          fineRule?.id || null,
          fineRule?.amount ?? null,
          fineRule?.currency || 'INR',
          reviewedAt,
          reviewedAt
        );
      }
    }

    db.exec('COMMIT');
    const updated = db.prepare('SELECT * FROM violations WHERE id = ?').get(id);
    audit(req, `VIOLATION_${decision.toUpperCase()}`, 'violation', id, {
      code: updated.violation_code,
      reference: updated.challan_code,
      reason,
      registrationNumber: updated.registration_number,
    });
    res.json({
      violation: updated,
      challanId: updated.challan_code || null,
      recordType: updated.record_type,
      message: decision === 'Approved'
        ? `Violation accepted. ${updated.record_type} ${updated.challan_code} recorded.`
        : `Violation marked ${decision}.`,
    });
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Transaction is already closed.
    }
    res.status(500).json({ error: 'Failed to update violation.' });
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
  try {
    res.sendFile(resolveStoredPath(filePath));
  } catch (error) {
    res.status(error.status || 403).json({ error: error.message });
  }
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
  try {
    res.sendFile(resolveStoredPath(filePath));
  } catch (error) {
    res.status(error.status || 403).json({ error: error.message });
  }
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
    const [healthResponse, ocrResponse] = await Promise.all([
      fetch(`${cvServiceUrl}/health`, { signal: AbortSignal.timeout(5000) }),
      fetch(`${cvServiceUrl}/ocr-status`, { signal: AbortSignal.timeout(5000) }).catch(() => null),
    ]);
    const payload = await healthResponse.json();
    const ocr = ocrResponse && ocrResponse.ok ? await ocrResponse.json() : {
      status: 'NOT CONFIGURED',
      reason: 'OCR status endpoint is unavailable.',
    };
    res.status(healthResponse.ok ? 200 : 503).json({ ...payload, ocr });
  } catch (error) {
    res.status(503).json({
      status: 'unavailable',
      modelLoaded: false,
      ocr: { status: 'NOT VERIFIED', reason: 'CV service is not reachable.' },
      detail: 'Computer vision service is not reachable.',
    });
  }
});

router.get('/storage/health', (_req, res) => {
  try {
    for (const directory of [storageDir, evidenceDir]) {
      fs.accessSync(directory, fs.constants.R_OK | fs.constants.W_OK);
      const testPath = path.join(directory, `.health-${crypto.randomUUID()}`);
      fs.writeFileSync(testPath, 'ok');
      fs.unlinkSync(testPath);
    }
    res.json({
      status: 'ok',
      evidenceStorageAvailable: true,
      persistentStorageConfigured: Boolean(process.env.LANELENS_STORAGE_DIR),
    });
  } catch (error) {
    res.status(503).json({
      status: 'unavailable',
      evidenceStorageAvailable: false,
      detail: error.message,
    });
  }
});

router.get('/video-validation', (req, res) => {
  const runs = db.prepare(`
    SELECT * FROM recorded_video_validations
    ORDER BY id DESC
    LIMIT 50
  `).all();
  res.json({
    runs: runs.map((run) => ({
      ...run,
      movement_timestamps: parseJsonArray(run.movement_timestamps_json),
      movement_frames: parseJsonArray(run.movement_frames_json),
      videoUrl: run.source_path
        ? createSignedAssetUrl(req, `/api/video-validation/${run.id}/video`, 600)
        : null,
    })),
  });
});

router.post('/video-validation/upload', requireRole('operator'), videoUpload.single('video'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'A recorded camera video is required.' });
  }
  const videoIdentifier = typeof req.body?.videoIdentifier === 'string'
    ? req.body.videoIdentifier.trim()
    : '';
  const testerName = typeof req.body?.testerName === 'string'
    ? req.body.testerName.trim()
    : '';
  const testScenario = typeof req.body?.testScenario === 'string'
    ? req.body.testScenario.trim()
    : null;
  const sourceClassification = typeof req.body?.sourceClassification === 'string'
    ? req.body.sourceClassification.trim()
    : '';
  const validSourceClassifications = new Set([
    'REAL RECORDED CAMERA FOOTAGE',
    'SYNTHETIC TEST FOOTAGE',
  ]);
  const cameraId = req.body?.cameraId == null ? null : Number(req.body.cameraId);
  if (!videoIdentifier || !testerName) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({
      error: 'Video identifier and tester name are required.',
    });
  }
  if (!validSourceClassifications.has(sourceClassification)) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({
      error: 'Select whether the uploaded footage is real recorded camera footage or synthetic test footage.',
    });
  }
  if (cameraId !== null &&
      (!Number.isInteger(cameraId) || cameraId <= 0 ||
       !db.prepare('SELECT id FROM cameras WHERE id = ?').get(cameraId))) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: 'Invalid camera ID.' });
  }

  const result = db.prepare(`
    INSERT INTO recorded_video_validations (
      video_identifier, tester_name, test_scenario, source_name, source_path,
      camera_id, source_classification, status, progress, camera_movement_status,
      speed_generation_disabled, challan_generation_disabled, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Queued', 0, 'NOT TESTED', 1, 1, ?)
  `).run(
    videoIdentifier,
    testerName,
    testScenario,
    req.file.originalname,
    req.file.path,
    cameraId,
    sourceClassification,
    isoNow()
  );
  const run = db.prepare(
    'SELECT * FROM recorded_video_validations WHERE id = ?'
  ).get(result.lastInsertRowid);
  res.status(201).json({ run });
});

router.patch('/video-validation/:id', requireRole('operator'), (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid validation run ID.' });
  }
  const run = db.prepare(
    'SELECT * FROM recorded_video_validations WHERE id = ?'
  ).get(id);
  if (!run) {
    return res.status(404).json({ error: 'Validation run not found.' });
  }
  const observations = typeof req.body?.falsePositiveObservations === 'string'
    ? req.body.falsePositiveObservations.trim()
    : null;
  const testerName = typeof req.body?.testerName === 'string'
    ? req.body.testerName.trim()
    : run.tester_name;
  if (!testerName) {
    return res.status(400).json({ error: 'Tester name is required.' });
  }
  db.prepare(`
    UPDATE recorded_video_validations
    SET false_positive_observations = ?, tester_name = ?
    WHERE id = ?
  `).run(observations || null, testerName, id);
  const updated = db.prepare(
    'SELECT * FROM recorded_video_validations WHERE id = ?'
  ).get(id);
  res.json({ run: updated, report: buildRecordedVideoReport(updated) });
});

router.get('/video-validation/:id/video', (req, res) => {
  const id = Number(req.params.id);
  const run = db.prepare(
    'SELECT * FROM recorded_video_validations WHERE id = ?'
  ).get(id);
  if (!run) return res.status(404).json({ error: 'Validation run not found.' });
  if (!run.source_path || !fs.existsSync(run.source_path)) {
    return res.status(404).json({ error: 'Recorded video is unavailable.' });
  }
  let sourcePath;
  try {
    sourcePath = resolveStoredPath(run.source_path);
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }
  const previewPath = path.join(previewDir, `${run.id}.mp4`);
  if (fs.existsSync(previewPath)) {
    return res.sendFile(previewPath);
  }

  const ffmpeg = spawn(ffmpegPath || 'ffmpeg', [
    '-v', 'error',
    '-y',
    '-i', sourcePath,
    '-an',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '23',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    previewPath,
  ], { windowsHide: true });
  let stderr = '';
  ffmpeg.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  ffmpeg.on('error', (error) => {
    if (!res.headersSent) {
      res.status(503).json({
        error: `Browser preview conversion failed: ${error.message}`,
      });
    }
  });
  ffmpeg.on('close', (code) => {
    if (code !== 0) {
      fs.rmSync(previewPath, { force: true });
      if (!res.headersSent) {
        res.status(422).json({
          error: `Browser preview conversion failed: ${stderr.trim() || `FFmpeg exited with code ${code}`}`,
        });
      }
      return;
    }
    res.sendFile(previewPath);
  });
});

router.get('/video-validation/:id/report', (req, res) => {
  const id = Number(req.params.id);
  const run = db.prepare(
    'SELECT * FROM recorded_video_validations WHERE id = ?'
  ).get(id);
  if (!run) return res.status(404).json({ error: 'Validation run not found.' });
  const report = buildRecordedVideoReport(run);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="lanelens-validation-${run.video_identifier.replace(/[^A-Za-z0-9_-]/g, '_')}.json"`
  );
  res.json(report);
});

router.post('/video-validation/:id/process', requireRole('operator'), (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid validation run ID.' });
  }
  const run = db.prepare(
    'SELECT * FROM recorded_video_validations WHERE id = ?'
  ).get(id);
  if (!run) return res.status(404).json({ error: 'Validation run not found.' });
  if (run.status === 'Processing') {
    return res.status(409).json({ error: 'This validation run is already processing.' });
  }
  if (!run.source_path || !fs.existsSync(run.source_path)) {
    return res.status(422).json({ error: 'Recorded video is unavailable.' });
  }

  db.prepare(`
    UPDATE recorded_video_validations
    SET status = 'Processing', progress = 0, error_message = NULL,
        camera_movement_status = 'PROCESSING'
    WHERE id = ?
  `).run(id);
  res.status(202).json({
    run: db.prepare(
      'SELECT * FROM recorded_video_validations WHERE id = ?'
    ).get(id),
  });

  setImmediate(async () => {
    let stage = 'Preparing CV service request';
    let movementTimestamps = [];
    let movementFrames = [];
    let movementDetected = false;
    let latestStatus = 'PROCESSING';
    let finalPayload = null;
    try {
      const response = await fetch(`${cvServiceUrl}/validate-motion-file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoPath: run.source_path,
          cameraId: run.camera_id,
          videoIdentifier: run.video_identifier,
        }),
        signal: AbortSignal.timeout(30 * 60 * 1000),
      });
      stage = 'Reading CV service response';
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(payload?.detail || 'Recorded-video validation failed.');
      }
      if (!response.body) {
        throw new Error('The CV service returned no validation stream.');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) {
            stage = 'Parsing CV service stream';
            const payload = JSON.parse(line);
            if (payload.type === 'error') {
              throw new Error(payload.detail || 'Recorded-video validation failed.');
            }
            if (payload.type === 'progress') {
              stage = 'Updating validation progress';
              latestStatus = payload.cameraMotionStatus;
              if (payload.movementDetected) {
                movementDetected = true;
                movementTimestamps.push(payload.timestampSeconds);
                movementFrames.push(payload.frameNumber);
              }
              db.prepare(`
                UPDATE recorded_video_validations
                SET progress = ?, processed_frames = ?, camera_movement_status = ?
                WHERE id = ?
              `).run(
                payload.progress,
                payload.processedFrames,
                payload.cameraMotionStatus,
                id
              );
            } else if (payload.type === 'final') {
              stage = 'Receiving CV service summary';
              finalPayload = payload;
            }
          }
          newline = buffer.indexOf('\n');
        }
      }
      if (!finalPayload) {
        throw new Error('The CV service did not return a final validation summary.');
      }
      stage = 'Validating CV service summary';
      const processedFrames = Number(finalPayload.processedFrames);
      const frameCount = Number(finalPayload.frameCount);
      const fps = Number(finalPayload.fps);
      const frameWidth = Number(finalPayload.frameWidth);
      const frameHeight = Number(finalPayload.frameHeight);
      if (!Number.isInteger(processedFrames) || processedFrames <= 0 ||
          !Number.isInteger(frameCount) || frameCount <= 0 ||
          !Number.isFinite(fps) || fps <= 0 ||
          !Number.isInteger(frameWidth) || frameWidth <= 0 ||
          !Number.isInteger(frameHeight) || frameHeight <= 0) {
        throw new Error('The CV service returned incomplete video metadata.');
      }

      stage = 'Loading calibration';
      const activeCalibration = run.camera_id
        ? await loadActiveCalibration(run.camera_id)
        : null;
      const testResult = activeCalibration?.test_result
        ? (typeof activeCalibration.test_result === 'string'
            ? JSON.parse(activeCalibration.test_result)
            : activeCalibration.test_result)
        : null;
      const calibrationValid = Boolean(
        activeCalibration && testResult?.passed === true
      );
      const calibrationWasInvalidated = finalPayload.movementDetected;
      stage = 'Updating calibration state';
      if (calibrationWasInvalidated && run.camera_id) {
        await invalidateActiveCalibration(run.camera_id);
      }
      const finalCalibrationValid = activeCalibration
        ? (calibrationWasInvalidated ? false : calibrationValid)
        : null;
      const observedResults = [];
      for (const timestamp of finalPayload.movementTimestamps || []) {
        observedResults.push({
          type: 'CAMERA MOVEMENT',
          timestampSeconds: timestamp,
          observed: true,
        });
      }
      const reportJson = JSON.stringify({
        observedResults,
        testType: 'RECORDED VIDEO',
        sourceType: run.source_classification,
        sourceClassification: run.source_classification,
      });
      stage = 'Saving validation results';
      db.prepare(`
        UPDATE recorded_video_validations
        SET status = 'Completed', progress = 100,
            processed_frames = ?, frame_count = ?, fps = ?,
            frame_width = ?, frame_height = ?,
            camera_movement_status = ?,
            movement_detected = ?, movement_timestamps_json = ?,
            movement_frames_json = ?, calibration_valid = ?,
            calibration_invalidated = ?,
            calibration_version = ?, speed_generation_disabled = 1,
            challan_generation_disabled = 1, report_json = ?,
            completed_at = ?, error_message = NULL
        WHERE id = ?
      `).run(
        processedFrames,
        frameCount,
        fps,
        frameWidth,
        frameHeight,
        finalPayload.movementDetected
          ? 'CAMERA MOVEMENT DETECTED'
          : latestStatus,
        finalPayload.movementDetected ? 1 : 0,
        JSON.stringify(finalPayload.movementTimestamps || movementTimestamps),
        JSON.stringify(finalPayload.movementFrames || movementFrames),
        finalCalibrationValid == null
          ? null
          : finalCalibrationValid ? 1 : 0,
        calibrationWasInvalidated ? 1 : 0,
        activeCalibration?.version || null,
        reportJson,
        isoNow(),
        id
      );
    } catch (error) {
      const cause = error?.cause;
      const causeDetail = cause?.code || cause?.message;
      const detail = causeDetail
        ? `${error.message} (${causeDetail})`
        : error.message;
      db.prepare(`
        UPDATE recorded_video_validations
        SET status = 'Failed', progress = 0,
            camera_movement_status = 'FAILED',
            error_message = ?, failure_stage = ?, completed_at = ?
        WHERE id = ?
      `).run(detail, stage, isoNow(), id);
    }
  });
});

router.post('/processing/jobs/upload', requireRole('operator'), videoUpload.single('video'), (req, res) => {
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

router.post('/processing/jobs/:id/process', requireRole('operator'), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid processing job ID.' });
  }
  const job = db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(id);
  if (!job) {
    return res.status(404).json({ error: 'Processing job not found.' });
  }
  if (['Processing', 'Completed'].includes(job.status)) {
    return res.status(409).json({ error: 'This job is already processing or completed.' });
  }
  if (!job.source_path || !fs.existsSync(job.source_path)) {
    return res.status(422).json({ error: 'The uploaded video file is unavailable.' });
  }

  const startedAt = isoNow();
  const cameraStable = req.body?.cameraStable === true;
  const camera = job.camera_id
    ? db.prepare('SELECT * FROM cameras WHERE id = ?').get(job.camera_id)
    : null;
  const calibration = job.camera_id ? await loadActiveCalibration(job.camera_id) : null;
  const parsedTestResult = calibration?.test_result
    ? (typeof calibration.test_result === 'string'
      ? JSON.parse(calibration.test_result)
      : calibration.test_result)
    : null;
  const validationRunId = Number(req.body?.videoValidationRunId || 0);
  const validationRun = validationRunId > 0
    ? db.prepare(`
        SELECT * FROM recorded_video_validations
        WHERE id = ? AND status = 'Completed' AND camera_movement_status = 'STABLE'
          AND movement_detected = 0
      `).get(validationRunId)
    : null;
  const speedBlockers = [];
  if (!camera) speedBlockers.push('No camera is associated with this video job.');
  if (!calibration) speedBlockers.push('No active camera calibration exists.');
  if (parsedTestResult?.passed !== true || calibration?.validity_status !== 'VALID') {
    speedBlockers.push('The active calibration has not passed the independent test.');
  }
  if (!cameraStable) speedBlockers.push('The operator has not confirmed that the camera was stationary.');
  if (!validationRun) speedBlockers.push('A completed, stable recorded-video motion validation is required.');
  if (validationRun && job.camera_id && validationRun.camera_id !== job.camera_id) {
    speedBlockers.push('The motion validation run belongs to a different camera.');
  }
  if (validationRun) {
    if (validationRun.source_classification !== 'REAL RECORDED CAMERA FOOTAGE') speedBlockers.push('Synthetic footage cannot authorize speed generation.');
    if (!calibration?.version || validationRun.calibration_version !== calibration.version || validationRun.calibration_valid !== 1) speedBlockers.push('The video must be validated against the current valid calibration.');
    if (validationRun.frame_width !== calibration?.image_width || validationRun.frame_height !== calibration?.image_height) speedBlockers.push('Video resolution differs from calibration.');
    try {
      const [jobDigest, validationDigest] = await Promise.all([hashStoredFile(job.source_path), hashStoredFile(validationRun.source_path)]);
      if (jobDigest !== validationDigest) speedBlockers.push('Motion validation must be performed on the exact same recorded video.');
    } catch {
      speedBlockers.push('The previously validated video is unavailable.');
    }
  }
  const homography = speedBlockers.length === 0 && calibration?.homography_json
    ? JSON.parse(calibration.homography_json)
    : null;

  const claim = db.prepare(`
    UPDATE processing_jobs
    SET status = 'Processing', progress = 0, error_message = NULL, started_at = ?
    WHERE id = ? AND status NOT IN ('Processing', 'Completed')
  `).run(startedAt, id);
  if (!claim.changes) return res.status(409).json({ error: 'This job is already processing or completed.' });

  res.status(202).json({
    job: db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(id),
    speedGate: {
      enabled: Boolean(homography),
      blockers: speedBlockers,
    },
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
          homography,
          cameraStable: Boolean(homography),
          sessionId: job.job_code,
          startTimestamp: startedAt,
        }),
        signal: AbortSignal.timeout(30 * 60 * 1000),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.detail || payload.error || 'Computer vision processing failed.');
      }

      const speedByTrackingId = new Map(
        (payload.speedMeasurements || [])
          .filter((measurement) => measurement.reliable)
          .map((measurement) => [Number(measurement.trackingId), measurement])
      );
      const createdViolations = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM vehicle_detections WHERE job_id = ?').run(id);
        for (const detection of payload.detections || []) {
          const measurement = speedByTrackingId.get(Number(detection.trackingId));
          const ocr = detection.ocr || {};
          const aggregate = detection.plateAggregate || {};
          const plateCandidate = normalizeRegistration(
            aggregate.registrationNumber || ocr.registrationNumber
          );
          const plateConfidence = Number(aggregate.confidence ?? ocr.confidence ?? 0);
          const vehicleCategory = normalizeVehicleCategory(detection.vehicleCategory);
          const vehiclePath = saveEvidenceImage(detection.vehicleCrop, 'vehicle');
          const platePath = saveEvidenceImage(ocr.plateCrop, 'plate');
          const detectionResult = db.prepare(`
            INSERT INTO vehicle_detections (
              job_id, tracking_id, vehicle_category, confidence,
              measured_speed_kmh, speed_confidence, calibration_reliable,
              frame_number, timestamp, bbox_json, vehicle_crop_path, plate_crop_path,
              plate_registration_number, plate_confidence, ocr_status, plate_bbox_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            id,
            detection.trackingId,
            vehicleCategory,
            detection.confidence,
            homography ? (measurement?.speedKmh ?? null) : null,
            measurement?.confidence ?? null,
            homography && measurement ? 1 : 0,
            detection.frameNumber,
            detection.timestamp || isoNow(),
            JSON.stringify(detection.bbox),
            vehiclePath,
            platePath,
            isIndianPlate(plateCandidate) ? plateCandidate : null,
            Number.isFinite(plateConfidence) ? plateConfidence : null,
            ocr.status || aggregate.status || 'NOT CAPTURED',
            ocr.plateBbox ? JSON.stringify(ocr.plateBbox) : null
          );

          if (!camera || !measurement || !homography || !Number.isFinite(measurement.speedKmh) || measurement.speedKmh <= 0 || (!vehiclePath && !platePath)) continue;
          const limit = getApplicableLimit(camera, detection.vehicleCategory, detection.timestamp || isoNow());
          if (!limit || measurement.speedKmh <= limit.limitKmh) continue;
          const trackingEventKey = `video:${job.id}:${detection.trackingId}`;
          if (db.prepare('SELECT id FROM violations WHERE tracking_event_key = ?').get(trackingEventKey)) continue;
          const ownerMatch = matchOwnerByRegistration(plateCandidate);
          const fineRule = resolveFineRule(vehicleCategory, detection.timestamp || isoNow());
          const violationCode = `VIOL-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
          const violationResult = db.prepare(`
            INSERT INTO violations (
              violation_code, job_id, camera_id, road_segment_id, detection_id, tracking_id,
              vehicle_category, registration_number, plate_confidence, measured_speed_kmh,
              speed_confidence, applicable_limit_kmh, applicable_limit_effective_from,
              excess_speed_kmh, status, evidence_video_path, vehicle_image_path,
              plate_crop_path, applicable_limit_source, captured_at, created_at,
              tracking_event_key, calibration_id, calibration_version, ocr_engine,
              ocr_status, plate_consensus_json, owner_registration_id, owner_match_status,
              fine_rule_id, fine_amount, liability_status, record_type, violation_reason,
              processing_status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            violationCode,
            job.id,
            camera.id,
            camera.road_segment_id,
            Number(detectionResult.lastInsertRowid),
            Number(detection.trackingId),
            vehicleCategory,
            isIndianPlate(plateCandidate) ? plateCandidate : null,
            Number.isFinite(plateConfidence) ? plateConfidence : null,
            measurement.speedKmh,
            measurement.confidence,
            limit.limitKmh,
            limit.effectiveFrom,
            measurement.speedKmh - limit.limitKmh,
            plateCandidate ? 'Plate Verification Required' : 'NEEDS REVIEW',
            payload.outputPath || null,
            vehiclePath,
            platePath,
            limit.source,
            detection.timestamp || isoNow(),
            isoNow(),
            trackingEventKey,
            calibration?.id || null,
            calibration?.version || null,
            ocr.engine || null,
            ocr.status || aggregate.status || 'NOT CAPTURED',
            Object.keys(aggregate).length ? JSON.stringify(aggregate) : null,
            ownerMatch.registrationId,
            ownerMatch.status,
            fineRule?.id || null,
            fineRule?.amount ?? null,
            fineRule?.amount != null ? 'RULE AVAILABLE' : 'NEEDS REVIEW',
            'INTERNAL VIOLATION RECORD',
            'Overspeed',
            'PENDING REVIEW'
          );
          createdViolations.push(Number(violationResult.lastInsertRowid));
        }
        db.prepare(`
          UPDATE processing_jobs
          SET status = 'Completed', progress = 100, error_message = NULL,
              output_path = ?, completed_at = ?
          WHERE id = ?
        `).run(payload.outputPath || null, isoNow(), id);
        db.exec('COMMIT');
        audit(req, 'VIDEO_JOB_PROCESSED', 'processing_job', id, {
          detections: (payload.detections || []).length,
          speedMeasurements: (payload.speedMeasurements || []).length,
          violations: createdViolations.length,
        });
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
