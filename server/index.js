import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { SERVER_CONFIG } from './config.js';
import readingsRouter from './routes/readings.js';

const app = express();

app.use(cors());
app.use(express.json());

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    project: SERVER_CONFIG.projectName,
    speedThreshold: SERVER_CONFIG.speedThresholdKmh,
  });
});

app.use('/api', readingsRouter);

app.use((err, _req, res, _next) => {
  res.status(500).json({ error: 'Unexpected server error.', details: err.message });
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
