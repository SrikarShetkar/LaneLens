import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const dataDir = path.join(__dirname, 'data');
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

// Vercel Functions have a read-only project filesystem; /tmp is writable but
// ephemeral. Use the local server/data directory during normal development.
const defaultDbPath = isServerless
  ? path.join(os.tmpdir(), 'lanelens-monitoring.db')
  : path.join(dataDir, 'monitoring.db');

const dbPath = process.env.DB_PATH || defaultDbPath;
fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
const db = new DatabaseSync(dbPath);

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
`);

// Backward-compatible migration: add the demo challan column to existing
// databases without touching any stored readings. Safe to run repeatedly.
const columns = db.prepare('PRAGMA table_info(speed_readings)').all();
const hasChallanCode = columns.some((column) => column.name === 'challan_code');

if (!hasChallanCode) {
  db.exec('ALTER TABLE speed_readings ADD COLUMN challan_code TEXT');
}

// One unique demo challan per reading. A partial index keeps legacy/NULL rows valid.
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

export default db;
