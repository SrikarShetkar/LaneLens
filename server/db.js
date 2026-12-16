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

export default db;
