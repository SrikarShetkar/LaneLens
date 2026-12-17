const API_BASE = (import.meta.env.VITE_API_BASE || '/api').replace(/\/$/, '');

async function request(path, options) {
  const response = await fetch(`${API_BASE}${path}`, options);
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(payload?.error || payload?.detail || `Request failed with status ${response.status}`);
  }
  return payload;
}

export function fetchDashboard() {
  return request('/dashboard');
}

export function fetchCameras() {
  return request('/cameras');
}

export function fetchRoadSegments() {
  return request('/road-segments');
}

export function fetchRoadLimits(id) {
  return request(`/road-segments/${id}/speed-limits`);
}

export function createRoadSegment(body) {
  return request('/road-segments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function createRoadLimit(id, body) {
  return request(`/road-segments/${id}/speed-limits`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function createCamera(body) {
  return request('/cameras', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function connectCamera(id, sourceUri) {
  return request(`/cameras/${id}/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceUri }),
  });
}

export function detectLiveFrame({
  image,
  cameraId,
  cameraLabel,
  confidence = 0.25,
  timestamp,
  sessionId,
  cameraStable,
  cameraSignature,
}) {
  return request('/live/detect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      image,
      cameraId,
      cameraLabel,
      confidence,
      timestamp,
      sessionId,
      cameraStable,
      cameraSignature,
    }),
  });
}

export function fetchLiveDetections(limit = 50) {
  return request(`/live/detections?limit=${limit}`);
}

export function saveCameraCalibration(id, body) {
  return request(`/cameras/${id}/calibration`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function fetchSettings() {
  return request('/settings');
}

export function updateSettings(body) {
  return request('/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function fetchCameraCalibration(id) {
  return request(`/cameras/${id}/calibration`);
}

export function calibrateCamera(id, body) {
  return request(`/cameras/${id}/calibrate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function invalidateCameraCalibration(id) {
  return request(`/cameras/${id}/calibration/invalidate`, {
    method: 'POST',
  });
}

export function testCameraCalibration(id, body) {
  return request(`/cameras/${id}/calibration/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function fetchViolations({ page = 1, limit = 20, status = '', search = '' } = {}) {
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (status) params.set('status', status);
  if (search) params.set('search', search);
  return request(`/violations?${params}`);
}

export function fetchProcessingJobs() {
  return request('/processing/jobs');
}

export function fetchJobDetections(jobId) {
  return request(`/processing/jobs/${jobId}/detections`);
}

export function reviewViolation(id, body) {
  return request(`/violations/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function fetchProcessingHealth() {
  return request('/processing/health');
}

export function uploadVideo(file, cameraId) {
  const form = new FormData();
  form.append('video', file);
  if (cameraId) form.append('cameraId', String(cameraId));
  return request('/processing/jobs/upload', { method: 'POST', body: form });
}

export function startProcessing(jobId, confidence = 0.25) {
  return request(`/processing/jobs/${jobId}/process`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confidence }),
  });
}
