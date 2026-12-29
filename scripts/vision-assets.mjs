// Only the browser edition needs these. Keep model bytes out of Git.
import { readFile, writeFile, mkdir, copyFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const out = 'public/vision';
const base = 'https://storage.googleapis.com/tfjs-models/savedmodel/ssdlite_mobilenet_v2';
await mkdir(out, { recursive: true });
const checksum = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = await readFile(new URL('./detector.sha256', import.meta.url), 'utf8');
await Promise.all(manifest.trim().split(/\n/).map(async row => {
  const [hash, name] = row.split(/\s+/);
  const dest = out + '/' + name;
  const cached = await readFile(dest).catch(() => null);
  if (cached && checksum(cached) === hash) return;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(base + '/' + name, { signal: AbortSignal.timeout(45000) });
      if (!res.ok) throw Error(name + ' returned HTTP ' + res.status);
      const bytes = Buffer.from(await res.arrayBuffer());
      if (checksum(bytes) !== hash) throw Error('Unexpected detector content for ' + name);
      await writeFile(dest, bytes);
      return;
    } catch (error) {
      if (attempt === 3) throw error;
      await delay(1000 * attempt);
    }
  }
}));
const core = 'node_modules/tesseract.js-core';
for (const name of await readdir(core)) {
  if (name.endsWith('-lstm.wasm.js')) await copyFile(core + '/' + name, out + '/' + name);
}
await copyFile('node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', out + '/eng.traineddata.gz');
