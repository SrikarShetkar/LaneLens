export function statusBadgeClass(status) {
  const value = String(status || '').toUpperCase();
  if (['COMPLETED', 'VERIFIED', 'WORKING', 'CONFIGURED', 'CALIBRATED', 'AVAILABLE', 'SENT', 'DELIVERED', 'ACCEPTED', 'QUEUED'].includes(value)) {
    return 'status-normal';
  }
  if (['APPROVED', 'MATCHED VERIFIED'].includes(value)) {
    return 'status-approved';
  }
  if (['REJECTED', 'FAILED', 'BLOCKED', 'FAILED DELIVERY', 'UNAVAILABLE'].includes(value)) {
    return 'status-rejected';
  }
  if (['OVERSPEEDING', 'OVER LIMIT'].includes(value)) {
    return 'status-overspeeding';
  }
  if (value.includes('PHYSICAL SPEED CALIBRATION UNAVAILABLE') || value.includes('CAMERA MOVEMENT')) {
    return 'status-pending-review';
  }
  return 'status-pending-review';
}

export function formatSpeed(value, digits = 1) {
  if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) {
    return '—';
  }
  return `${Number(value).toFixed(digits)} km/h`;
}

export function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

export function formatPlate(plate, plateStatus) {
  if (plate && String(plate).trim()) return String(plate);
  if (String(plateStatus || '').toUpperCase().includes('NEEDS REVIEW')) return 'NEEDS REVIEW';
  return 'UNREADABLE';
}

export function formatPoint(point) {
  if (!Array.isArray(point) || point.length < 2) return '—';
  return `(${Math.round(point[0])}, ${Math.round(point[1])})`;
}
