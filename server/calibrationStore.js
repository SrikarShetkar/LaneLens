import crypto from 'node:crypto';
import pg from 'pg';

const connectionString =
  process.env.CALIBRATION_DATABASE_URL || '';
const pool = connectionString ? new pg.Pool({ connectionString }) : null;
let schemaPromise = null;

export function usesPostgresCalibration() {
  return Boolean(pool);
}

async function ensureSchema() {
  if (!pool) return;
  if (!schemaPromise) {
    schemaPromise = pool.query(`
      CREATE TABLE IF NOT EXISTS camera_calibrations (
        id BIGSERIAL PRIMARY KEY,
        camera_id BIGINT NOT NULL,
        version TEXT NOT NULL,
        homography_json JSONB NOT NULL,
        calibration_points_json JSONB NOT NULL,
        image_width INTEGER,
        image_height INTEGER,
        quality TEXT NOT NULL,
        calibrated_by TEXT,
        calibrated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        active BOOLEAN NOT NULL DEFAULT TRUE,
        camera_signature JSONB,
        test_result JSONB,
        road_dimensions JSONB,
        validity_status TEXT NOT NULL DEFAULT 'TEST REQUIRED',
        UNIQUE (camera_id, version)
      );

      CREATE INDEX IF NOT EXISTS idx_camera_calibrations_active
      ON camera_calibrations (camera_id, active);

      ALTER TABLE camera_calibrations
      ADD COLUMN IF NOT EXISTS road_dimensions JSONB;

      ALTER TABLE camera_calibrations
      ADD COLUMN IF NOT EXISTS validity_status TEXT NOT NULL DEFAULT 'TEST REQUIRED';
    `);
  }
  await schemaPromise;
}

export async function getActiveCalibration(cameraId) {
  if (!pool) return null;
  await ensureSchema();
  const result = await pool.query(
    `
      SELECT *
      FROM camera_calibrations
      WHERE camera_id = $1 AND active = TRUE
      ORDER BY calibrated_at DESC, id DESC
      LIMIT 1
    `,
    [cameraId]
  );
  return result.rows[0] || null;
}

export async function saveCalibration({
  cameraId,
  homography,
  imagePoints,
  worldPoints,
  imageWidth,
  imageHeight,
  calibratedBy,
  cameraSignature,
  roadDimensions,
}) {
  if (!pool) return null;
  await ensureSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'UPDATE camera_calibrations SET active = FALSE WHERE camera_id = $1',
      [cameraId]
    );
    const version = `CAL-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
    const result = await client.query(
      `
        INSERT INTO camera_calibrations (
          camera_id, version, homography_json, calibration_points_json,
          image_width, image_height, quality, calibrated_by,
          calibrated_at, active, camera_signature, road_dimensions,
          validity_status
        ) VALUES ($1, $2, $3, $4, $5, $6, 'Test Required', $7, NOW(),
                  TRUE, $8, $9, 'TEST REQUIRED')
        RETURNING *
      `,
      [
        cameraId,
        version,
        JSON.stringify(homography),
        JSON.stringify({ imagePoints, worldPoints }),
        imageWidth,
        imageHeight,
        calibratedBy || null,
        JSON.stringify(cameraSignature || {}),
        JSON.stringify(roadDimensions || {}),
      ]
    );
    await client.query('COMMIT');
    return result.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function saveCalibrationTest(cameraId, version, testResult) {
  if (!pool) return null;
  await ensureSchema();
  const result = await pool.query(
    `
      UPDATE camera_calibrations
      SET test_result = $3::jsonb,
          validity_status = CASE WHEN $3::jsonb->>'passed' = 'true'
            THEN 'VALID' ELSE 'TEST FAILED' END,
          quality = CASE WHEN $3::jsonb->>'passed' = 'true'
            THEN 'Valid' ELSE 'Test Failed' END
      WHERE camera_id = $1 AND version = $2 AND active = TRUE
      RETURNING *
    `,
    [cameraId, version, JSON.stringify(testResult)]
  );
  return result.rows[0] || null;
}

export async function invalidateCalibration(cameraId) {
  if (!pool) return null;
  await ensureSchema();
  const result = await pool.query(
    `
      UPDATE camera_calibrations
      SET active = FALSE
      WHERE camera_id = $1 AND active = TRUE
      RETURNING *
    `,
    [cameraId]
  );
  return result.rows[0] || null;
}
