import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { SERVER_CONFIG } from './config.js';
import readingsRouter from './routes/readings.js';
import operationsRouter from './routes/operations.js';
import db from './db.js';

const app = express();

const corsOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
app.use(cors({
  origin: corsOrigins.length ? corsOrigins : true,
}));
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (_req, res) => {
  const liveCameraCount = db.prepare(
    "SELECT COUNT(*) AS count FROM cameras WHERE status = 'Active'"
  ).get().count;
  res.json({
    status: 'ok',
    project: SERVER_CONFIG.projectName,
    mode: SERVER_CONFIG.mode,
    configuredSpeedThreshold: SERVER_CONFIG.speedThresholdKmh,
    liveMonitoringConfigured: Number(liveCameraCount) > 0,
    liveCameraCount: Number(liveCameraCount),
  });
});

app.use('/api', readingsRouter);
app.use('/api', operationsRouter);

app.use((err, _req, res, _next) => {
  const status = err.status || (err.code?.startsWith('LIMIT_') ? 413 : 500);
  res.status(status).json({
    error: status === 500 ? 'Unexpected server error.' : err.message,
    ...(status === 500 ? { details: err.message } : {}),
  });
});

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule && !process.env.VERCEL) {
  app.listen(SERVER_CONFIG.port, () => {
    console.log(`${SERVER_CONFIG.projectName} backend running on http://localhost:${SERVER_CONFIG.port}`);
  });
}

export default app;
