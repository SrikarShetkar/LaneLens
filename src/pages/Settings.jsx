import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Camera, CheckCircle2, Save } from 'lucide-react';
import {
  calibrateCamera,
  createCamera,
  createRoadLimit,
  createRoadSegment,
  fetchCameraCalibration,
  fetchCameras,
  fetchRoadLimits,
  fetchRoadSegments,
  fetchSettings,
  updateSettings,
} from '../services/operationsService';

function settingsPayload(settings) {
  return {
    defaultSpeedLimitKmh:
      settings.defaultSpeedLimitKmh ?? settings.default_speed_limit_kmh ?? '',
    defaultLimitSource: settings.defaultLimitSource ?? settings.default_limit_source ?? '',
    defaultLimitEffectiveFrom:
      settings.defaultLimitEffectiveFrom ?? settings.default_limit_effective_from ?? '',
    detectionConfidence:
      settings.detectionConfidence ?? settings.detection_confidence ?? 0.25,
    ocrConfidence: settings.ocrConfidence ?? settings.ocr_confidence ?? 0.75,
  };
}

export default function Settings() {
  const canvasRef = useRef(null);
  const imageRef = useRef(null);
  const [cameras, setCameras] = useState([]);
  const [segments, setSegments] = useState([]);
  const [limits, setLimits] = useState([]);
  const [settings, setSettings] = useState({
    defaultSpeedLimitKmh: '',
    defaultLimitSource: '',
    defaultLimitEffectiveFrom: '',
    detectionConfidence: 0.25,
    ocrConfidence: 0.75,
  });
  const [cameraId, setCameraId] = useState('');
  const [cameraCode, setCameraCode] = useState('');
  const [cameraName, setCameraName] = useState('');
  const [cameraLocation, setCameraLocation] = useState('');
  const [sourceType, setSourceType] = useState('Webcam');
  const [sourceUri, setSourceUri] = useState('');
  const [roadSegmentId, setRoadSegmentId] = useState('');
  const [segmentName, setSegmentName] = useState('');
  const [segmentLocation, setSegmentLocation] = useState('');
  const [limitCategory, setLimitCategory] = useState('Car');
  const [limitKmh, setLimitKmh] = useState('');
  const [limitSource, setLimitSource] = useState('');
  const [limitEffectiveFrom, setLimitEffectiveFrom] = useState('');
  const [roadWidth, setRoadWidth] = useState('');
  const [roadLength, setRoadLength] = useState('');
  const [points, setPoints] = useState([]);
  const [referenceImage, setReferenceImage] = useState(null);
  const [calibration, setCalibration] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  async function load() {
    const [cameraData, segmentData, settingsData] = await Promise.all([
      fetchCameras(),
      fetchRoadSegments(),
      fetchSettings(),
    ]);
    setCameras(cameraData.cameras || []);
    setSegments(segmentData.segments || []);
    setSettings(settingsPayload(settingsData.settings || {}));
    if (!cameraId && cameraData.cameras?.length) {
      setCameraId(String(cameraData.cameras[0].id));
    }
  }

  async function loadLimits(id) {
    if (!id) {
      setLimits([]);
      return;
    }
    const data = await fetchRoadLimits(id);
    setLimits(data.limits || []);
  }

  async function loadCalibration(id) {
    if (!id) {
      setCalibration(null);
      return;
    }
    const data = await fetchCameraCalibration(id);
    setCalibration(data.calibration);
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, []);

  useEffect(() => {
    loadLimits(roadSegmentId).catch((err) => setError(err.message));
  }, [roadSegmentId]);

  useEffect(() => {
    loadCalibration(cameraId).catch((err) => setError(err.message));
  }, [cameraId]);

  function drawCanvas() {
    const canvas = canvasRef.current;
    const image = imageRef.current;
    if (!canvas || !image) return;
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0);
    points.forEach((point, index) => {
      context.fillStyle = '#2563eb';
      context.beginPath();
      context.arc(point.x, point.y, 10, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = '#ffffff';
      context.font = '700 16px Inter, sans-serif';
      context.fillText(String(index + 1), point.x - 5, point.y + 6);
    });
  }

  useEffect(() => {
    drawCanvas();
  }, [points, referenceImage]);

  function handleReference(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setReferenceImage(reader.result);
      setPoints([]);
    };
    reader.readAsDataURL(file);
  }

  function handleCanvasClick(event) {
    if (points.length >= 4) return;
    const canvas = canvasRef.current;
    const rect = canvas.getBoundingClientRect();
    setPoints((current) => [
      ...current,
      {
        x: (event.clientX - rect.left) * canvas.width / rect.width,
        y: (event.clientY - rect.top) * canvas.height / rect.height,
      },
    ]);
  }

  async function saveSettings(event) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    try {
      await updateSettings({
        defaultSpeedLimitKmh: settings.defaultSpeedLimitKmh
          ? Number(settings.defaultSpeedLimitKmh)
          : null,
        defaultLimitSource: settings.defaultLimitSource,
        defaultLimitEffectiveFrom: settings.defaultLimitEffectiveFrom,
        detectionConfidence: Number(settings.detectionConfidence),
        ocrConfidence: Number(settings.ocrConfidence),
      });
      setNotice('Settings saved.');
    } catch (err) {
      setError(err.message);
    }
  }

  async function submitCamera(event) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    try {
      await createCamera({
        cameraCode,
        name: cameraName,
        location: cameraLocation,
        sourceType,
        sourceUri,
        roadSegmentId: roadSegmentId ? Number(roadSegmentId) : null,
      });
      setCameraCode('');
      setCameraName('');
      setCameraLocation('');
      setSourceUri('');
      setNotice('Camera saved.');
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function submitSegment(event) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const data = await createRoadSegment({
        name: segmentName,
        location: segmentLocation,
      });
      setSegmentName('');
      setSegmentLocation('');
      setNotice('Road segment saved.');
      await load();
      setRoadSegmentId(String(data.segment.id));
    } catch (err) {
      setError(err.message);
    }
  }

  async function submitLimit(event) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    try {
      await createRoadLimit(roadSegmentId, {
        vehicleCategory: limitCategory,
        limitKmh: Number(limitKmh),
        source: limitSource,
        effectiveFrom: limitEffectiveFrom,
      });
      setLimitKmh('');
      setLimitSource('');
      setLimitEffectiveFrom('');
      setNotice('Road speed limit saved.');
      await loadLimits(roadSegmentId);
    } catch (err) {
      setError(err.message);
    }
  }

  async function saveCalibration() {
    setError(null);
    setNotice(null);
    if (!cameraId || points.length !== 4 || !roadWidth || !roadLength) {
      setError('Select a camera, four points, and known road dimensions.');
      return;
    }
    const width = Number(roadWidth);
    const length = Number(roadLength);
    if (!Number.isFinite(width) || !Number.isFinite(length) || width <= 0 || length <= 0) {
      setError('Road dimensions must be positive numbers.');
      return;
    }
    try {
      await calibrateCamera(cameraId, {
        imagePoints: points.map((point) => [point.x, point.y]),
        worldPoints: [
          [0, 0],
          [width, 0],
          [width, length],
          [0, length],
        ],
        imageWidth: canvasRef.current.width,
        imageHeight: canvasRef.current.height,
        calibratedBy: 'Administrator',
      });
      setNotice('Camera calibrated with a homography.');
      await load();
      await loadCalibration(cameraId);
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="operations-page">
      <header className="page-header">
        <div><span className="operations-eyebrow">Authorized setup</span><h1 className="page-title">Settings</h1></div>
      </header>
      {error && <div className="alert alert-error" role="alert"><AlertCircle size={18} />{error}</div>}
      {notice && <div className="alert alert-success" role="status"><CheckCircle2 size={18} />{notice}</div>}

      <div className="settings-grid">
        <form className="card settings-form" onSubmit={saveSettings}>
          <h2 className="card-title">Operating limits and thresholds</h2>
          <label className="field-label">Default speed limit (km/h)
            <input className="text-input" type="number" min="1" value={settings.defaultSpeedLimitKmh}
              onChange={(event) => setSettings({ ...settings, defaultSpeedLimitKmh: event.target.value })} />
          </label>
          <label className="field-label">Default limit source
            <input className="text-input" value={settings.defaultLimitSource}
              onChange={(event) => setSettings({ ...settings, defaultLimitSource: event.target.value })} />
          </label>
          <label className="field-label">Effective date
            <input className="text-input" type="date" value={settings.defaultLimitEffectiveFrom}
              onChange={(event) => setSettings({ ...settings, defaultLimitEffectiveFrom: event.target.value })} />
          </label>
          <label className="field-label">Detection confidence
            <input className="text-input" type="number" min="0.05" max="0.95" step="0.05"
              value={settings.detectionConfidence}
              onChange={(event) => setSettings({ ...settings, detectionConfidence: event.target.value })} />
          </label>
          <label className="field-label">OCR confidence threshold
            <input className="text-input" type="number" min="0" max="1" step="0.05"
              value={settings.ocrConfidence}
              onChange={(event) => setSettings({ ...settings, ocrConfidence: event.target.value })} />
          </label>
          <button className="btn btn-primary" type="submit"><Save size={16} />Save settings</button>
        </form>

        <form className="card settings-form" onSubmit={submitCamera}>
          <h2 className="card-title">Camera name and location</h2>
          <label className="field-label">Camera code
            <input className="text-input" value={cameraCode} onChange={(event) => setCameraCode(event.target.value)} required />
          </label>
          <label className="field-label">Camera name
            <input className="text-input" value={cameraName} onChange={(event) => setCameraName(event.target.value)} required />
          </label>
          <label className="field-label">Location
            <input className="text-input" value={cameraLocation} onChange={(event) => setCameraLocation(event.target.value)} />
          </label>
          <label className="field-label">Source type
            <select className="select-input" value={sourceType} onChange={(event) => setSourceType(event.target.value)}>
              <option>Webcam</option><option>RTSP</option><option>IP</option><option>Upload</option>
            </select>
          </label>
          {sourceType !== 'Webcam' && (
            <label className="field-label">Authorized source URI
              <input className="text-input" type="password" value={sourceUri}
                onChange={(event) => setSourceUri(event.target.value)} />
            </label>
          )}
          <label className="field-label">Road segment
            <select className="select-input" value={roadSegmentId} onChange={(event) => setRoadSegmentId(event.target.value)}>
              <option value="">Use default limit</option>
              {segments.map((segment) => <option key={segment.id} value={segment.id}>{segment.name}</option>)}
            </select>
          </label>
          <button className="btn btn-primary" type="submit"><Camera size={16} />Save camera</button>
        </form>

        <form className="card settings-form" onSubmit={submitSegment}>
          <h2 className="card-title">Road-specific speed limits</h2>
          <label className="field-label">Segment name
            <input className="text-input" value={segmentName} onChange={(event) => setSegmentName(event.target.value)} required />
          </label>
          <label className="field-label">Location
            <input className="text-input" value={segmentLocation} onChange={(event) => setSegmentLocation(event.target.value)} />
          </label>
          <button className="btn btn-secondary" type="submit">Create segment</button>
        </form>

        <form className="card settings-form" onSubmit={submitLimit}>
          <h2 className="card-title">Add effective road limit</h2>
          <label className="field-label">Road segment
            <select className="select-input" value={roadSegmentId} onChange={(event) => setRoadSegmentId(event.target.value)} required>
              <option value="">Select segment</option>
              {segments.map((segment) => <option key={segment.id} value={segment.id}>{segment.name}</option>)}
            </select>
          </label>
          <label className="field-label">Vehicle category
            <select className="select-input" value={limitCategory} onChange={(event) => setLimitCategory(event.target.value)}>
              <option>Car</option><option>Motorcycle</option><option>Bus</option><option>Truck</option><option>Other</option>
            </select>
          </label>
          <label className="field-label">Speed limit (km/h)
            <input className="text-input" type="number" min="1" value={limitKmh}
              onChange={(event) => setLimitKmh(event.target.value)} required />
          </label>
          <label className="field-label">Verified source
            <input className="text-input" value={limitSource} onChange={(event) => setLimitSource(event.target.value)} required />
          </label>
          <label className="field-label">Effective date
            <input className="text-input" type="date" value={limitEffectiveFrom}
              onChange={(event) => setLimitEffectiveFrom(event.target.value)} required />
          </label>
          <button className="btn btn-primary" type="submit" disabled={!roadSegmentId}>Save limit</button>
        </form>
      </div>

      <section className="card calibration-panel">
        <div className="card-header">
          <div><h2 className="card-title">Camera calibration</h2><p className="card-subtitle">Use a clear reference frame and four known road corners.</p></div>
          <span className={`status-badge ${calibration ? 'status-normal' : 'status-pending-review'}`}>
            {calibration ? 'CALIBRATED' : 'CALIBRATION REQUIRED'}
          </span>
        </div>
        <div className="calibration-grid">
          <div>
            <label className="field-label">Camera
              <select className="select-input" value={cameraId} onChange={(event) => setCameraId(event.target.value)}>
                {!cameras.length && <option value="">No configured camera</option>}
                {cameras.map((camera) => <option key={camera.id} value={camera.id}>{camera.name}</option>)}
              </select>
            </label>
            <label className="field-label">Reference image
              <input className="text-input" type="file" accept="image/jpeg,image/png" onChange={handleReference} />
            </label>
            <label className="field-label">Known road width (metres)
              <input className="text-input" type="number" min="0.1" step="0.1" value={roadWidth}
                onChange={(event) => setRoadWidth(event.target.value)} />
            </label>
            <label className="field-label">Known road length (metres)
              <input className="text-input" type="number" min="0.1" step="0.1" value={roadLength}
                onChange={(event) => setRoadLength(event.target.value)} />
            </label>
            <button className="btn btn-primary" type="button" onClick={saveCalibration}>
              <Save size={16} />Save calibration
            </button>
            <button className="btn btn-secondary" type="button" onClick={() => setPoints([])}>Reset points</button>
          </div>
          <div className="calibration-canvas-wrap">
            {!referenceImage ? (
              <p className="muted-copy">Upload a clear stationary-road reference image.</p>
            ) : (
              <>
                <img ref={imageRef} src={referenceImage} alt="Calibration reference" onLoad={drawCanvas} hidden />
                <canvas ref={canvasRef} onClick={handleCanvasClick} />
                <p className="muted-copy">Click four corners in order: top-left, top-right, bottom-right, bottom-left.</p>
              </>
            )}
          </div>
        </div>
      </section>

      <section className="card">
        <h2 className="card-title">Configured road limits</h2>
        {!limits.length ? (
          <p className="muted-copy">No limits configured for this road segment.</p>
        ) : (
          <div className="table-wrapper">
            <table className="data-table">
              <thead><tr><th>Category</th><th>Limit</th><th>Source</th><th>Effective</th></tr></thead>
              <tbody>{limits.map((limit) => (
                <tr key={limit.id}>
                  <td>{limit.vehicle_category}</td><td>{limit.limit_kmh} km/h</td>
                  <td>{limit.source}</td><td>{limit.effective_from}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
