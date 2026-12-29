import { Crosshair, Eraser, Camera } from 'lucide-react';
import { useRef, useState } from 'react';

export function buildReferenceOptions({ distance, hfov, points }) {
  const options = {};
  const distanceText = String(distance ?? '').trim();
  const hfovText = String(hfov ?? '').trim();
  const pointList = Array.isArray(points) ? points.filter(Boolean) : [];

  if (hfovText !== '') {
    const value = Number(hfovText);
    if (!Number.isFinite(value) || value < 5 || value > 160) {
      throw new Error('Horizontal field of view (hfovDeg) must be between 5 and 160 degrees.');
    }
    options.hfovDeg = value;
  }

  if (distanceText === '' && pointList.length === 0) {
    return options;
  }

  if (distanceText === '' || pointList.length < 2) {
    throw new Error(
      'Reference distance needs both the measured metres and two road points. Fill both, or clear them to run without physical speed.'
    );
  }

  const distanceValue = Number(distanceText);
  if (!Number.isFinite(distanceValue) || distanceValue <= 0 || distanceValue > 1000) {
    throw new Error('Reference distance must be greater than 0 and at most 1000 metres.');
  }
  const cleanPoints = pointList.slice(0, 2).map((point) => {
    const x = Number(point[0]);
    const y = Number(point[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error('Reference road points must be numeric pixel coordinates.');
    }
    return [Math.round(x), Math.round(y)];
  });
  const pixelGap = Math.hypot(
    cleanPoints[0][0] - cleanPoints[1][0],
    cleanPoints[0][1] - cleanPoints[1][1]
  );
  if (pixelGap < 8) {
    throw new Error('The two reference road points are too close together (at least 8 pixels apart).');
  }

  options.referenceDistanceMetres = distanceValue;
  options.referencePoints = cleanPoints;
  return options;
}

function setPointAt(points, index, x, y) {
  const next = points.map((point) => [...point]);
  const clean = [Math.max(0, Math.round(x)), Math.max(0, Math.round(y))];
  if (index === 0) {
    next[0] = clean;
  } else if (index === 1) {
    next[1] = clean;
  }
  return next.filter(Boolean).slice(0, 2);
}

export default function ReferenceCalibration({
  distance,
  onDistanceChange,
  hfov,
  onHfovChange,
  points,
  onPointsChange,
  previewSrc,
  onCaptureFrame,
  captureLabel = 'Capture frame to pick road points',
  captureDisabled = false,
  disabled = false,
}) {
  const imgRef = useRef(null);
  const [naturalSize, setNaturalSize] = useState(null);
  const safePoints = Array.isArray(points) ? points : [];
  const p1 = safePoints[0] || ['', ''];
  const p2 = safePoints[1] || ['', ''];

  function handleImageClick(event) {
    if (disabled || !imgRef.current) return;
    const rect = imgRef.current.getBoundingClientRect();
    const naturalWidth = imgRef.current.naturalWidth || rect.width;
    const naturalHeight = imgRef.current.naturalHeight || rect.height;
    if (!rect.width || !rect.height) return;
    const x = Math.round((event.clientX - rect.left) * (naturalWidth / rect.width));
    const y = Math.round((event.clientY - rect.top) * (naturalHeight / rect.height));
    if (safePoints.length === 0) {
      onPointsChange([[x, y]]);
    } else if (safePoints.length === 1) {
      onPointsChange([safePoints[0], [x, y]]);
    } else {
      onPointsChange([[x, y]]);
    }
  }

  return (
    <details className="advanced-settings ref-calibration-box">
      <summary>
        <span>
          <Crosshair size={16} />
          Optional: physical speed calibration (reference distance)
        </span>
        <small className="muted-copy">Leave empty for automatic detection + plate OCR</small>
      </summary>
      <div className="advanced-settings-body">
        <p className="muted-copy ref-help-text">
          If no validated calibration exists for this camera, enter a real measured distance on a straight flat road
          between two visible road points (and optionally the camera&apos;s horizontal field of view) to establish metric km/h.
          Without a measured reference or a saved validated calibration, LaneLens still detects vehicles, tracks them and reads plates,
          but reports <strong>PHYSICAL SPEED CALIBRATION UNAVAILABLE</strong> instead of guessing speed.
        </p>
        <div className="ref-fields-grid">
          <label className="field-label">
            Reference distance (metres)
            <input
              className="text-input"
              type="number"
              min="0.1"
              max="1000"
              step="any"
              placeholder="e.g. 20"
              value={distance}
              disabled={disabled}
              onChange={(event) => onDistanceChange(event.target.value)}
            />
          </label>
          <label className="field-label">
            Camera horizontal FOV — hfovDeg (optional)
            <input
              className="text-input"
              type="number"
              min="5"
              max="160"
              step="any"
              placeholder="e.g. 60"
              value={hfov}
              disabled={disabled}
              onChange={(event) => onHfovChange(event.target.value)}
            />
          </label>
        </div>

        <div className="ref-points-grid">
          <label className="field-label">
            Point 1 X (px)
            <input
              className="text-input"
              type="number"
              placeholder="x1"
              value={p1[0]}
              disabled={disabled}
              onChange={(event) => {
                const x = event.target.value === '' ? 0 : Number(event.target.value);
                onPointsChange(setPointAt(safePoints, 0, x, Number(p1[1] || 0)));
              }}
            />
          </label>
          <label className="field-label">
            Point 1 Y (px)
            <input
              className="text-input"
              type="number"
              placeholder="y1"
              value={p1[1]}
              disabled={disabled}
              onChange={(event) => {
                const y = event.target.value === '' ? 0 : Number(event.target.value);
                onPointsChange(setPointAt(safePoints, 0, Number(p1[0] || 0), y));
              }}
            />
          </label>
          <label className="field-label">
            Point 2 X (px)
            <input
              className="text-input"
              type="number"
              placeholder="x2"
              value={p2[0]}
              disabled={disabled}
              onChange={(event) => {
                const x = event.target.value === '' ? 0 : Number(event.target.value);
                onPointsChange(setPointAt(safePoints, 1, x, Number(p2[1] || 0)));
              }}
            />
          </label>
          <label className="field-label">
            Point 2 Y (px)
            <input
              className="text-input"
              type="number"
              placeholder="y2"
              value={p2[1]}
              disabled={disabled}
              onChange={(event) => {
                const y = event.target.value === '' ? 0 : Number(event.target.value);
                onPointsChange(setPointAt(safePoints, 1, Number(p2[0] || 0), y));
              }}
            />
          </label>
        </div>

        <div className="ref-toolbar">
          {onCaptureFrame && (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={onCaptureFrame}
              disabled={disabled || captureDisabled}
            >
              <Camera size={14} />{captureLabel}
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-small"
            onClick={() => onPointsChange([])}
            disabled={disabled || safePoints.length === 0}
          >
            <Eraser size={14} />Clear points
          </button>
          <small className="muted-copy">
            {safePoints.length === 0 && 'Click a captured frame below or enter pixel coordinates (Point 1 of 2).'}
            {safePoints.length === 1 && 'Point 1 set. Click the second road point on the frame (or enter coordinates).'}
            {safePoints.length >= 2 && `Points: (${safePoints[0][0]}, ${safePoints[0][1]}) → (${safePoints[1][0]}, ${safePoints[1][1]}). Click image to restart selection.`}
          </small>
        </div>

        {previewSrc && (
          <div className="ref-preview-wrap">
            <img
              ref={imgRef}
              src={previewSrc}
              alt="Reference road point picker"
              onLoad={(event) => {
                const el = event.currentTarget;
                setNaturalSize({ w: el.naturalWidth || 1, h: el.naturalHeight || 1 });
              }}
              onClick={handleImageClick}
            />
            {naturalSize && (
              <OverlayPoints points={safePoints} width={naturalSize.w} height={naturalSize.h} />
            )}
          </div>
        )}
      </div>
    </details>
  );
}

function OverlayPoints({ points, width, height }) {
  const w = width;
  const h = height;
  return (
    <svg className="ref-points-svg" viewBox={`0 0 ${w} ${h}`}>
      {points.length === 2 && (
        <line
          x1={points[0][0]}
          y1={points[0][1]}
          x2={points[1][0]}
          y2={points[1][1]}
          stroke="#38bdf8"
          strokeWidth={Math.max(2, w / 320)}
          strokeDasharray={`${w / 80} ${w / 120}`}
        />
      )}
      {points.map((point, index) => (
        <g key={index}>
          <circle
            cx={point[0]}
            cy={point[1]}
            r={Math.max(6, w / 130)}
            fill={index === 0 ? '#22c55e' : '#f59e0b'}
            stroke="#ffffff"
            strokeWidth={Math.max(2, w / 400)}
          />
          <text
            x={point[0] + w / 60}
            y={point[1] - h / 50}
            fill="#ffffff"
            fontSize={Math.max(16, w / 45)}
            fontWeight="bold"
          >
            P{index + 1}
          </text>
        </g>
      ))}
    </svg>
  );
}
