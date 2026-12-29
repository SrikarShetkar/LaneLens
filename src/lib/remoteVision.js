// An optional compute service. Only JPEG frames and selected crops leave the browser.
export const endpoint = (import.meta.env.VITE_RENDER_API || '').replace(/\/$/, '');

async function request(path, signal, body) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), body ? 30000 : 80000);
  const cancel = () => timeout.abort();
  if (signal.aborted) cancel();
  signal.addEventListener('abort', cancel);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(endpoint + path, {
        method: body ? 'POST' : 'GET', body, credentials: 'omit',
        referrerPolicy: 'no-referrer', cache: 'no-store', signal: timeout.signal,
      });
      if (res.status === 429 || res.status === 503) {
        await new Promise(resolve => setTimeout(resolve, 1200 * (attempt + 1)));
        continue;
      }
      if (!res.ok) throw Error('Frame processing unavailable');
      return await res.json();
    }
    throw Error('Service busy');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

async function submit(canvas, path, signal) {
  const jpg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', path === 'detect' ? .88 : .92));
  if (!jpg || jpg.size > 500000) throw Error('Frame too large');
  return request('/v1/' + path, signal, jpg);
}

export async function remoteVision(signal) {
  const health = await request('/health', signal);
  if (health.service !== 'LaneLens' || health.detector !== 'YOLO11n') throw Error('Service unavailable');
  return {
    async detect(frame) {
      const {predictions} = await submit(frame, 'detect', signal);
      if (!Array.isArray(predictions)) throw Error('Invalid detection result');
      return predictions;
    },
    read: crop => submit(crop, 'plate', signal),
  };
}
