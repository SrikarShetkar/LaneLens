import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { VALIDATION_FEATURES } from './validation.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const dataDir = path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });

const dbPath = process.env.DB_PATH || path.join(dataDir, 'monitoring.db');
if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

function ensureColumns(table, definitions) {
  const existing = new Set(
    db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name)
  );
  for (const [name, definition] of definitions) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
      existing.add(name);
    }
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS speed_readings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    reading_code TEXT NOT NULL,
    vehicle_id TEXT NOT NULL,
    speed REAL NOT NULL,
    timestamp TEXT NOT NULL,
    is_overspeeding INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    review_notes TEXT,
    reviewed_at TEXT,
    challan_code TEXT
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS road_segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    location TEXT,
    direction TEXT,
    status TEXT NOT NULL DEFAULT 'Active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS speed_limits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    road_segment_id INTEGER NOT NULL,
    vehicle_category TEXT NOT NULL,
    limit_kmh REAL NOT NULL,
    source TEXT NOT NULL,
    effective_from TEXT NOT NULL,
    effective_to TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (road_segment_id) REFERENCES road_segments(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS cameras (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    camera_code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_uri TEXT,
    location TEXT,
    road_segment_id INTEGER,
    status TEXT NOT NULL DEFAULT 'Not Configured',
    calibrated INTEGER NOT NULL DEFAULT 0,
    calibration_quality TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (road_segment_id) REFERENCES road_segments(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS camera_calibrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    camera_id INTEGER NOT NULL,
    image_width INTEGER,
    image_height INTEGER,
    homography_json TEXT,
    meters_per_pixel REAL,
    calibration_points_json TEXT,
    quality TEXT NOT NULL,
    calibrated_by TEXT,
    calibrated_at TEXT NOT NULL,
    version TEXT,
    camera_signature_json TEXT,
    test_result_json TEXT,
    road_dimensions_json TEXT,
    validity_status TEXT NOT NULL DEFAULT 'TEST REQUIRED',
    active INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (camera_id) REFERENCES cameras(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS processing_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_code TEXT NOT NULL UNIQUE,
    camera_id INTEGER,
    source_type TEXT NOT NULL,
    source_name TEXT NOT NULL,
    source_path TEXT,
    status TEXT NOT NULL DEFAULT 'Queued',
    progress REAL NOT NULL DEFAULT 0,
    error_message TEXT,
    cv_service_url TEXT,
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (camera_id) REFERENCES cameras(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS vehicle_detections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL,
    tracking_id INTEGER NOT NULL,
    vehicle_category TEXT NOT NULL,
    confidence REAL NOT NULL,
    measured_speed_kmh REAL,
    speed_confidence REAL,
    calibration_reliable INTEGER NOT NULL DEFAULT 0,
    frame_number INTEGER,
    timestamp TEXT NOT NULL,
    bbox_json TEXT,
    vehicle_crop_path TEXT,
    plate_crop_path TEXT,
    FOREIGN KEY (job_id) REFERENCES processing_jobs(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS live_detections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    camera_id INTEGER,
    camera_label TEXT NOT NULL,
    tracking_id INTEGER,
    vehicle_category TEXT NOT NULL,
    confidence REAL NOT NULL,
    frame_width INTEGER,
    frame_height INTEGER,
    bbox_json TEXT,
    measured_speed_kmh REAL,
    speed_confidence REAL,
    calibration_reliable INTEGER NOT NULL DEFAULT 0,
    camera_session_id TEXT,
    calibration_version TEXT,
    timestamp TEXT NOT NULL,
    FOREIGN KEY (camera_id) REFERENCES cameras(id) ON DELETE SET NULL
  );

  CREATE INDEX IF NOT EXISTS idx_live_detections_timestamp
  ON live_detections(timestamp);

  CREATE TABLE IF NOT EXISTS violations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    violation_code TEXT NOT NULL UNIQUE,
    job_id INTEGER,
    camera_id INTEGER,
    road_segment_id INTEGER,
    detection_id INTEGER,
    tracking_id INTEGER,
    vehicle_category TEXT NOT NULL,
    registration_number TEXT,
    plate_confidence REAL,
    measured_speed_kmh REAL,
    speed_confidence REAL,
    applicable_limit_kmh REAL,
    applicable_limit_effective_from TEXT,
    excess_speed_kmh REAL,
    status TEXT NOT NULL DEFAULT 'Pending Review',
    evidence_frame_path TEXT,
    evidence_video_path TEXT,
    vehicle_image_path TEXT,
    plate_crop_path TEXT,
    review_notes TEXT,
    reviewed_at TEXT,
    challan_code TEXT,
    tracking_event_key TEXT,
    calibration_id INTEGER,
    calibration_version TEXT,
    captured_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (job_id) REFERENCES processing_jobs(id) ON DELETE SET NULL,
    FOREIGN KEY (camera_id) REFERENCES cameras(id) ON DELETE SET NULL,
    FOREIGN KEY (road_segment_id) REFERENCES road_segments(id) ON DELETE SET NULL,
    FOREIGN KEY (detection_id) REFERENCES vehicle_detections(id) ON DELETE SET NULL,
    FOREIGN KEY (calibration_id) REFERENCES camera_calibrations(id) ON DELETE SET NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_violations_job_tracking
  ON violations (job_id, tracking_id)
  WHERE job_id IS NOT NULL;

  CREATE UNIQUE INDEX IF NOT EXISTS idx_violations_challan_code
  ON violations (challan_code)
  WHERE challan_code IS NOT NULL;

  CREATE INDEX IF NOT EXISTS idx_cameras_status ON cameras(status);
  CREATE INDEX IF NOT EXISTS idx_jobs_status ON processing_jobs(status);
  CREATE INDEX IF NOT EXISTS idx_detections_job ON vehicle_detections(job_id);
  CREATE INDEX IF NOT EXISTS idx_violations_status ON violations(status);
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS system_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    default_speed_limit_kmh REAL,
    default_limit_source TEXT,
    default_limit_effective_from TEXT,
    detection_confidence REAL NOT NULL DEFAULT 0.25,
    ocr_confidence REAL NOT NULL DEFAULT 0.75,
    updated_at TEXT NOT NULL
  );

  INSERT OR IGNORE INTO system_settings (
    id,
    detection_confidence,
    ocr_confidence,
    updated_at
  ) VALUES (1, 0.25, 0.75, CURRENT_TIMESTAMP);

  CREATE TABLE IF NOT EXISTS validation_records (
    feature_key TEXT PRIMARY KEY,
    implementation_status TEXT NOT NULL,
    test_status TEXT NOT NULL DEFAULT 'NOT TESTED',
    test_type TEXT NOT NULL DEFAULT 'NOT RECORDED',
    external_status TEXT NOT NULL,
    tested_at TEXT,
    tested_by TEXT,
    evidence TEXT,
    notes TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS recorded_video_validations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_identifier TEXT NOT NULL,
    tester_name TEXT NOT NULL,
    test_scenario TEXT,
    source_name TEXT NOT NULL,
    source_path TEXT NOT NULL,
    camera_id INTEGER,
    status TEXT NOT NULL DEFAULT 'Queued',
    progress REAL NOT NULL DEFAULT 0,
    processed_frames INTEGER NOT NULL DEFAULT 0,
    frame_count INTEGER,
    fps REAL,
    frame_width INTEGER,
    frame_height INTEGER,
    source_classification TEXT NOT NULL DEFAULT 'UNCLASSIFIED',
    camera_movement_status TEXT NOT NULL DEFAULT 'NOT TESTED',
    movement_detected INTEGER NOT NULL DEFAULT 0,
    movement_timestamps_json TEXT,
    movement_frames_json TEXT,
    false_positive_observations TEXT,
    calibration_valid INTEGER,
    calibration_invalidated INTEGER NOT NULL DEFAULT 0,
    calibration_version TEXT,
    speed_generation_disabled INTEGER NOT NULL DEFAULT 1,
    challan_generation_disabled INTEGER NOT NULL DEFAULT 1,
    report_json TEXT,
    error_message TEXT,
    failure_stage TEXT,
    created_at TEXT NOT NULL,
    completed_at TEXT,
    FOREIGN KEY (camera_id) REFERENCES cameras(id) ON DELETE SET NULL
  );
`);

const recordedValidationColumns = db.prepare(
  'PRAGMA table_info(recorded_video_validations)'
).all();
for (const [name, definition] of [
  ['calibration_invalidated', 'INTEGER NOT NULL DEFAULT 0'],
  ['source_classification', "TEXT NOT NULL DEFAULT 'UNCLASSIFIED'"],
  ['failure_stage', 'TEXT'],
]) {
  if (!recordedValidationColumns.some((column) => column.name === name)) {
    db.exec(`
      ALTER TABLE recorded_video_validations
      ADD COLUMN ${name} ${definition}
    `);
  }
}

const validationColumns = db.prepare('PRAGMA table_info(validation_records)').all();
if (!validationColumns.some((column) => column.name === 'test_type')) {
  db.exec(`
    ALTER TABLE validation_records
    ADD COLUMN test_type TEXT NOT NULL DEFAULT 'NOT RECORDED'
  `);
}

const insertValidationRecord = db.prepare(`
  INSERT OR IGNORE INTO validation_records (
    feature_key, implementation_status, test_status, test_type, external_status,
    tested_at, tested_by, evidence, notes, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, CURRENT_TIMESTAMP)
`);

const updateInitialValidationRecord = db.prepare(`
  UPDATE validation_records
  SET test_status = ?, test_type = ?, tested_at = ?, tested_by = ?, evidence = ?,
      updated_at = CURRENT_TIMESTAMP
  WHERE feature_key = ? AND test_status = 'NOT TESTED'
`);

for (const feature of VALIDATION_FEATURES) {
  const initialTestStatus = feature.initialTestStatus || 'NOT TESTED';
  insertValidationRecord.run(
    feature.key,
    feature.implementationStatus,
    initialTestStatus,
    feature.initialTestType || 'NOT RECORDED',
    feature.externalStatus,
    initialTestStatus === 'PASSED' ? new Date().toISOString() : null,
    feature.initialTestedBy || null,
    feature.initialEvidence || null
  );
  if (initialTestStatus === 'PASSED') {
    updateInitialValidationRecord.run(
      initialTestStatus,
      feature.initialTestType || 'NOT RECORDED',
      new Date().toISOString(),
      feature.initialTestedBy || null,
      feature.initialEvidence || null,
      feature.key
    );
  }
}

// Backward-compatible migration for legacy databases only. The current workflow
// uses violations/challans and never writes arbitrary speed readings.
const columns = db.prepare('PRAGMA table_info(speed_readings)').all();
const hasChallanCode = columns.some((column) => column.name === 'challan_code');

if (!hasChallanCode) {
  db.exec('ALTER TABLE speed_readings ADD COLUMN challan_code TEXT');
}

// Legacy uniqueness guard for old reading rows. A partial index keeps NULL rows valid.
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_speed_readings_challan_code
  ON speed_readings (challan_code)
  WHERE challan_code IS NOT NULL;
`);

const jobColumns = db.prepare('PRAGMA table_info(processing_jobs)').all();
if (!jobColumns.some((column) => column.name === 'output_path')) {
  db.exec('ALTER TABLE processing_jobs ADD COLUMN output_path TEXT');
}

const violationColumns = db.prepare('PRAGMA table_info(violations)').all();
if (!violationColumns.some((column) => column.name === 'applicable_limit_source')) {
  db.exec('ALTER TABLE violations ADD COLUMN applicable_limit_source TEXT');
}

const cameraColumns = db.prepare('PRAGMA table_info(cameras)').all();
if (!cameraColumns.some((column) => column.name === 'location')) {
  db.exec('ALTER TABLE cameras ADD COLUMN location TEXT');
}

const calibrationColumns = db.prepare('PRAGMA table_info(camera_calibrations)').all();
for (const [name, definition] of [
  ['version', 'TEXT'],
  ['camera_signature_json', 'TEXT'],
  ['test_result_json', 'TEXT'],
  ['road_dimensions_json', 'TEXT'],
  ['validity_status', "TEXT NOT NULL DEFAULT 'TEST REQUIRED'"],
]) {
  if (!calibrationColumns.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE camera_calibrations ADD COLUMN ${name} ${definition}`);
  }
}

const liveDetectionColumns = db.prepare('PRAGMA table_info(live_detections)').all();
for (const [name, definition] of [
  ['measured_speed_kmh', 'REAL'],
  ['speed_confidence', 'REAL'],
  ['calibration_reliable', 'INTEGER NOT NULL DEFAULT 0'],
  ['camera_session_id', 'TEXT'],
  ['calibration_version', 'TEXT'],
]) {
  if (!liveDetectionColumns.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE live_detections ADD COLUMN ${name} ${definition}`);
  }
}

const migratedViolationColumns = db.prepare('PRAGMA table_info(violations)').all();
if (!migratedViolationColumns.some((column) => column.name === 'tracking_event_key')) {
  db.exec('ALTER TABLE violations ADD COLUMN tracking_event_key TEXT');
}

for (const [name, definition] of [
  ['applicable_limit_effective_from', 'TEXT'],
  ['calibration_id', 'INTEGER'],
  ['calibration_version', 'TEXT'],
]) {
  if (!migratedViolationColumns.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE violations ADD COLUMN ${name} ${definition}`);
  }
}

db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_violations_tracking_event
  ON violations (tracking_event_key)
  WHERE tracking_event_key IS NOT NULL;
`);

// Security, ownership, evidence and notification structures.
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'reviewer', 'admin')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_user_id INTEGER,
    actor_username TEXT,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT,
    details_json TEXT,
    ip_address TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_audit_created_at ON audit_logs(created_at);
  CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_logs(entity_type, entity_id);

  CREATE TABLE IF NOT EXISTS owner_registrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    registration_number TEXT NOT NULL UNIQUE COLLATE NOCASE,
    vehicle_type TEXT NOT NULL,
    owner_name TEXT NOT NULL,
    mobile_number TEXT,
    mobile_hash TEXT NOT NULL UNIQUE,
    email_address TEXT,
    consent_confirmed INTEGER NOT NULL DEFAULT 0,
    consent_text TEXT NOT NULL,
    consent_at TEXT NOT NULL,
    verification_status TEXT NOT NULL DEFAULT 'PENDING OTP',
    verified_at TEXT,
    owner_session_hash TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS owner_verifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    registration_id INTEGER NOT NULL,
    mobile_number TEXT,
    otp_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    verified_at TEXT,
    provider TEXT NOT NULL DEFAULT 'NONE',
    delivery_status TEXT NOT NULL DEFAULT 'BLOCKED',
    provider_reference TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (registration_id) REFERENCES owner_registrations(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_owner_verifications_registration
  ON owner_verifications(registration_id);

  CREATE TABLE IF NOT EXISTS plate_readings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    live_detection_id INTEGER NOT NULL,
    registration_number TEXT,
    confidence REAL,
    ocr_status TEXT NOT NULL,
    ocr_engine TEXT,
    plate_bbox_json TEXT,
    plate_crop_path TEXT,
    frame_number INTEGER,
    timestamp TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (live_detection_id) REFERENCES live_detections(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_plate_readings_detection
  ON plate_readings(live_detection_id);

  CREATE TABLE IF NOT EXISTS fine_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_code TEXT NOT NULL UNIQUE,
    vehicle_category TEXT NOT NULL,
    description TEXT NOT NULL,
    amount REAL,
    currency TEXT NOT NULL DEFAULT 'INR',
    legal_source TEXT NOT NULL,
    effective_from TEXT NOT NULL,
    effective_to TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS challans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    violation_id INTEGER NOT NULL UNIQUE,
    reference TEXT NOT NULL UNIQUE,
    record_type TEXT NOT NULL CHECK (record_type IN ('INTERNAL VIOLATION RECORD', 'OFFICIAL CHALLAN')),
    authority TEXT NOT NULL,
    fine_rule_id INTEGER,
    fine_amount REAL,
    currency TEXT NOT NULL DEFAULT 'INR',
    status TEXT NOT NULL DEFAULT 'RECORDED',
    issued_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (violation_id) REFERENCES violations(id) ON DELETE CASCADE,
    FOREIGN KEY (fine_rule_id) REFERENCES fine_rules(id) ON DELETE SET NULL
  );

  CREATE INDEX IF NOT EXISTS idx_challans_status ON challans(status);

  CREATE TABLE IF NOT EXISTS notification_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    violation_id INTEGER NOT NULL,
    challan_id INTEGER,
    channel TEXT NOT NULL DEFAULT 'SMS',
    provider TEXT NOT NULL DEFAULT 'NONE',
    recipient_hash TEXT NOT NULL,
    recipient_masked TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'BLOCKED',
    provider_reference TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    sent_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (violation_id, channel),
    FOREIGN KEY (violation_id) REFERENCES violations(id) ON DELETE CASCADE,
    FOREIGN KEY (challan_id) REFERENCES challans(id) ON DELETE SET NULL
  );

  CREATE INDEX IF NOT EXISTS idx_notifications_status ON notification_deliveries(status);
`);

const vehicleDetectionExtras = db.prepare('PRAGMA table_info(vehicle_detections)').all();
for (const [name, definition] of [
  ['plate_registration_number', 'TEXT'],
  ['plate_confidence', 'REAL'],
  ['ocr_status', "TEXT NOT NULL DEFAULT 'NOT CAPTURED'"],
  ['plate_bbox_json', 'TEXT'],
  ['plate_crop_path', 'TEXT'],
  ['vehicle_crop_path', 'TEXT'],
]) {
  if (!vehicleDetectionExtras.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE vehicle_detections ADD COLUMN ${name} ${definition}`);
  }
}

const liveDetectionExtras = db.prepare('PRAGMA table_info(live_detections)').all();
for (const [name, definition] of [
  ['plate_registration_number', 'TEXT'],
  ['plate_confidence', 'REAL'],
  ['plate_crop_path', 'TEXT'],
  ['plate_bbox_json', 'TEXT'],
  ['ocr_status', "TEXT NOT NULL DEFAULT 'NOT CAPTURED'"],
  ['ocr_engine', 'TEXT'],
  ['plate_consensus_json', 'TEXT'],
  ['tracking_confidence', 'REAL'],
  ['speed_unavailable_reason', 'TEXT'],
]) {
  if (!liveDetectionExtras.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE live_detections ADD COLUMN ${name} ${definition}`);
  }
}

const violationExtras = db.prepare('PRAGMA table_info(violations)').all();
for (const [name, definition] of [
  ['ocr_engine', 'TEXT'],
  ['ocr_status', 'TEXT'],
  ['plate_consensus_json', 'TEXT'],
  ['owner_registration_id', 'INTEGER'],
  ['owner_match_status', "TEXT NOT NULL DEFAULT 'UNMATCHED'"],
  ['fine_rule_id', 'INTEGER'],
  ['fine_amount', 'REAL'],
  ['liability_status', "TEXT NOT NULL DEFAULT 'NEEDS REVIEW'"],
  ['record_type', "TEXT NOT NULL DEFAULT 'INTERNAL VIOLATION RECORD'"],
  ['violation_reason', "TEXT NOT NULL DEFAULT 'Overspeed'"],
  ['processing_status', "TEXT NOT NULL DEFAULT 'PENDING REVIEW'"],
]) {
  if (!violationExtras.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE violations ADD COLUMN ${name} ${definition}`);
  }
}

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_plate_readings_registration
  ON plate_readings(registration_number);

  CREATE INDEX IF NOT EXISTS idx_owner_reg_mobile_hash
  ON owner_registrations(mobile_hash);

  CREATE INDEX IF NOT EXISTS idx_violations_owner_match
  ON violations(owner_match_status);
`);

// Additive migrations for automatic calibration, multi-frame OCR consensus,
// calibrated video evidence, owner snapshots and internal record labels.
// Existing rows are never dropped or overwritten except the legacy QA test limit.
ensureColumns('system_settings', [
  ['default_fine_amount', 'REAL NOT NULL DEFAULT 500'],
]);

ensureColumns('processing_jobs', [
  ['stage', 'TEXT'],
  ['auto_calibration_json', 'TEXT'],
  ['calibration_status', 'TEXT'],
  ['physical_scale_established', 'INTEGER'],
  ['speed_permitted', 'INTEGER'],
  ['camera_movement_detected', 'INTEGER NOT NULL DEFAULT 0'],
  ['vehicles_detected', 'INTEGER NOT NULL DEFAULT 0'],
  ['plates_recognized', 'INTEGER NOT NULL DEFAULT 0'],
  ['speed_measurements_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['violation_candidates', 'INTEGER NOT NULL DEFAULT 0'],
  ['duration_seconds', 'REAL'],
  ['fps', 'REAL'],
  ['frame_width', 'INTEGER'],
  ['frame_height', 'INTEGER'],
  ['reference_distance_metres', 'REAL'],
  ['reference_points_json', 'TEXT'],
  ['hfov_deg', 'REAL'],
  ['result_summary_json', 'TEXT'],
  ['preview_frame_path', 'TEXT'],
]);

ensureColumns('vehicle_detections', [
  ['ocr_engine', 'TEXT'],
  ['evidence_frame_path', 'TEXT'],
  ['plate_raw_text', 'TEXT'],
  ['plate_engine', 'TEXT'],
  ['plate_sample_count', 'INTEGER'],
  ['speed_interval_seconds', 'REAL'],
  ['speed_sample_count', 'INTEGER'],
  ['speed_status', 'TEXT'],
  ['speed_unavailable_reason', 'TEXT'],
  ['frame_timestamp_seconds', 'REAL'],
  ['first_seen_seconds', 'REAL'],
  ['last_seen_seconds', 'REAL'],
]);

ensureColumns('camera_calibrations', [
  ['method', 'TEXT'],
  ['confidence', 'REAL'],
  ['auto_calibration_json', 'TEXT'],
]);

ensureColumns('violations', [
  ['record_label', 'TEXT'],
  ['owner_name', 'TEXT'],
  ['owner_mobile_masked', 'TEXT'],
  ['speed_interval_seconds', 'REAL'],
  ['speed_sample_count', 'INTEGER'],
  ['evidence_video_start_seconds', 'REAL'],
  ['auto_calibration_json', 'TEXT'],
]);

ensureColumns('challans', [
  ['record_label', 'TEXT'],
  ['registration_number', 'TEXT'],
  ['vehicle_category', 'TEXT'],
  ['measured_speed_kmh', 'REAL'],
  ['limit_kmh', 'REAL'],
  ['violation_reason', 'TEXT'],
  ['captured_at', 'TEXT'],
  ['owner_name', 'TEXT'],
  ['owner_mobile_masked', 'TEXT'],
  ['vehicle_image_path', 'TEXT'],
  ['plate_crop_path', 'TEXT'],
  ['evidence_frame_path', 'TEXT'],
  ['evidence_video_path', 'TEXT'],
  ['evidence_video_start_seconds', 'REAL'],
  ['review_notes', 'TEXT'],
]);

const INTERNAL_RECORD_LABEL =
  'INTERNAL VIOLATION RECORD — NOT AN OFFICIAL GOVERNMENT CHALLAN';
db.prepare(`
  UPDATE violations
  SET record_label = ?
  WHERE record_type = 'INTERNAL VIOLATION RECORD'
    AND (record_label IS NULL OR record_label = '')
`).run(INTERNAL_RECORD_LABEL);
db.prepare(`
  UPDATE challans
  SET record_label = ?
  WHERE record_type = 'INTERNAL VIOLATION RECORD'
    AND (record_label IS NULL OR record_label = '')
`).run(INTERNAL_RECORD_LABEL);

db.prepare(`
  UPDATE system_settings
  SET default_speed_limit_kmh = 60,
      default_limit_source = 'Default speed limit (60 km/h)',
      updated_at = CURRENT_TIMESTAMP
  WHERE id = 1
    AND (default_speed_limit_kmh IS NULL
         OR default_speed_limit_kmh <= 0
         OR default_limit_source = 'QA test limit')
`).run();
db.prepare(`
  UPDATE system_settings
  SET default_limit_source = 'Default speed limit (60 km/h)',
      updated_at = CURRENT_TIMESTAMP
  WHERE id = 1 AND (default_limit_source IS NULL OR trim(default_limit_source) = '')
`).run();
db.prepare(`
  UPDATE system_settings
  SET default_limit_effective_from = '2026-01-01',
      updated_at = CURRENT_TIMESTAMP
  WHERE id = 1
    AND (default_limit_effective_from IS NULL OR trim(default_limit_effective_from) = '')
`).run();

export default db;
