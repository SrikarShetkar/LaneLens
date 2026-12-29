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
import {
  INTERNAL_RECORD_LABEL as RECORD_LABEL,
  decryptPii,
  isIndianPlate,
  maskMobile,
  matchOwnerByRegistration,
  notifyVerifiedOwner,
  resolveFineRule,
  smsProviderStatus,
} from './compliance.js';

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

const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.avi']);
const ALLOWED_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-m4v',
  'video/x-msvideo',
  'video/avi',
  'application/octet-stream',
  '',
]);

const videoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, videoDir),
    filename: (_req, file, callback) => {
      const safeExtension = path.extname(file.originalname).toLowerCase();
      callback(null, `${crypto.randomUUID()}${safeExtension}`);
    },
  }),
  limits: { fileSize: Number(process.env.MAX_VIDEO_UPLOAD_MB || 500) * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    const extension = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_VIDEO_MIMES.has(file.mimetype || '') || !ALLOWED_VIDEO_EXTENSIONS.has(extension)) {
      return callback(new Error('Only MP4, WebM, MOV, M4V, or AVI video files are accepted.'));
    }
    callback(null, true);
  },
});

function handleVideoUpload(req, res, next) {
  videoUpload.single('video')(req, res, (error) => {
    if (!error) return next();
    const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : (error.status || 400);
    return res.status(status).json({
      error: error.code === 'LIMIT_FILE_SIZE'
        ? 'Video file exceeds upload limit.'
        : (error.message || 'Video upload failed.'),
    });
  });
}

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
  return {
    limitKmh: 60,
    source: 'Default speed limit (60 km/h)',
    effectiveFrom: null,
  };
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
  const calibration = db.prepare(`
    SELECT * FROM camera_calibrations
    WHERE camera_id = ? AND active = 1
    ORDER BY id DESC
    LIMIT 1
  `).get(cameraId);
  return normalizeCalibrationRow(calibration);
}

async function invalidateActiveCalibration(cameraId) {
  db.prepare('UPDATE camera_calibrations SET active = 0 WHERE camera_id = ?')
    .run(cameraId);
  db.prepare(`
    UPDATE cameras
    SET calibrated = 0, calibration_quality = 'Invalidated',
        status = 'Not Configured', updated_at = ?
    WHERE id = ?
  `).run(isoNow(), cameraId);
}

function parseJsonValue(value, fallback = null) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function parseJsonObj(value) {
  const parsed = parseJsonValue(value, null);
  return parsed && typeof parsed === 'object' ? parsed : null;
}

function cleanAutoCalibration(autoCal) {
  if (!autoCal || typeof autoCal !== 'object') return null;
  const { previewFrame, ...rest } = autoCal;
  return rest;
}

function stripPlateCrop(aggregate) {
  if (!aggregate || typeof aggregate !== 'object') return null;
  const { plateCrop, ...rest } = aggregate;
  return rest;
}

function insertRow(table, record) {
  const keys = Object.keys(record);
  const placeholders = keys.map(() => '?').join(', ');
  const values = keys.map((key) => record[key] ?? null);
  const result = db.prepare(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${placeholders})`
  ).run(...values);
  return Number(result.lastInsertRowid);
}

function ownerSnapshot(match) {
  if (match?.status !== 'MATCHED VERIFIED' || !match.owner) {
    return { ownerName: null, ownerMobileMasked: null };
  }
  return {
    ownerName: match.owner.owner_name || null,
    ownerMobileMasked: maskMobile(decryptPii(match.owner.mobile_number) || ''),
  };
}

function defaultFineAmount() {
  return Number(getSystemSettings()?.default_fine_amount ?? 500);
}

function getValidatedHomographyForCamera(cameraId) {
  if (!cameraId) return null;
  const row = db.prepare(`
    SELECT * FROM camera_calibrations
    WHERE camera_id = ? AND active = 1
    ORDER BY id DESC
    LIMIT 1
  `).get(cameraId);
  if (!row || !row.homography_json) return null;
  const testResult = parseJsonObj(row.test_result_json);
  if (testResult?.passed !== true) return null;
  const homography = parseJsonValue(row.homography_json, null);
  return Array.isArray(homography) && homography.length === 3 ? homography : null;
}

function normalizeReferenceOptions({ referenceDistanceMetres, referencePoints, hfovDeg } = {}) {
  let refDistance = null;
  if (referenceDistanceMetres !== undefined && referenceDistanceMetres !== null && referenceDistanceMetres !== '') {
    refDistance = Number(referenceDistanceMetres);
    if (!Number.isFinite(refDistance) || refDistance <= 0 || refDistance > 1000) {
      const error = new Error('Reference distance must be between 0 and 1000 metres.');
      error.status = 400;
      throw error;
    }
  }

  let refPoints = null;
  if (referencePoints !== undefined && referencePoints !== null && referencePoints !== '') {
    const parsed = typeof referencePoints === 'string'
      ? parseJsonValue(referencePoints, null)
      : referencePoints;
    if (!Array.isArray(parsed) || parsed.length < 2) {
      const error = new Error('Reference points must be two [x, y] pixel coordinates on the road.');
      error.status = 400;
      throw error;
    }
    const firstTwo = parsed.slice(0, 2).map((point) => (
      Array.isArray(point) && point.length >= 2
        ? [Number(point[0]), Number(point[1])]
        : [NaN, NaN]
    ));
    if (firstTwo.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y))) {
      const error = new Error('Reference points must contain finite numeric coordinates.');
      error.status = 400;
      throw error;
    }
    refPoints = firstTwo;
  }

  let hfov = null;
  if (hfovDeg !== undefined && hfovDeg !== null && hfovDeg !== '') {
    hfov = Number(hfovDeg);
    if (!Number.isFinite(hfov) || hfov < 5 || hfov > 160) {
      const error = new Error('Horizontal field of view (hfovDeg) must be between 5 and 160 degrees.');
      error.status = 400;
      throw error;
    }
  }

  return { referenceDistanceMetres: refDistance, referencePoints: refPoints, hfovDeg: hfov };
}

function removeUploadedFile(req) {
  if (req.file?.path) {
    try { fs.unlinkSync(req.file.path); } catch { /* best effort */ }
  }
}

function videoMimeForName(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return {
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.m4v': 'video/x-m4v',
    '.avi': 'video/x-msvideo',
  }[ext] || 'video/mp4';
}

function formatChallan(row) {
  if (!row) return null;
  return {
    ...row,
    recordType: row.record_type,
    recordLabel: row.record_label || RECORD_LABEL,
  };
}

function formatJob(req, job) {
  if (!job) return null;
  const autoCalibration = cleanAutoCalibration(parseJsonObj(job.auto_calibration_json));
  const refPointsRaw = parseJsonValue(job.reference_points_json, null);
  const referencePoints = Array.isArray(refPointsRaw) && refPointsRaw.length
    ? refPointsRaw
    : (autoCalibration?.userReferencePoints || []);
  const camera = job.camera_id
    ? db.prepare('SELECT * FROM cameras WHERE id = ?').get(job.camera_id)
    : null;
  const limit = getApplicableLimit(camera, 'Car');
  const resultSummary = parseJsonObj(job.result_summary_json);
  const physicalScale = Boolean(job.physical_scale_established);
  const speedPermitted = Boolean(job.speed_permitted);
  const cameraMovement = Boolean(job.camera_movement_detected);
  return {
    ...job,
    autoCalibration,
    calibrationStatus: job.calibration_status || autoCalibration?.status || null,
    referencePoints,
    referenceDistanceMetres: job.reference_distance_metres ?? autoCalibration?.referenceDistanceMetres ?? null,
    hfovDeg: job.hfov_deg ?? autoCalibration?.hfovDeg ?? null,
    physicalScaleEstablished: physicalScale,
    speedPermitted,
    cameraMovementDetected: cameraMovement,
    vehiclesDetected: Number(job.vehicles_detected || 0),
    platesRecognized: Number(job.plates_recognized || 0),
    speedMeasurements: Number(job.speed_measurements_count || 0),
    violationCandidates: Number(job.violation_candidates || 0),
    durationSeconds: job.duration_seconds ?? null,
    frameWidth: job.frame_width ?? null,
    frameHeight: job.frame_height ?? null,
    speedLimit: limit.limitKmh,
    applicableLimit: limit,
    resultSummary,
    method: autoCalibration?.method || resultSummary?.calibrationMethod || null,
    confidence: autoCalibration?.confidence ?? resultSummary?.confidence ?? null,
    vanishingPoint: autoCalibration?.vanishingPoint || resultSummary?.vanishingPoint || null,
    errorMessage: job.error_message || null,
    speedUnavailableReason: speedPermitted
      ? null
      : (cameraMovement
          ? 'CAMERA MOVEMENT DETECTED'
          : (job.status === 'Completed' ? resultSummary?.speedUnavailableReason || 'PHYSICAL SPEED CALIBRATION UNAVAILABLE' : null)),
    videoUrl: job.source_path
      ? createSignedAssetUrl(req, `/api/processing/jobs/${job.id}/video`, 900)
      : null,
    previewFrameUrl: job.preview_frame_path
      ? createSignedAssetUrl(req, `/api/processing/jobs/${job.id}/preview`, 900)
      : null,
  };
}

const browserVideoTranscodes = new Map();

function transcodeToBrowserMp4(sourcePath, destinationPath) {
  if (browserVideoTranscodes.has(destinationPath)) {
    return browserVideoTranscodes.get(destinationPath);
  }
  const promise = new Promise((resolve) => {
    const tempPath = `${destinationPath}.${crypto.randomUUID()}.tmp.mp4`;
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
      tempPath,
    ], { windowsHide: true });
    ffmpeg.stderr.on('data', () => {});
    ffmpeg.stdout.on('data', () => {});
    ffmpeg.on('error', () => {
      fs.rmSync(tempPath, { force: true });
      resolve(false);
    });
    ffmpeg.on('close', (code) => {
      if (code === 0 && fs.existsSync(tempPath)) {
        try {
          fs.renameSync(tempPath, destinationPath);
          resolve(true);
          return;
        } catch {
          // Fall through to source fallback.
        }
      }
      fs.rmSync(tempPath, { force: true });
      resolve(false);
    });
  }).finally(() => {
    browserVideoTranscodes.delete(destinationPath);
  });
  browserVideoTranscodes.set(destinationPath, promise);
  return promise;
}

async function serveBrowserVideo(req, res, sourcePath, cacheKey) {
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    if (!res.headersSent) res.status(404).json({ error: 'Video file is unavailable.' });
    return;
  }
  let resolvedSource;
  try {
    resolvedSource = resolveStoredPath(sourcePath);
  } catch (error) {
    if (!res.headersSent) res.status(error.status || 403).json({ error: error.message });
    return;
  }
  const safeKey = String(cacheKey).replace(/[^A-Za-z0-9_-]/g, '_');
  const cachePath = path.join(previewDir, `${safeKey}-browser.mp4`);
  try {
    if (fs.existsSync(cachePath) &&
        fs.statSync(cachePath).mtimeMs >= fs.statSync(resolvedSource).mtimeMs) {
      return res.sendFile(cachePath);
    }
  } catch {
    // Re-transcode if cache stat fails.
  }
  try {
    const ok = await transcodeToBrowserMp4(resolvedSource, cachePath);
    if (!res.headersSent) return res.sendFile(ok ? cachePath : resolvedSource);
  } catch (error) {
    if (!res.headersSent) {
      res.status(error.status || 500).json({ error: error.message || 'Failed to stream video.' });
    }
  }
  return undefined;
}

const activeVideoJobs = new Set();

async function runVideoAnalysisJob(jobId, opts = {}, actor = {}) {
  if (activeVideoJobs.has(jobId)) {
    throw new Error('Video job is already running.');
  }
  activeVideoJobs.add(jobId);
  let stage = 'Preparing video analysis';
  let cameraMovementDetected = false;
  try {
    const job = db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(jobId);
    if (!job) throw new Error('Processing job not found.');
    if (!job.source_path || !fs.existsSync(job.source_path)) {
      throw new Error('The uploaded video file is missing from storage.');
    }
    const settings = getSystemSettings();
    const form = new FormData();
    const blob = await fs.openAsBlob(job.source_path, { type: videoMimeForName(job.source_name) });
    let uploadName = path.basename(job.source_name || 'video.mp4');
    if (!ALLOWED_VIDEO_EXTENSIONS.has(path.extname(uploadName).toLowerCase())) {
      uploadName += '.mp4';
    }
    form.append('video', blob, uploadName);
    form.append('confidence', String(opts.confidence ?? settings?.detection_confidence ?? 0.25));

    const refDistance = opts.referenceDistanceMetres ?? job.reference_distance_metres;
    if (refDistance != null && refDistance !== '') {
      form.append('referenceDistanceMetres', String(refDistance));
    }
    const rawPoints = opts.referencePoints ?? parseJsonValue(job.reference_points_json, null);
    if (rawPoints != null) {
      form.append('referencePoints', typeof rawPoints === 'string' ? rawPoints : JSON.stringify(rawPoints));
    }
    const validatedHomography = getValidatedHomographyForCamera(job.camera_id);
    if (validatedHomography) {
      form.append('validatedHomography', JSON.stringify(validatedHomography));
    }
    form.append('sessionId', `${job.job_code}-${Date.now()}`);
    const hfov = opts.hfovDeg
      ?? job.hfov_deg
      ?? (process.env.LANELENS_CAMERA_HFOV_DEG ? Number(process.env.LANELENS_CAMERA_HFOV_DEG) : null);
    if (hfov != null && Number.isFinite(Number(hfov))) {
      form.append('hfovDeg', String(hfov));
    }

    stage = 'Sending video to computer vision service';
    const response = await fetch(`${cvServiceUrl}/analyze-video`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let detail = text;
      try {
        const parsed = JSON.parse(text);
        detail = parsed.detail || parsed.error || text;
      } catch {
        // Keep raw text when not JSON.
      }
      throw new Error(detail || `Computer vision service returned status ${response.status}.`);
    }
    if (!response.body) {
      throw new Error('The CV service returned no analysis stream.');
    }

    let finalPayload = null;
    const handleMessage = (message) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'error') {
        throw new Error(message.detail || 'Computer vision video analysis failed.');
      }
      if (message.type === 'calibration') {
        const autoCal = message.autoCalibration || {};
        let previewPath = null;
        if (autoCal.previewFrame) {
          const base64 = String(autoCal.previewFrame).includes(',')
            ? String(autoCal.previewFrame).split(',', 2)[1]
            : String(autoCal.previewFrame);
          try {
            previewPath = path.join(previewDir, `job-${jobId}-calibration.jpg`);
            fs.writeFileSync(previewPath, Buffer.from(base64, 'base64'));
          } catch {
            previewPath = null;
          }
        }
        const userRefPoints = Array.isArray(autoCal.userReferencePoints) && autoCal.userReferencePoints.length >= 2
          ? JSON.stringify(autoCal.userReferencePoints.slice(0, 2))
          : null;
        db.prepare(`
          UPDATE processing_jobs
          SET stage = ?, auto_calibration_json = ?, calibration_status = ?,
              physical_scale_established = ?, speed_permitted = ?,
              reference_distance_metres = COALESCE(?, reference_distance_metres),
              reference_points_json = COALESCE(?, reference_points_json),
              hfov_deg = COALESCE(?, hfov_deg),
              preview_frame_path = COALESCE(?, preview_frame_path)
          WHERE id = ?
        `).run(
          'Road calibration estimated',
          JSON.stringify(cleanAutoCalibration(autoCal)),
          message.calibrationStatus || autoCal.status || null,
          (autoCal.physicalScaleEstablished || message.physicalScaleEstablished) ? 1 : 0,
          (autoCal.speedPermitted || message.speedPermitted) ? 1 : 0,
          autoCal.referenceDistanceMetres ?? null,
          userRefPoints,
          autoCal.hfovDeg ?? null,
          previewPath,
          jobId
        );
      } else if (message.type === 'progress') {
        cameraMovementDetected = cameraMovementDetected || Boolean(message.cameraMovementDetected);
        stage = message.stage || stage;
        const progressValue = Math.min(99, Math.max(0, Number(message.progress) || 0));
        db.prepare(`
          UPDATE processing_jobs
          SET progress = MAX(progress, MIN(99.0, ?)), stage = ?,
              vehicles_detected = ?, plates_recognized = ?,
              camera_movement_detected = ?
          WHERE id = ?
        `).run(
          progressValue,
          stage,
          Number(message.vehiclesDetected || 0),
          Number(message.platesRecognized || 0),
          cameraMovementDetected ? 1 : 0,
          jobId
        );
      } else if (message.type === 'final') {
        finalPayload = message;
      }
    };

    stage = 'Detecting, tracking and reading plates';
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
          try {
            handleMessage(JSON.parse(line));
          } catch (parseOrHandleError) {
            if (parseOrHandleError instanceof SyntaxError) {
              throw new Error(`Invalid CV stream event: ${parseOrHandleError.message}`);
            }
            throw parseOrHandleError;
          }
        }
        newline = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    const trailing = buffer.trim();
    if (trailing) {
      try {
        handleMessage(JSON.parse(trailing));
      } catch (parseOrHandleError) {
        if (parseOrHandleError instanceof SyntaxError) {
          throw new Error(`Invalid CV stream event: ${parseOrHandleError.message}`);
        }
        throw parseOrHandleError;
      }
    }

    if (!finalPayload) {
      throw new Error('The CV service did not return a final analysis summary.');
    }

    stage = 'Saving detections and violation candidates';
    const settingsAtSave = getSystemSettings();
    const ocrThreshold = Number(settingsAtSave?.ocr_confidence ?? 0.75);
    const defaultFine = Number(settingsAtSave?.default_fine_amount ?? 500);
    const speedPermittedFinal = Boolean(finalPayload.speedPermitted && !finalPayload.cameraMovementDetected);
    const physicalScale = Boolean(finalPayload.physicalScaleEstablished);
    const movementDetected = Boolean(finalPayload.cameraMovementDetected || cameraMovementDetected);
    cameraMovementDetected = movementDetected;
    const camera = job.camera_id
      ? db.prepare('SELECT * FROM cameras WHERE id = ?').get(job.camera_id)
      : null;
    const activeCal = job.camera_id
      ? db.prepare(`
          SELECT * FROM camera_calibrations
          WHERE camera_id = ? AND active = 1
          ORDER BY id DESC LIMIT 1
        `).get(job.camera_id)
      : null;
    const autoCalClean = cleanAutoCalibration(finalPayload.autoCalibration || parseJsonObj(job.auto_calibration_json));
    const createdViolationIds = [];

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM vehicle_detections WHERE job_id = ?').run(jobId);
      db.prepare(`
        DELETE FROM violations
        WHERE job_id = ? AND status NOT IN ('Approved', 'Rejected') AND challan_code IS NULL
      `).run(jobId);

      for (const vehicle of finalPayload.vehicles || []) {
        const ocr = vehicle.ocr || {};
        const aggregate = vehicle.plateAggregate || {};
        const plateStatus = vehicle.plateStatus || aggregate.status || ocr.status || 'UNREADABLE';
        const plateCandidate = normalizeRegistration(
          vehicle.registrationNumber || aggregate.registrationNumber || ocr.registrationNumber
        );
        const rawConfidence = Number(vehicle.plateConfidence ?? aggregate.confidence ?? ocr.confidence ?? 0);
        const plateConfidence = Number.isFinite(rawConfidence) ? rawConfidence : 0;
        const verifiedPlate = isIndianPlate(plateCandidate) &&
          plateConfidence >= ocrThreshold &&
          plateStatus === 'VERIFIED';
        const reviewablePlate = (verifiedPlate || isIndianPlate(plateCandidate)) ? plateCandidate : null;
        const vehicleCategory = normalizeVehicleCategory(vehicle.vehicleCategory);
        const measuredSpeed = vehicle.measuredSpeedKmh != null ? Number(vehicle.measuredSpeedKmh) : null;
        const reliableSpeed = Boolean(
          speedPermittedFinal &&
          vehicle.speedReliable &&
          measuredSpeed != null &&
          Number.isFinite(measuredSpeed)
        );
        const speedUnavailableReason = reliableSpeed
          ? null
          : (movementDetected
              ? 'CAMERA MOVEMENT DETECTED'
              : (vehicle.speedUnavailableReason || (!physicalScale
                  ? 'PHYSICAL SPEED CALIBRATION UNAVAILABLE'
                  : 'Insufficient stable tracked displacement for a reliable speed measurement.')));
        const timestampIso = vehicle.timestamp || isoNow();
        const vehiclePath = saveEvidenceImage(vehicle.vehicleCrop, 'vehicle');
        const platePath = saveEvidenceImage(ocr.plateCrop || aggregate.plateCrop, 'plate');
        const framePath = saveEvidenceImage(vehicle.evidenceFrame, 'frame') || vehiclePath;
        const consensusClean = stripPlateCrop(aggregate);

        const detectionId = insertRow('vehicle_detections', {
          job_id: jobId,
          tracking_id: Number(vehicle.trackingId),
          vehicle_category: vehicleCategory,
          confidence: Number(vehicle.confidence ?? 0),
          measured_speed_kmh: reliableSpeed ? measuredSpeed : null,
          speed_confidence: reliableSpeed ? (vehicle.speed?.confidence ?? null) : null,
          calibration_reliable: reliableSpeed ? 1 : 0,
          frame_number: vehicle.frameNumber ?? null,
          timestamp: timestampIso,
          bbox_json: vehicle.bbox ? JSON.stringify(vehicle.bbox) : null,
          vehicle_crop_path: vehiclePath,
          plate_crop_path: platePath,
          plate_registration_number: reviewablePlate,
          plate_confidence: plateConfidence,
          ocr_status: plateStatus,
          plate_bbox_json: (vehicle.plateBbox || ocr.plateBbox || aggregate.plateBbox)
            ? JSON.stringify(vehicle.plateBbox || ocr.plateBbox || aggregate.plateBbox)
            : null,
          ocr_engine: ocr.engine || aggregate.engine || null,
          evidence_frame_path: framePath,
          plate_raw_text: ocr.rawText || aggregate.rawText || null,
          plate_engine: ocr.engine || aggregate.engine || null,
          plate_sample_count: ocr.sampleCount ?? aggregate.sampleCount ?? null,
          speed_interval_seconds: vehicle.speedIntervalSeconds ?? vehicle.speed?.speedIntervalSeconds ?? null,
          speed_sample_count: vehicle.speedSampleCount ?? vehicle.speed?.speedSampleCount ?? null,
          speed_status: reliableSpeed ? 'AVAILABLE' : 'UNAVAILABLE',
          speed_unavailable_reason: speedUnavailableReason,
          frame_timestamp_seconds: vehicle.timestampSeconds ?? null,
          first_seen_seconds: vehicle.firstSeenSeconds ?? null,
          last_seen_seconds: vehicle.lastSeenSeconds ?? null,
        });

        if (!speedPermittedFinal || !reliableSpeed) continue;
        const limit = getApplicableLimit(camera, vehicleCategory, timestampIso);
        if (!limit || measuredSpeed <= limit.limitKmh) continue;

        const trackingEventKey = `video:${job.id}:${vehicle.trackingId}`;
        const duplicate = db.prepare(`
          SELECT id FROM violations
          WHERE (job_id = ? AND tracking_id = ?) OR tracking_event_key = ?
        `).get(jobId, Number(vehicle.trackingId), trackingEventKey);
        if (duplicate) continue;

        const ownerMatch = matchOwnerByRegistration(reviewablePlate);
        const snap = ownerSnapshot(ownerMatch);
        const fineRule = resolveFineRule(vehicleCategory, timestampIso);
        const fineAmount = fineRule?.amount ?? defaultFine;
        const violationStatus = verifiedPlate
          ? 'Pending Review'
          : (isIndianPlate(plateCandidate) ? 'Plate Verification Required' : 'NEEDS REVIEW');
        const violationCode = `VIOL-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const violationId = insertRow('violations', {
          violation_code: violationCode,
          job_id: jobId,
          camera_id: job.camera_id || null,
          road_segment_id: camera?.road_segment_id || null,
          detection_id: detectionId,
          tracking_id: Number(vehicle.trackingId),
          vehicle_category: vehicleCategory,
          registration_number: reviewablePlate,
          plate_confidence: plateConfidence,
          measured_speed_kmh: measuredSpeed,
          speed_confidence: vehicle.speed?.confidence ?? null,
          applicable_limit_kmh: limit.limitKmh,
          applicable_limit_effective_from: limit.effectiveFrom,
          excess_speed_kmh: measuredSpeed - limit.limitKmh,
          status: violationStatus,
          evidence_frame_path: framePath,
          evidence_video_path: job.source_path,
          vehicle_image_path: vehiclePath,
          plate_crop_path: platePath,
          applicable_limit_source: limit.source,
          captured_at: timestampIso,
          created_at: isoNow(),
          tracking_event_key: trackingEventKey,
          calibration_id: activeCal?.id || null,
          calibration_version: activeCal?.version || null,
          ocr_engine: ocr.engine || aggregate.engine || null,
          ocr_status: plateStatus,
          plate_consensus_json: consensusClean && Object.keys(consensusClean).length
            ? JSON.stringify(consensusClean)
            : null,
          owner_registration_id: ownerMatch.registrationId,
          owner_match_status: ownerMatch.status,
          fine_rule_id: fineRule?.id || null,
          fine_amount: fineAmount,
          liability_status: fineRule ? 'RULE AVAILABLE' : 'DEFAULT FINE',
          record_type: 'INTERNAL VIOLATION RECORD',
          violation_reason: `Overspeed: measured ${Number(measuredSpeed.toFixed(1))} km/h against ${limit.limitKmh} km/h limit`,
          processing_status: 'PENDING REVIEW',
          record_label: RECORD_LABEL,
          owner_name: snap.ownerName,
          owner_mobile_masked: snap.ownerMobileMasked,
          speed_interval_seconds: vehicle.speedIntervalSeconds ?? vehicle.speed?.speedIntervalSeconds ?? null,
          speed_sample_count: vehicle.speedSampleCount ?? vehicle.speed?.speedSampleCount ?? null,
          evidence_video_start_seconds: vehicle.timestampSeconds ?? null,
          auto_calibration_json: autoCalClean ? JSON.stringify(autoCalClean) : null,
        });
        createdViolationIds.push(violationId);
      }

      const finalVideo = finalPayload.video || {};
      const speedUnavailableSummary = speedPermittedFinal
        ? null
        : (movementDetected ? 'CAMERA MOVEMENT DETECTED'
          : finalVideo.timingValid === false ? 'VIDEO TIMESTAMPS UNRELIABLE'
          : 'PHYSICAL SPEED CALIBRATION UNAVAILABLE');
      const userRefPoints = Array.isArray(finalPayload.autoCalibration?.userReferencePoints) &&
        finalPayload.autoCalibration.userReferencePoints.length >= 2
        ? JSON.stringify(finalPayload.autoCalibration.userReferencePoints.slice(0, 2))
        : null;
      db.prepare(`
        UPDATE processing_jobs
        SET status = 'Completed', progress = 100, stage = 'Completed',
            completed_at = ?, error_message = NULL,
            vehicles_detected = ?, plates_recognized = ?,
            speed_measurements_count = ?, violation_candidates = ?,
            camera_movement_detected = ?, duration_seconds = ?, fps = ?,
            frame_width = ?, frame_height = ?, calibration_status = ?,
            physical_scale_established = ?, speed_permitted = ?,
            auto_calibration_json = COALESCE(?, auto_calibration_json),
            reference_points_json = COALESCE(?, reference_points_json),
            result_summary_json = ?
        WHERE id = ?
      `).run(
        isoNow(),
        Number(finalPayload.vehiclesDetected ?? (finalPayload.vehicles || []).length),
        Number(finalPayload.platesRecognized || 0),
        Number(finalPayload.speedMeasurements || 0),
        createdViolationIds.length,
        movementDetected ? 1 : 0,
        finalVideo.durationSeconds ?? null,
        finalVideo.fps ?? null,
        finalVideo.width ?? null,
        finalVideo.height ?? null,
        finalPayload.calibrationStatus || autoCalClean?.status || null,
        physicalScale ? 1 : 0,
        speedPermittedFinal ? 1 : 0,
        autoCalClean ? JSON.stringify(autoCalClean) : null,
        userRefPoints,
        JSON.stringify({
          speedUnavailableReason: speedUnavailableSummary,
          limitations: finalPayload.limitations || [],
          cameraMovementDetected: movementDetected,
          physicalScaleEstablished: physicalScale,
          speedPermitted: speedPermittedFinal,
          video: finalVideo,
          calibrationMethod: autoCalClean?.method || null,
          confidence: autoCalClean?.confidence ?? null,
          vanishingPoint: autoCalClean?.vanishingPoint || null,
        }),
        jobId
      );
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* already closed */ }
      throw error;
    }

    audit(
      { user: actor?.user || null, ip: actor?.ip || null },
      'VIDEO_JOB_PROCESSED',
      'processing_job',
      jobId,
      {
        vehicles: Number(finalPayload.vehiclesDetected || 0),
        violations: createdViolationIds.length,
        speedPermitted: speedPermittedFinal,
      }
    );
  } catch (error) {
    try {
      const row = db.prepare('SELECT progress FROM processing_jobs WHERE id = ?').get(jobId);
      const previous = Number(row?.progress ?? 0);
      const safeProgress = Number.isFinite(previous) ? Math.min(99, Math.max(0, previous)) : 0;
      const causeCode = error?.cause?.code || null;
      const message = error?.name === 'TimeoutError'
        ? 'Video analysis timed out at the computer vision service.'
        : (error?.message || 'Video analysis failed.');
      db.prepare(`
        UPDATE processing_jobs
        SET status = 'Failed', stage = 'Failed', progress = ?,
            error_message = ?, completed_at = ?
        WHERE id = ?
      `).run(
        safeProgress,
        causeCode ? `${message} (${causeCode})` : message,
        isoNow(),
        jobId
      );
    } catch (dbError) {
      console.error('Failed to record video job failure:', dbError.message);
    }
  } finally {
    activeVideoJobs.delete(jobId);
  }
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

function settingsResponse(row) {
  return {
    defaultSpeedLimitKmh: Number(row?.default_speed_limit_kmh ?? 60),
    defaultLimitSource: row?.default_limit_source || 'Default speed limit (60 km/h)',
    defaultLimitEffectiveFrom: row?.default_limit_effective_from || '2026-01-01',
    defaultFineAmount: Number(row?.default_fine_amount ?? 500),
    detectionConfidence: Number(row?.detection_confidence ?? 0.25),
    ocrConfidence: Number(row?.ocr_confidence ?? 0.75),
  };
}

router.get('/settings', (_req, res) => {
  res.json({ settings: settingsResponse(getSystemSettings()) });
});

router.put('/settings', requireRole('admin'), (req, res) => {
  try {
    const current = getSystemSettings();
    const body = req.body || {};
    const defaultSpeedLimit = Object.prototype.hasOwnProperty.call(body, 'defaultSpeedLimitKmh')
      ? requirePositiveNumber(body.defaultSpeedLimitKmh, 'Default speed limit')
      : Number(current.default_speed_limit_kmh ?? 60);

    let defaultFine = Number(current.default_fine_amount ?? 500);
    if (Object.prototype.hasOwnProperty.call(body, 'defaultFineAmount')) {
      const rawFine = body.defaultFineAmount;
      const parsedFine = rawFine === null || rawFine === '' ? NaN : Number(rawFine);
      if (!Number.isFinite(parsedFine) || parsedFine < 0) {
        return res.status(400).json({ error: 'Default fine amount must be zero or a positive number.' });
      }
      defaultFine = parsedFine;
    }

    const suppliedSource = typeof body.defaultLimitSource === 'string'
      ? body.defaultLimitSource.trim()
      : '';
    const currentSource = current.default_limit_source && current.default_limit_source !== 'QA test limit'
      ? current.default_limit_source
      : '';
    const defaultLimitSource = suppliedSource || currentSource || 'Configured speed limit';
    const suppliedEffective = typeof body.defaultLimitEffectiveFrom === 'string'
      ? body.defaultLimitEffectiveFrom.trim()
      : '';
    const defaultLimitEffectiveFrom = suppliedEffective || current.default_limit_effective_from || '2026-01-01';
    if (!Number.isFinite(Date.parse(defaultLimitEffectiveFrom))) {
      return res.status(400).json({ error: 'Default limit effective date must be valid.' });
    }
    const detectionConfidence = body.detectionConfidence == null
      ? current.detection_confidence
      : Number(body.detectionConfidence);
    const ocrConfidence = body.ocrConfidence == null
      ? current.ocr_confidence
      : Number(body.ocrConfidence);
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
          default_fine_amount = ?,
          detection_confidence = ?,
          ocr_confidence = ?,
          updated_at = ?
      WHERE id = 1
    `).run(
      defaultSpeedLimit,
      defaultLimitSource,
      defaultLimitEffectiveFrom,
      defaultFine,
      detectionConfidence,
      ocrConfidence,
      isoNow()
    );
    res.json({ settings: settingsResponse(getSystemSettings()) });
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
  if (process.env.LANELENS_ENABLE_NETWORK_CAMERAS !== 'true') return res.status(503).json({ error: 'Network cameras are disabled.' });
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
  req.on('close', () => {
    if (!ffmpeg.killed) ffmpeg.kill();
  });
});

async function handleLiveAutoDetect(req, res, image) {
  const rawCameraId = req.body?.cameraId;
  const cameraId = rawCameraId === '' || rawCameraId == null ? null : Number(rawCameraId);
  if (cameraId !== null && (!Number.isInteger(cameraId) || cameraId <= 0)) {
    return res.status(400).json({ error: 'Invalid camera ID.' });
  }
  const camera = cameraId == null
    ? null
    : db.prepare('SELECT * FROM cameras WHERE id = ?').get(cameraId);
  if (cameraId != null && !camera) {
    return res.status(404).json({ error: 'Camera not found.' });
  }
  let referenceOptions;
  try {
    referenceOptions = normalizeReferenceOptions({
      referenceDistanceMetres: req.body?.referenceDistanceMetres,
      referencePoints: req.body?.referencePoints,
      hfovDeg: req.body?.hfovDeg,
    });
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }
  const sessionId = typeof req.body?.sessionId === 'string' && req.body.sessionId.trim()
    ? req.body.sessionId.trim().slice(0, 100)
    : crypto.randomUUID();
  const cameraLabel = typeof req.body?.cameraLabel === 'string' && req.body.cameraLabel.trim()
    ? req.body.cameraLabel.trim().slice(0, 200)
    : 'Browser webcam';
  const confidence = Number(req.body?.confidence ?? getSystemSettings()?.detection_confidence ?? 0.25);
  const settings = getSystemSettings();
  const validatedHomography = getValidatedHomographyForCamera(cameraId) || req.body?.validatedHomography || null;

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
        autoCalibrate: true,
        referenceDistanceMetres: referenceOptions.referenceDistanceMetres,
        referencePoints: referenceOptions.referencePoints,
        validatedHomography,
        hfovDeg: referenceOptions.hfovDeg,
      }),
      signal: AbortSignal.timeout(90000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      return res.status(response.status).json({
        error: payload.detail || payload.error || 'Frame processing failed.',
      });
    }

    const cameraMotionStatus = payload.cameraMotionStatus || payload.cameraMotion?.status || 'INSUFFICIENT DATA';
    const cameraMotionStable = cameraMotionStatus === 'STABLE';
    const cameraMovementDetected = Boolean(
      payload.cameraMovementDetected || cameraMotionStatus === 'MOVEMENT DETECTED'
    );
    const physicalScaleEstablished = Boolean(payload.physicalScaleEstablished);
    const speedPermitted = Boolean(payload.speedPermitted !== false && physicalScaleEstablished && !cameraMovementDetected);
    const speedChallanEnabled = Boolean(
      physicalScaleEstablished &&
      payload.speedPermitted !== false &&
      cameraMotionStable &&
      !cameraMovementDetected
    );
    const calibrationStatus = cameraMovementDetected
      ? 'CAMERA MOVEMENT DETECTED'
      : (payload.calibrationStatus || (physicalScaleEstablished ? 'CALIBRATED' : 'PHYSICAL SPEED CALIBRATION UNAVAILABLE'));
    const now = isoNow();
    const applicableLimit = getApplicableLimit(camera, payload.detections?.[0]?.vehicleCategory || 'Car', now);
    const speedByTrackingId = new Map(
      (payload.speedMeasurements || [])
        .filter((item) => item && item.reliable && Number.isFinite(Number(item.speedKmh)))
        .map((item) => [Number(item.trackingId), item])
    );
    const autoCalClean = cleanAutoCalibration(payload.autoCalibration);
    const speedUnavailableOverall = cameraMovementDetected
      ? 'CAMERA MOVEMENT DETECTED'
      : (!physicalScaleEstablished ? 'PHYSICAL SPEED CALIBRATION UNAVAILABLE' : null);

    let sharedFramePath = null;
    let violationCreated = false;
    const createdViolations = [];
    const detectionsForResponse = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const detection of payload.detections || []) {
        const rawMeasurement = speedByTrackingId.get(Number(detection.trackingId)) ||
          (detection.speed?.reliable ? detection.speed : null);
        const useSpeed = Boolean(
          speedChallanEnabled &&
          rawMeasurement &&
          Number.isFinite(Number(rawMeasurement.speedKmh ?? detection.measuredSpeedKmh))
        );
        const speedValue = useSpeed ? Number(rawMeasurement.speedKmh ?? detection.measuredSpeedKmh) : null;
        const ocr = detection.ocr || {};
        const aggregate = detection.plateAggregate || {};
        const plateStatus = aggregate.status || detection.plateStatus || ocr.status || 'UNREADABLE';
        const plateCandidate = normalizeRegistration(
          aggregate.registrationNumber || ocr.registrationNumber || detection.registrationNumber
        );
        const rawPlateConf = Number(aggregate.confidence ?? ocr.confidence ?? detection.plateConfidence ?? 0);
        const plateConfidence = Number.isFinite(rawPlateConf) ? rawPlateConf : 0;
        const ocrThreshold = Number(settings?.ocr_confidence ?? 0.75);
        const verifiedPlate = isIndianPlate(plateCandidate) &&
          plateConfidence >= ocrThreshold &&
          plateStatus === 'VERIFIED';
        const reviewablePlate = (verifiedPlate || isIndianPlate(plateCandidate)) ? plateCandidate : null;
        const ownerMatch = matchOwnerByRegistration(reviewablePlate);
        const snap = ownerSnapshot(ownerMatch);
        const vehicleCategory = normalizeVehicleCategory(detection.vehicleCategory);
        const platePath = saveEvidenceImage(ocr.plateCrop || aggregate.plateCrop, 'plate');
        const consensusClean = stripPlateCrop(aggregate);
        const speedReason = speedValue != null
          ? null
          : (speedUnavailableOverall || detection.speedUnavailableReason || 'Insufficient valid tracked displacement for a reliable speed.');
        const detectionConfidence = Number(detection.confidence ?? 0);

        const detectionEntry = {
          trackingId: detection.trackingId,
          vehicleCategory,
          confidence: detectionConfidence,
          bbox: detection.bbox || null,
          vehicleCrop: detection.vehicleCrop || null,
          plateCrop: ocr.plateCrop || aggregate.plateCrop || null,
          registrationNumber: reviewablePlate,
          plateStatus,
          plateConfidence,
          measuredSpeedKmh: speedValue,
          speedReliable: speedValue != null,
          speedUnavailableReason: speedReason,
          ocr: { ...ocr, plateCrop: undefined },
          liveDetectionId: null,
          violationId: null,
        };
        detectionsForResponse.push(detectionEntry);

        const liveDetectionId = insertRow('live_detections', {
          camera_id: cameraId,
          camera_label: cameraLabel,
          tracking_id: detection.trackingId ?? null,
          vehicle_category: vehicleCategory,
          confidence: detectionConfidence,
          frame_width: payload.frameWidth ?? null,
          frame_height: payload.frameHeight ?? null,
          bbox_json: detection.bbox ? JSON.stringify(detection.bbox) : null,
          measured_speed_kmh: speedValue,
          speed_confidence: speedValue != null ? (rawMeasurement?.confidence ?? null) : null,
          calibration_reliable: speedValue != null ? 1 : 0,
          camera_session_id: sessionId,
          calibration_version: speedChallanEnabled ? (payload.calibrationVersion || null) : null,
          timestamp: now,
          plate_registration_number: reviewablePlate,
          plate_confidence: plateConfidence,
          plate_crop_path: platePath,
          plate_bbox_json: (ocr.plateBbox || aggregate.plateBbox) ? JSON.stringify(ocr.plateBbox || aggregate.plateBbox) : null,
          ocr_status: plateStatus,
          ocr_engine: ocr.engine || aggregate.engine || null,
          plate_consensus_json: consensusClean && Object.keys(consensusClean).length
            ? JSON.stringify(consensusClean)
            : null,
          tracking_confidence: detection.trackingConfidence ?? detectionConfidence,
          speed_unavailable_reason: speedReason,
        });

        detectionsForResponse[detectionsForResponse.length - 1].liveDetectionId = liveDetectionId;

        insertRow('plate_readings', {
          live_detection_id: liveDetectionId,
          registration_number: reviewablePlate,
          confidence: plateConfidence,
          ocr_status: plateStatus,
          ocr_engine: ocr.engine || aggregate.engine || null,
          plate_bbox_json: (ocr.plateBbox || aggregate.plateBbox) ? JSON.stringify(ocr.plateBbox || aggregate.plateBbox) : null,
          plate_crop_path: platePath,
          frame_number: detection.frameNumber ?? null,
          timestamp: now,
          created_at: now,
        });

        if (!speedChallanEnabled || speedValue == null || speedValue <= applicableLimit.limitKmh) continue;
        const trackingEventKey = `live:${cameraId ?? 'browser'}:${sessionId}:${detection.trackingId}`;
        if (db.prepare('SELECT id FROM violations WHERE tracking_event_key = ?').get(trackingEventKey)) continue;

        const fineRule = resolveFineRule(vehicleCategory, now);
        const fineAmount = fineRule?.amount ?? defaultFineAmount();
        if (!sharedFramePath) sharedFramePath = saveEvidenceImage(image, 'frame');
        const vehiclePath = saveEvidenceImage(detection.vehicleCrop, 'vehicle');
        const violationCode = `VIOL-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const violationStatus = verifiedPlate
          ? 'Pending Review'
          : (isIndianPlate(plateCandidate) ? 'Plate Verification Required' : 'NEEDS REVIEW');
        const violationId = insertRow('violations', {
          violation_code: violationCode,
          camera_id: cameraId,
          road_segment_id: camera?.road_segment_id || null,
          tracking_id: detection.trackingId != null ? Number(detection.trackingId) : null,
          vehicle_category: vehicleCategory,
          registration_number: reviewablePlate,
          plate_confidence: plateConfidence,
          measured_speed_kmh: speedValue,
          speed_confidence: rawMeasurement?.confidence ?? null,
          applicable_limit_kmh: applicableLimit.limitKmh,
          applicable_limit_effective_from: applicableLimit.effectiveFrom,
          excess_speed_kmh: speedValue - applicableLimit.limitKmh,
          status: violationStatus,
          evidence_frame_path: sharedFramePath,
          evidence_video_path: null,
          vehicle_image_path: vehiclePath,
          plate_crop_path: platePath,
          applicable_limit_source: applicableLimit.source,
          captured_at: now,
          created_at: now,
          tracking_event_key: trackingEventKey,
          calibration_id: null,
          calibration_version: null,
          ocr_engine: ocr.engine || aggregate.engine || null,
          ocr_status: plateStatus,
          plate_consensus_json: consensusClean && Object.keys(consensusClean).length
            ? JSON.stringify(consensusClean)
            : null,
          owner_registration_id: ownerMatch.registrationId,
          owner_match_status: ownerMatch.status,
          fine_rule_id: fineRule?.id || null,
          fine_amount: fineAmount,
          liability_status: fineRule ? 'RULE AVAILABLE' : 'DEFAULT FINE',
          record_type: 'INTERNAL VIOLATION RECORD',
          violation_reason: `Overspeed: measured ${Number(speedValue.toFixed(1))} km/h against ${applicableLimit.limitKmh} km/h limit`,
          processing_status: 'PENDING REVIEW',
          record_label: RECORD_LABEL,
          owner_name: snap.ownerName,
          owner_mobile_masked: snap.ownerMobileMasked,
          auto_calibration_json: autoCalClean ? JSON.stringify(autoCalClean) : null,
        });
        createdViolations.push({
          id: violationId,
          code: violationCode,
          registrationNumber: reviewablePlate,
        });
        detectionEntry.violationId = violationId;
        violationCreated = true;
      }
      db.exec('COMMIT');
      for (const item of createdViolations) {
        audit(req, 'VIOLATION_CREATED', 'violation', item.id, {
          code: item.code,
          registrationNumber: item.registrationNumber,
        });
      }
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* already closed */ }
      throw error;
    }

    return res.json({
      ...payload,
      detections: detectionsForResponse,
      calibrationStatus,
      speedChallanEnabled,
      speedPermitted,
      physicalScaleEstablished,
      cameraMovementDetected,
      cameraMotionStatus,
      cameraMotion: payload.cameraMotion || null,
      speedUnavailableReason: speedUnavailableOverall,
      applicableLimit,
      violationCreated,
      createdViolations,
    });
  } catch (error) {
    if (error.name === 'TimeoutError') {
      return res.status(504).json({ error: 'Frame processing timed out.' });
    }
    return res.status(error.status || 503).json({
      error: error.status ? error.message : `Computer vision service unavailable: ${error.message}`,
    });
  }
}

router.post('/live/detect', requireRole('operator'), async (req, res) => {
  const image = typeof req.body?.image === 'string' ? req.body.image : '';
  if (!image) {
    return res.status(400).json({ error: 'An image frame is required.' });
  }
  if (req.body?.autoCalibrate === true) {
    return handleLiveAutoDetect(req, res, image);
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
          : parsedTestResult?.passed !== true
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
          measurement?.speedKmh ?? null,
          measurement?.confidence ?? null,
          measurement ? 1 : 0,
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
    db.prepare(`
      UPDATE camera_calibrations
      SET test_result_json = ?
      WHERE camera_id = ? AND version = ? AND active = 1
    `).run(JSON.stringify(payload), id, active.version);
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
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
  const offset = (page - 1) * limit;
  const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const params = [];
  let where = ' WHERE 1 = 1';
  if (status === 'open') {
    where += " AND v.status IN ('Pending Review', 'Plate Verification Required', 'NEEDS REVIEW')";
  } else if (status === 'NEEDS REVIEW') {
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

  const challanStmt = db.prepare('SELECT * FROM challans WHERE violation_id = ?');
  const formatted = violations.map((violation) => {
    const verified = violation.owner_match_status === 'MATCHED VERIFIED';
    const evidenceLinks = {
      vehicle: violation.vehicle_image_path
        ? createSignedAssetUrl(req, `/api/evidence/${violation.id}/vehicle`, 900)
        : null,
      frame: (violation.evidence_frame_path || violation.vehicle_image_path)
        ? createSignedAssetUrl(req, `/api/evidence/${violation.id}/frame`, 900)
        : null,
      plate: violation.plate_crop_path
        ? createSignedAssetUrl(req, `/api/evidence/${violation.id}/plate`, 900)
        : null,
      video: (violation.evidence_video_path || violation.job_id)
        ? createSignedAssetUrl(req, `/api/evidence/${violation.id}/video`, 900)
        : null,
    };
    const challanRow = challanStmt.get(violation.id) || null;
    const challan = challanRow
      ? { ...formatChallan(challanRow), evidenceLinks }
      : null;
    return {
      ...violation,
      recordLabel: violation.record_label || RECORD_LABEL,
      recordType: violation.record_type,
      measuredSpeedKmh: violation.measured_speed_kmh,
      applicableLimitKmh: violation.applicable_limit_kmh,
      excessSpeedKmh: violation.excess_speed_kmh,
      ownerMatchStatus: violation.owner_match_status,
      ownerName: verified ? (violation.owner_name || null) : null,
      ownerMobileMasked: verified ? (violation.owner_mobile_masked || null) : null,
      challan,
      evidenceLinks,
    };
  });

  res.json({
    violations: formatted,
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
  const normalizedReg = typeof req.body?.registrationNumber === 'string'
    ? normalizeRegistration(req.body.registrationNumber)
    : '';
  const registrationNumber = normalizedReg || null;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : null;
  if (!['Approved', 'Rejected', 'Plate Verification Required'].includes(decision)) {
    return res.status(400).json({ error: 'Invalid review decision.' });
  }
  let suppliedFine = null;
  if (req.body?.fineAmount !== undefined && req.body?.fineAmount !== null && req.body?.fineAmount !== '') {
    suppliedFine = Number(req.body.fineAmount);
    if (!Number.isFinite(suppliedFine) || suppliedFine < 0) {
      return res.status(400).json({ error: 'Fine amount must be a number greater than or equal to zero.' });
    }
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
      const existingChallan = db.prepare('SELECT * FROM challans WHERE violation_id = ?').get(id) || null;
      return res.json({
        violation: existing,
        challan: formatChallan(existingChallan),
        challanId: existing.status === 'Approved'
          ? (existing.challan_code || existingChallan?.reference || null)
          : null,
        recordType: 'INTERNAL VIOLATION RECORD',
        recordLabel: RECORD_LABEL,
        message: `Violation is already ${existing.status}.`,
      });
    }

    const reviewedAt = isoNow();
    if (decision === 'Plate Verification Required') {
      const targetReg = registrationNumber || existing.registration_number;
      const correctedMatch = matchOwnerByRegistration(targetReg);
      const snap = ownerSnapshot(correctedMatch);
      db.prepare(`
        UPDATE violations
        SET status = 'Plate Verification Required',
            registration_number = ?,
            review_notes = ?,
            processing_status = 'NEEDS PLATE REVIEW',
            owner_registration_id = ?,
            owner_match_status = ?,
            owner_name = ?,
            owner_mobile_masked = ?,
            record_label = ?
        WHERE id = ?
      `).run(
        targetReg || null,
        reason,
        correctedMatch.registrationId,
        registrationNumber ? correctedMatch.status : (targetReg ? correctedMatch.status : 'UNMATCHED'),
        snap.ownerName,
        snap.ownerMobileMasked,
        RECORD_LABEL,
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
            processing_status = 'REJECTED',
            record_label = ?
        WHERE id = ?
      `).run(
        registrationNumber || existing.registration_number || null,
        reason,
        reviewedAt,
        RECORD_LABEL,
        id
      );
    } else {
      if (!registrationNumber || !isIndianPlate(registrationNumber)) {
        db.exec('ROLLBACK');
        return res.status(400).json({
          error: 'Enter a valid Indian registration number before approval.',
        });
      }
      if (existing.measured_speed_kmh == null || existing.applicable_limit_kmh == null) {
        db.exec('ROLLBACK');
        return res.status(400).json({
          error: 'The violation lacks a calibrated speed measurement or configured speed limit.',
        });
      }
      const excess = existing.excess_speed_kmh != null
        ? Number(existing.excess_speed_kmh)
        : Number(existing.measured_speed_kmh) - Number(existing.applicable_limit_kmh);
      if (!Number.isFinite(excess)) {
        db.exec('ROLLBACK');
        return res.status(400).json({
          error: 'The violation excess speed could not be determined.',
        });
      }
      const fineRule = existing.fine_rule_id
        ? db.prepare('SELECT * FROM fine_rules WHERE id = ?').get(existing.fine_rule_id)
        : resolveFineRule(existing.vehicle_category, existing.captured_at || isoNow());
      const finalFine = fineRule?.amount != null
        ? Number(fineRule.amount)
        : (suppliedFine != null
            ? suppliedFine
            : (existing.fine_amount != null ? Number(existing.fine_amount) : defaultFineAmount()));
      const reference = existing.challan_code ||
        `IRV-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      const correctedMatch = matchOwnerByRegistration(registrationNumber);
      const snap = ownerSnapshot(correctedMatch);
      const currency = fineRule?.currency || 'INR';

      db.prepare(`
        UPDATE violations
        SET status = 'Approved',
            registration_number = ?,
            review_notes = ?,
            reviewed_at = ?,
            challan_code = ?,
            fine_rule_id = ?,
            fine_amount = ?,
            excess_speed_kmh = ?,
            record_type = 'INTERNAL VIOLATION RECORD',
            record_label = ?,
            processing_status = 'ACCEPTED',
            liability_status = ?,
            owner_registration_id = ?,
            owner_match_status = ?,
            owner_name = ?,
            owner_mobile_masked = ?
        WHERE id = ?
      `).run(
        registrationNumber,
        reason,
        reviewedAt,
        reference,
        fineRule?.id || null,
        finalFine,
        excess,
        RECORD_LABEL,
        fineRule?.amount != null ? 'RULE AVAILABLE' : 'DEFAULT FINE',
        correctedMatch.registrationId,
        correctedMatch.status,
        snap.ownerName,
        snap.ownerMobileMasked,
        id
      );
      if (!db.prepare('SELECT id FROM challans WHERE violation_id = ?').get(id)) {
        insertRow('challans', {
          violation_id: id,
          reference,
          record_type: 'INTERNAL VIOLATION RECORD',
          record_label: RECORD_LABEL,
          authority: 'INTERNAL REVIEW WORKFLOW',
          fine_rule_id: fineRule?.id || null,
          fine_amount: finalFine,
          currency,
          status: 'RECORDED',
          issued_at: reviewedAt,
          created_at: reviewedAt,
          registration_number: registrationNumber,
          vehicle_category: existing.vehicle_category,
          measured_speed_kmh: existing.measured_speed_kmh,
          limit_kmh: existing.applicable_limit_kmh,
          violation_reason: existing.violation_reason,
          captured_at: existing.captured_at,
          owner_name: snap.ownerName,
          owner_mobile_masked: snap.ownerMobileMasked,
          vehicle_image_path: existing.vehicle_image_path,
          plate_crop_path: existing.plate_crop_path,
          evidence_frame_path: existing.evidence_frame_path,
          evidence_video_path: existing.evidence_video_path,
          evidence_video_start_seconds: existing.evidence_video_start_seconds,
          review_notes: reason,
        });
      }
    }

    db.exec('COMMIT');
    const updated = db.prepare('SELECT * FROM violations WHERE id = ?').get(id);
    const challanRow = db.prepare('SELECT * FROM challans WHERE violation_id = ?').get(id) || null;
    audit(req, `VIOLATION_${decision.toUpperCase()}`, 'violation', id, {
      code: updated.violation_code,
      reference: updated.challan_code,
      reason,
      registrationNumber: updated.registration_number,
    });
    const challanId = decision === 'Approved' ? (updated.challan_code || null) : null;
    const result = res.json({
      violation: updated,
      challan: decision === 'Rejected' ? null : formatChallan(challanRow),
      challanId,
      recordType: 'INTERNAL VIOLATION RECORD',
      recordLabel: RECORD_LABEL,
      message: decision === 'Approved'
        ? `Violation accepted. INTERNAL VIOLATION RECORD ${updated.challan_code} recorded.`
        : `Violation marked ${decision}.`,
    });

    if (decision === 'Approved' && updated.owner_match_status === 'MATCHED VERIFIED') {
      const sp = smsProviderStatus();
      if (sp.enabled && ['webhook', 'twilio'].includes(sp.provider)) {
        const actorUser = req.user ? { ...req.user } : null;
        const actorIp = req.ip;
        setImmediate(() => {
          notifyVerifiedOwner(id, { user: actorUser, ip: actorIp, headers: {} })
            .catch(() => {});
        });
      }
    }
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Transaction is already closed.
    }
    res.status(error.status || 500).json({ error: error.message || 'Failed to update violation.' });
  }
});

router.get('/evidence/:id/:kind', async (req, res) => {
  const id = Number(req.params.id);
  const kind = req.params.kind;
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid violation ID.' });
  }
  const violation = db.prepare('SELECT * FROM violations WHERE id = ?').get(id);
  if (!violation) {
    return res.status(404).json({ error: 'Violation not found.' });
  }
  if (kind === 'video') {
    let videoPath = violation.evidence_video_path && fs.existsSync(violation.evidence_video_path)
      ? violation.evidence_video_path
      : null;
    if (!videoPath && violation.job_id) {
      const job = db.prepare('SELECT source_path FROM processing_jobs WHERE id = ?').get(violation.job_id);
      if (job?.source_path && fs.existsSync(job.source_path)) {
        videoPath = job.source_path;
      }
    }
    if (!videoPath) {
      return res.status(404).json({ error: 'Evidence video is unavailable.' });
    }
    return serveBrowserVideo(req, res, videoPath, `violation-${id}`);
  }
  const filePath = {
    vehicle: violation.vehicle_image_path || violation.evidence_frame_path,
    frame: violation.evidence_frame_path || violation.vehicle_image_path,
    plate: violation.plate_crop_path,
  }[kind];
  if (kind !== 'vehicle' && kind !== 'frame' && kind !== 'plate') {
    return res.status(400).json({ error: 'Invalid evidence type.' });
  }
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Evidence file is unavailable.' });
  }
  try {
    return res.sendFile(resolveStoredPath(filePath));
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }
});

function formatDetectionForResponse(req, detection, violationByTrackingId) {
  const linked = violationByTrackingId.get(Number(detection.tracking_id)) || null;
  const framePath = detection.evidence_frame_path || detection.vehicle_crop_path;
  return {
    ...detection,
    evidenceLinks: {
      vehicle: detection.vehicle_crop_path
        ? createSignedAssetUrl(req, `/api/detection-evidence/${detection.id}/vehicle`, 900)
        : null,
      frame: framePath
        ? createSignedAssetUrl(req, `/api/detection-evidence/${detection.id}/frame`, 900)
        : null,
      plate: detection.plate_crop_path
        ? createSignedAssetUrl(req, `/api/detection-evidence/${detection.id}/plate`, 900)
        : null,
    },
    registrationNumber: detection.plate_registration_number,
    plateStatus: detection.ocr_status,
    measuredSpeedKmh: detection.measured_speed_kmh,
    speedReliable: Boolean(detection.calibration_reliable && detection.measured_speed_kmh != null),
    speedUnavailableReason: detection.speed_unavailable_reason,
    violationId: linked ? linked.id : null,
    violationStatus: linked ? linked.status : null,
  };
}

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
  const jobViolations = db.prepare(`
    SELECT id, tracking_id, status FROM violations WHERE job_id = ?
  `).all(id);
  const violationByTrackingId = new Map(
    jobViolations
      .filter((item) => item.tracking_id != null)
      .map((item) => [Number(item.tracking_id), item])
  );
  res.json({
    job: formatJob(req, job),
    detections: detections.map((d) => formatDetectionForResponse(req, d, violationByTrackingId)),
  });
});

router.get('/processing/jobs/:id/video', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid processing job ID.' });
  }
  const job = db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(id);
  if (!job) return res.status(404).json({ error: 'Processing job not found.' });
  const kind = req.query.kind === 'processed' && job.output_path ? 'processed' : 'original';
  const filePath = kind === 'processed' ? job.output_path : job.source_path;
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: `${kind === 'processed' ? 'Processed' : 'Original'} video is unavailable.` });
  }
  return serveBrowserVideo(req, res, filePath, `job-${job.id}-${kind}`);
});

router.get('/processing/jobs/:id/preview', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid processing job ID.' });
  }
  const job = db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(id);
  if (!job) return res.status(404).json({ error: 'Processing job not found.' });
  if (!job.preview_frame_path || !fs.existsSync(job.preview_frame_path)) {
    return res.status(404).json({ error: 'Calibration preview frame is unavailable.' });
  }
  try {
    return res.sendFile(resolveStoredPath(job.preview_frame_path));
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }
});

router.get('/processing/jobs', (req, res) => {
  const jobs = db.prepare(`
    SELECT * FROM processing_jobs
    ORDER BY id DESC
    LIMIT 50
  `).all();
  res.json({ jobs: jobs.map((row) => formatJob(req, row)) });
});

router.get('/processing/jobs/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid processing job ID.' });
  }
  const job = db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(id);
  if (!job) return res.status(404).json({ error: 'Processing job not found.' });
  const violations = db.prepare(`
    SELECT id, tracking_id, registration_number, measured_speed_kmh,
           applicable_limit_kmh, excess_speed_kmh, status, vehicle_category
    FROM violations WHERE job_id = ? ORDER BY id DESC
  `).all(id);
  res.json({
    job: formatJob(req, job),
    violationCount: violations.length,
    violations: violations.map((row) => ({
      ...row,
      trackingId: row.tracking_id,
      registrationNumber: row.registration_number,
      measuredSpeedKmh: row.measured_speed_kmh,
      applicableLimitKmh: row.applicable_limit_kmh,
      status: row.status,
    })),
  });
});

router.get('/detection-evidence/:id/:kind', (req, res) => {
  const id = Number(req.params.id);
  const kind = req.params.kind;
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid detection ID.' });
  }
  if (!['vehicle', 'frame', 'plate'].includes(kind)) {
    return res.status(400).json({ error: 'Invalid evidence type.' });
  }
  const detection = db.prepare('SELECT * FROM vehicle_detections WHERE id = ?').get(id);
  if (!detection) return res.status(404).json({ error: 'Detection not found.' });
  const filePath = kind === 'vehicle'
    ? detection.vehicle_crop_path
    : kind === 'plate'
      ? detection.plate_crop_path
      : (detection.evidence_frame_path || detection.vehicle_crop_path);
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Evidence file is unavailable.' });
  }
  try {
    return res.sendFile(resolveStoredPath(filePath));
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message });
  }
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

router.post('/video-validation/upload', requireRole('operator'), handleVideoUpload, (req, res) => {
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

function parseOptionalCameraId(rawValue, req, res) {
  const cameraId = rawValue === '' || rawValue == null ? null : Number(rawValue);
  if (cameraId !== null && (!Number.isInteger(cameraId) || cameraId <= 0)) {
    removeUploadedFile(req);
    res.status(400).json({ error: 'Invalid camera ID.' });
    return undefined;
  }
  if (cameraId !== null && !db.prepare('SELECT id FROM cameras WHERE id = ?').get(cameraId)) {
    removeUploadedFile(req);
    res.status(404).json({ error: 'Camera not found.' });
    return undefined;
  }
  return cameraId;
}

function handleVideoJobUpload(req, res, { autoStart, statusCode }) {
  if (!req.file) {
    return res.status(400).json({ error: 'A video file is required.' });
  }
  const cameraId = parseOptionalCameraId(req.body?.cameraId, req, res);
  if (cameraId === undefined) return undefined;
  let referenceOptions;
  try {
    referenceOptions = normalizeReferenceOptions(req.body);
  } catch (error) {
    removeUploadedFile(req);
    return res.status(error.status || 400).json({ error: error.message });
  }
  let confidence = null;
  if (req.body?.confidence !== undefined && req.body?.confidence !== '') {
    confidence = Number(req.body.confidence);
    if (!Number.isFinite(confidence) || confidence <= 0 || confidence > 1) {
      removeUploadedFile(req);
      return res.status(400).json({ error: 'Detection confidence must be between 0 and 1.' });
    }
  }

  const now = isoNow();
  const jobCode = `JOB-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const id = insertRow('processing_jobs', {
    job_code: jobCode,
    camera_id: cameraId,
    source_type: 'Upload',
    source_name: req.file.originalname,
    source_path: req.file.path,
    status: autoStart ? 'Processing' : 'Queued',
    progress: 0,
    stage: 'Queued',
    cv_service_url: cvServiceUrl,
    started_at: autoStart ? now : null,
    created_at: now,
    reference_distance_metres: referenceOptions.referenceDistanceMetres,
    reference_points_json: referenceOptions.referencePoints
      ? JSON.stringify(referenceOptions.referencePoints)
      : null,
    hfov_deg: referenceOptions.hfovDeg,
  });
  const row = db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(id);
  const opts = {
    referenceDistanceMetres: referenceOptions.referenceDistanceMetres,
    referencePoints: referenceOptions.referencePoints,
    hfovDeg: referenceOptions.hfovDeg,
    ...(confidence != null ? { confidence } : {}),
  };
  const actor = { user: req.user ? { ...req.user } : null, ip: req.ip };
  const response = res.status(statusCode).json({
    job: formatJob(req, row),
    autoStarted: autoStart,
    speedGate: { enabled: true, blockers: [] },
    message: autoStart ? 'Video processing started.' : 'Video uploaded.',
  });
  if (autoStart) {
    setImmediate(() => {
      runVideoAnalysisJob(id, opts, actor).catch(() => {});
    });
  }
  return response;
}

router.post(
  '/videos/analyze',
  requireRole('operator'),
  handleVideoUpload,
  (req, res) => handleVideoJobUpload(req, res, { autoStart: true, statusCode: 202 })
);

router.post(
  '/processing/jobs/upload',
  requireRole('operator'),
  handleVideoUpload,
  (req, res) => {
    const autoStart = !(req.body?.autoStart === 'false' || req.body?.autoStart === false);
    return handleVideoJobUpload(req, res, { autoStart, statusCode: 201 });
  }
);

router.post('/processing/jobs/:id/process', requireRole('operator'), (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid processing job ID.' });
  }
  const job = db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(id);
  if (!job) {
    return res.status(404).json({ error: 'Processing job not found.' });
  }
  if (activeVideoJobs.has(id) || job.status === 'Processing') {
    return res.status(409).json({ error: 'This job is already processing.' });
  }
  if (!job.source_path || !fs.existsSync(job.source_path)) {
    return res.status(422).json({ error: 'The uploaded video file is unavailable.' });
  }

  let cameraId = job.camera_id;
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'cameraId')) {
    const raw = req.body.cameraId;
    cameraId = raw === '' || raw == null ? null : Number(raw);
    if (cameraId !== null && (!Number.isInteger(cameraId) || cameraId <= 0)) {
      return res.status(400).json({ error: 'Invalid camera ID.' });
    }
    if (cameraId !== null && !db.prepare('SELECT id FROM cameras WHERE id = ?').get(cameraId)) {
      return res.status(404).json({ error: 'Camera not found.' });
    }
  }

  let referenceOptions;
  try {
    referenceOptions = normalizeReferenceOptions({
      referenceDistanceMetres: req.body?.referenceDistanceMetres !== undefined
        ? req.body.referenceDistanceMetres
        : job.reference_distance_metres,
      referencePoints: req.body?.referencePoints !== undefined
        ? req.body.referencePoints
        : parseJsonValue(job.reference_points_json, null),
      hfovDeg: req.body?.hfovDeg !== undefined ? req.body.hfovDeg : job.hfov_deg,
    });
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }

  let confidence;
  if (req.body?.confidence !== undefined && req.body?.confidence !== '') {
    confidence = Number(req.body.confidence);
    if (!Number.isFinite(confidence) || confidence <= 0 || confidence > 1) {
      return res.status(400).json({ error: 'Detection confidence must be between 0 and 1.' });
    }
  }

  const startedAt = isoNow();
  db.prepare(`
    UPDATE processing_jobs
    SET status = 'Processing', progress = 0, stage = 'Queued', error_message = NULL,
        started_at = ?, completed_at = NULL, camera_id = ?,
        reference_distance_metres = ?, reference_points_json = ?, hfov_deg = ?,
        calibration_status = NULL, physical_scale_established = NULL, speed_permitted = NULL
    WHERE id = ?
  `).run(
    startedAt,
    cameraId,
    referenceOptions.referenceDistanceMetres,
    referenceOptions.referencePoints ? JSON.stringify(referenceOptions.referencePoints) : null,
    referenceOptions.hfovDeg,
    id
  );

  const updatedJob = db.prepare('SELECT * FROM processing_jobs WHERE id = ?').get(id);
  const opts = {
    referenceDistanceMetres: referenceOptions.referenceDistanceMetres,
    referencePoints: referenceOptions.referencePoints,
    hfovDeg: referenceOptions.hfovDeg,
    ...(confidence !== undefined ? { confidence } : {}),
  };
  const actor = { user: req.user ? { ...req.user } : null, ip: req.ip };
  const response = res.status(202).json({
    job: formatJob(req, updatedJob),
    autoStarted: true,
    speedGate: { enabled: true, blockers: [] },
    message: 'Video processing started.',
  });
  setImmediate(() => {
    runVideoAnalysisJob(id, opts, actor).catch(() => {});
  });
  return response;
});

export default router;
