const API_BASE = (import.meta.env.VITE_API_BASE || '/api').replace(/\/$/, '');

export function apiUrl(path) {
  return `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`;
}

export function authHeaders(extra = {}) {
  const token = localStorage.getItem('lanelens_token');
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

export function signedAssetUrl(path) {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  if (!/^https?:\/\//i.test(API_BASE)) return path;
  return new URL(path, new URL(API_BASE).origin).toString();
}

async function request(path, options = {}) {
  let response;
  try {
    response = await fetch(apiUrl(path), {
      ...options,
      headers: authHeaders(options.headers || {}),
    });
  } catch (error) {
    const cause = error?.cause;
    const causeDetail = cause?.code || cause?.message;
    throw new Error(
      causeDetail
        ? `Backend request failed: ${error.message} (${causeDetail})`
        : `Backend request failed: ${error.message}`
    );
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(payload?.error || payload?.detail || `Request failed with status ${response.status}`);
  }
  if (payload === null) throw new Error('Backend returned a non-JSON response. Check the API configuration.');
  return payload;
}

export function fetchDashboard() {
  return request('/dashboard');
}

export function fetchBackendHealth() {
  return request('/health');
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

export function fetchValidationRecords() {
  return request('/validation');
}

export function updateValidationRecord(key, body) {
  return request(`/validation/${encodeURIComponent(key)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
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

export function fetchStorageHealth() {
  return request('/storage/health');
}

export function uploadVideo(file, cameraId) {
  const form = new FormData();
  form.append('video', file);
  if (cameraId) form.append('cameraId', String(cameraId));
  return request('/processing/jobs/upload', { method: 'POST', body: form });
}

export function startProcessing(jobId, {
  confidence = 0.25,
  cameraStable = false,
  videoValidationRunId = null,
} = {}) {
  return request(`/processing/jobs/${jobId}/process`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confidence, cameraStable, videoValidationRunId }),
  });
}

export function fetchVideoValidationRuns() {
  return request('/video-validation');
}

export function uploadRecordedVideo(file, {
  videoIdentifier,
  testerName,
  testScenario,
  cameraId,
  sourceClassification,
}) {
  const form = new FormData();
  form.append('video', file);
  form.append('videoIdentifier', videoIdentifier);
  form.append('testerName', testerName);
  if (testScenario) form.append('testScenario', testScenario);
  if (cameraId) form.append('cameraId', String(cameraId));
  form.append('sourceClassification', sourceClassification);
  return request('/video-validation/upload', { method: 'POST', body: form });
}

export function startVideoValidation(id) {
  return request(`/video-validation/${id}/process`, { method: 'POST' });
}

export function updateVideoValidation(id, body) {
  return request(`/video-validation/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function downloadVideoValidationReport(id) {
  const response = await fetch(apiUrl(`/video-validation/${id}/report`), {
    headers: authHeaders(),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.error || 'Report download failed.');
  }
  const blob = await response.blob();
  const disposition = response.headers.get('Content-Disposition') || '';
  const filenameMatch = disposition.match(/filename="([^"]+)"/);
  const filename = filenameMatch?.[1] || `lanelens-validation-${id}.json`;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function fetchAuthStatus() {
  return request('/auth/status');
}

export function login(body) {
  return request('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function logout() {
  return request('/auth/logout', { method: 'POST' });
}

export function fetchCurrentUser() {
  return request('/auth/me');
}

export function fetchIntegrations() {
  return request('/integrations');
}

export function fetchOwnerRegistrations() {
  return request('/owner-registrations');
}

export function createOwnerRegistration(body) {
  return request('/owner-registrations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function verifyOwnerOtp(id, otp) {
  return request(`/owner-registrations/${id}/verify-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ otp }),
  });
}

export function resendOwnerOtp(id) {
  return request(`/owner-registrations/${id}/resend-otp`, { method: 'POST' });
}

export function updateOwnerRegistration(id, body, ownerToken) {
  return request(`/owner-registrations/${id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...(ownerToken ? { 'x-owner-token': ownerToken } : {}),
    },
    body: JSON.stringify(body),
  });
}

export function deleteOwnerRegistration(id, ownerToken) {
  return request(`/owner-registrations/${id}`, {
    method: 'DELETE',
    headers: ownerToken ? { 'x-owner-token': ownerToken } : {},
  });
}

export function fetchFineRules() {
  return request('/fine-rules');
}

export function createFineRule(body) {
  return request('/fine-rules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function sendViolationNotification(id) {
  return request(`/violations/${id}/notify`, { method: 'POST' });
}

export function fetchNotifications() {
  return request('/notifications');
}

export function fetchAuditLogs(limit = 50) {
  return request(`/audit-logs?limit=${limit}`);
}
