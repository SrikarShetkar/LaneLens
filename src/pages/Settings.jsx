import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import ComplianceSettings from '../components/ComplianceSettings';
import {
  AlertCircle,
  Camera,
  CheckCircle2,
  ChevronDown,
  HardDrive,
  MapPin,
  Save,
  Server,
  Settings2,
  ShieldCheck,
  Video,
} from 'lucide-react';
import {
  createCamera,
  createRoadLimit,
  createRoadSegment,
  fetchBackendHealth,
  fetchCameraCalibration,
  fetchCameras,
  fetchProcessingHealth,
  fetchRoadLimits,
  fetchRoadSegments,
  fetchSettings,
  fetchStorageHealth,
  fetchValidationRecords,
  updateSettings,
  updateValidationRecord,
} from '../services/operationsService';

const today = () => new Date().toISOString().slice(0, 10);

function settingsPayload(settings) {
  return {
    defaultSpeedLimitKmh:
      settings.defaultSpeedLimitKmh ?? settings.default_speed_limit_kmh ?? '',
    defaultLimitSource:
      settings.defaultLimitSource ?? settings.default_limit_source ?? '',
    defaultLimitEffectiveFrom:
      settings.defaultLimitEffectiveFrom ??
      settings.default_limit_effective_from ??
      today(),
    detectionConfidence:
      settings.detectionConfidence ?? settings.detection_confidence ?? 0.25,
    ocrConfidence:
      settings.ocrConfidence ?? settings.ocr_confidence ?? 0.75,
  };
}

function parseJson(value) {
  if (!value) return null;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function statusClass(status) {
  if (['CONNECTED', 'LOADED', 'AVAILABLE', 'CONFIGURED', 'PASSED'].includes(status)) {
    return 'status-normal';
  }
  if (['DISCONNECTED', 'NOT LOADED', 'FAILED', 'INVALID'].includes(status)) {
    return 'status-rejected';
  }
  return 'status-pending-review';
}

export default function Settings() {
  const [segments, setSegments] = useState([]);
  const [limits, setLimits] = useState([]);
  const [cameras, setCameras] = useState([]);
  const [validationRecords, setValidationRecords] = useState([]);
  const [validationDrafts, setValidationDrafts] = useState({});
  const [settings, setSettings] = useState({
    defaultSpeedLimitKmh: '',
    defaultLimitSource: '',
    defaultLimitEffectiveFrom: today(),
    detectionConfidence: 0.25,
    ocrConfidence: 0.75,
  });
  const [cameraCode, setCameraCode] = useState('');
  const [cameraName, setCameraName] = useState('');
  const [cameraLocation, setCameraLocation] = useState('');
  const [sourceType, setSourceType] = useState('Webcam');
  const [sourceUri, setSourceUri] = useState('');
  const [cameraRoadSegmentId, setCameraRoadSegmentId] = useState('');
  const [segmentName, setSegmentName] = useState('');
  const [segmentLocation, setSegmentLocation] = useState('');
  const [limitRoadSegmentId, setLimitRoadSegmentId] = useState('');
  const [limitCategory, setLimitCategory] = useState('Car');
  const [limitKmh, setLimitKmh] = useState('');
  const [limitSource, setLimitSource] = useState('');
  const [limitEffectiveFrom, setLimitEffectiveFrom] = useState(today());
  const [selectedCalibrationCameraId, setSelectedCalibrationCameraId] = useState('');
  const [calibrationDetails, setCalibrationDetails] = useState(null);
  const [calibrationTest, setCalibrationTest] = useState(null);
  const [backendStatus, setBackendStatus] = useState('CHECKING');
  const [cvStatus, setCvStatus] = useState('CHECKING');
  const [modelStatus, setModelStatus] = useState('CHECKING');
  const [storageStatus, setStorageStatus] = useState('CHECKING');
  const [storageDetail, setStorageDetail] = useState('');
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const selectedCamera = cameras.find(
    (camera) => String(camera.id) === String(selectedCalibrationCameraId)
  );

  async function load() {
    const [segmentData, cameraData, settingsData, validationData] =
      await Promise.all([
        fetchRoadSegments(),
        fetchCameras(),
        fetchSettings(),
        fetchValidationRecords(),
      ]);
    setSegments(segmentData.segments || []);
    const nextCameras = cameraData.cameras || [];
    setCameras(nextCameras);
    setSettings(settingsPayload(settingsData.settings || {}));
    const records = validationData.records || [];
    setValidationRecords(records);
    setValidationDrafts(
      Object.fromEntries(
        records.map((record) => [
          record.key,
          {
            testStatus: record.testStatus,
            testType: record.testType,
            externalStatus: record.externalStatus,
            testedBy: record.testedBy || '',
            evidence: record.evidence || '',
            notes: record.notes || '',
          },
        ])
      )
    );
    if (!selectedCalibrationCameraId && nextCameras.length) {
      setSelectedCalibrationCameraId(String(nextCameras[0].id));
    }
  }

  async function refreshServiceStatus() {
    try {
      await fetchBackendHealth();
      setBackendStatus('CONNECTED');
    } catch (err) {
      setBackendStatus('DISCONNECTED');
      setError(err.message);
    }
    try {
      const cvHealth = await fetchProcessingHealth();
      setCvStatus(cvHealth.status === 'ok' ? 'CONNECTED' : 'DEGRADED');
      setModelStatus(cvHealth.modelLoaded ? 'LOADED' : 'NOT LOADED');
    } catch (err) {
      setCvStatus('DISCONNECTED');
      setModelStatus('UNKNOWN');
      setError(err.message);
    }
    try {
      const storageHealth = await fetchStorageHealth();
      setStorageStatus(
        storageHealth.evidenceStorageAvailable ? 'AVAILABLE' : 'UNAVAILABLE'
      );
      setStorageDetail('');
    } catch (err) {
      setStorageStatus('UNAVAILABLE');
      setStorageDetail(err.message);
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
      setCalibrationDetails(null);
      setCalibrationTest(null);
      return;
    }
    const data = await fetchCameraCalibration(id);
    const active = data.calibration;
    setCalibrationDetails(active);
    setCalibrationTest(parseJson(active?.test_result));
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
    refreshServiceStatus();
  }, []);

  useEffect(() => {
    loadLimits(limitRoadSegmentId).catch((err) => setError(err.message));
  }, [limitRoadSegmentId]);

  useEffect(() => {
    loadCalibration(selectedCalibrationCameraId).catch((err) =>
      setError(err.message)
    );
  }, [selectedCalibrationCameraId]);

  async function saveSettings(event) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const defaultLimit = settings.defaultSpeedLimitKmh
      ? Number(settings.defaultSpeedLimitKmh)
      : null;
    if (
      defaultLimit !== null &&
      (!Number.isFinite(defaultLimit) || defaultLimit <= 0 || defaultLimit > 350)
    ) {
      setError('Default speed limit must be greater than 0 and no more than 350 km/h.');
      return;
    }
    if (defaultLimit !== null && !settings.defaultLimitSource.trim()) {
      setError('Enter the verified source for the default speed limit.');
      return;
    }
    if (defaultLimit !== null && !settings.defaultLimitEffectiveFrom) {
      setError('Choose the effective date for the default speed limit.');
      return;
    }
    const detectionConfidence = Number(settings.detectionConfidence);
    const ocrConfidence = Number(settings.ocrConfidence);
    if (
      !Number.isFinite(detectionConfidence) ||
      detectionConfidence < 0.05 ||
      detectionConfidence > 0.95
    ) {
      setError('Detection confidence must be between 0.05 and 0.95.');
      return;
    }
    if (
      !Number.isFinite(ocrConfidence) ||
      ocrConfidence < 0 ||
      ocrConfidence > 1
    ) {
      setError('OCR confidence must be between 0 and 1.');
      return;
    }
    try {
      await updateSettings({
        defaultSpeedLimitKmh: defaultLimit,
        defaultLimitSource: settings.defaultLimitSource,
        defaultLimitEffectiveFrom: settings.defaultLimitEffectiveFrom,
        detectionConfidence,
        ocrConfidence,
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
    if (!/^[A-Za-z0-9_-]+$/.test(cameraCode.trim())) {
      setError('Camera code may contain only letters, numbers, hyphens, and underscores.');
      return;
    }
    if (!cameraName.trim()) {
      setError('Enter a camera name.');
      return;
    }
    if (
      ['RTSP', 'IP'].includes(sourceType) &&
      !sourceUri.trim()
    ) {
      setError(`Enter the authorized ${sourceType} source URI.`);
      return;
    }
    try {
      const data = await createCamera({
        cameraCode: cameraCode.trim(),
        name: cameraName.trim(),
        location: cameraLocation.trim(),
        sourceType,
        sourceUri: sourceUri.trim(),
        roadSegmentId: cameraRoadSegmentId
          ? Number(cameraRoadSegmentId)
          : null,
      });
      setCameraCode('');
      setCameraName('');
      setCameraLocation('');
      setSourceUri('');
      setNotice('Camera saved. Open Monitor to test the actual camera preview.');
      await load();
      setSelectedCalibrationCameraId(String(data.camera.id));
    } catch (err) {
      setError(err.message);
    }
  }

  async function submitSegment(event) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (!segmentName.trim()) {
      setError('Enter a road segment name.');
      return;
    }
    try {
      const data = await createRoadSegment({
        name: segmentName.trim(),
        location: segmentLocation.trim(),
      });
      setSegmentName('');
      setSegmentLocation('');
      setNotice('Road segment saved.');
      await load();
      setCameraRoadSegmentId(String(data.segment.id));
      setLimitRoadSegmentId(String(data.segment.id));
    } catch (err) {
      setError(err.message);
    }
  }

  async function submitLimit(event) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const limit = Number(limitKmh);
    if (!limitRoadSegmentId) {
      setError('Select a road segment before adding a speed limit.');
      return;
    }
    if (!Number.isFinite(limit) || limit <= 0 || limit > 350) {
      setError('Speed limit must be greater than 0 and no more than 350 km/h.');
      return;
    }
    if (!limitSource.trim()) {
      setError('Enter the verified source for this speed limit.');
      return;
    }
    if (!limitEffectiveFrom) {
      setError('Choose the effective date for this speed limit.');
      return;
    }
    try {
      await createRoadLimit(limitRoadSegmentId, {
        vehicleCategory: limitCategory,
        limitKmh: limit,
        source: limitSource.trim(),
        effectiveFrom: limitEffectiveFrom,
      });
      setLimitKmh('');
      setLimitSource('');
      setLimitEffectiveFrom(today());
      setNotice('Road speed limit saved.');
      await loadLimits(limitRoadSegmentId);
    } catch (err) {
      setError(err.message);
    }
  }

  function updateValidationDraft(key, field, value) {
    setValidationDrafts((current) => ({
      ...current,
      [key]: {
        ...current[key],
        [field]: value,
      },
    }));
  }

  async function saveValidation(key) {
    setError(null);
    setNotice(null);
    try {
      const data = await updateValidationRecord(key, validationDrafts[key]);
      setValidationRecords((current) =>
        current.map((record) => record.key === key ? data.record : record)
      );
      setValidationDrafts((current) => ({
        ...current,
        [key]: {
          testStatus: data.record.testStatus,
          testType: data.record.testType,
          externalStatus: data.record.externalStatus,
          testedBy: data.record.testedBy || '',
          evidence: data.record.evidence || '',
          notes: data.record.notes || '',
        },
      }));
      setNotice('Validation record saved.');
    } catch (err) {
      setError(err.message);
    }
  }

  const cameraConnectionStatus =
    selectedCamera?.source_type === 'Webcam'
      ? 'NOT TESTED'
      : selectedCamera?.status === 'Active'
        ? 'CONNECTED'
        : selectedCamera?.status || 'NOT CONFIGURED';
  const calibrationConfiguredStatus = calibrationDetails
    ? 'CONFIGURED'
    : 'NOT CONFIGURED';
  const calibrationTestStatus = calibrationTest?.passed ? 'PASSED' : 'NOT PASSED';
  const speedMeasurementStatus = calibrationTest?.passed
    ? 'READY FOR LIVE TEST'
    : 'NOT TESTED';

  return (
    <div className="operations-page guided-settings">
      <header className="page-header">
        <div>
          <span className="operations-eyebrow">Beginner-friendly setup</span>
          <h1 className="page-title">Settings</h1>
          <p className="card-subtitle">
            Follow the steps in order. LaneLens will show what is configured and what
            still needs a real camera test.
          </p>
        </div>
      </header>

      {error && (
        <div className="alert alert-error" role="alert">
          <AlertCircle size={18} />
          {error}
        </div>
      )}
      {notice && (
        <div className="alert alert-success" role="status">
          <CheckCircle2 size={18} />
          {notice}
        </div>
      )}

      <section className="card setup-overview">
        <div className="card-header">
          <div>
            <h2 className="card-title">Your setup status</h2>
            <p className="card-subtitle">
              These statuses come from saved configuration and live service checks.
            </p>
          </div>
          <button
            className="btn btn-secondary"
            type="button"
            onClick={refreshServiceStatus}
          >
            Refresh status
          </button>
        </div>
        <div className="guided-status-grid">
          {[
            ['Camera connected', cameraConnectionStatus],
            ['Backend connected', backendStatus],
            ['CV connected', cvStatus],
            ['YOLO model loaded', modelStatus],
            ['Calibration configured', calibrationConfiguredStatus],
            ['Calibration test passed', calibrationTestStatus],
            ['Speed measurement available', speedMeasurementStatus],
            ['Evidence storage', storageStatus],
          ].map(([label, status]) => (
            <div className="guided-status-item" key={label}>
              <span>{label}</span>
              <strong className={statusClass(status)}>{status}</strong>
            </div>
          ))}
        </div>
        {storageDetail && (
          <p className="muted-copy">Evidence storage error: {storageDetail}</p>
        )}
      </section>

      <section className="setup-steps" aria-label="Guided setup steps">
        {[
          '1. Add a camera',
          '2. Add a road segment',
          '3. Add a speed limit',
          '4. Calibrate the camera',
          '5. Test with a real vehicle',
        ].map((step) => (
          <span key={step}>{step}</span>
        ))}
      </section>

      <div className="guided-settings-grid">
        <form className="card guided-form" onSubmit={submitCamera}>
          <div className="guided-section-title">
            <Camera size={20} />
            <div>
              <h2>1. Camera configuration</h2>
              <p>
                Add a camera record for saving monitoring data. Browser camera preview
                is tested separately on Monitor.
              </p>
            </div>
          </div>
          <label className="field-label">
            Camera code
            <input
              className="text-input"
              value={cameraCode}
              onChange={(event) => setCameraCode(event.target.value)}
              placeholder="Example: FRONT-GATE-01"
              required
            />
            <small>
              A unique name used in records. Use letters, numbers, hyphens, or underscores.
            </small>
          </label>
          <label className="field-label">
            Camera name
            <input
              className="text-input"
              value={cameraName}
              onChange={(event) => setCameraName(event.target.value)}
              placeholder="Example: Front gate camera"
              required
            />
            <small>A friendly name shown in Monitor and reports.</small>
          </label>
          <label className="field-label">
            Location
            <input
              className="text-input"
              value={cameraLocation}
              onChange={(event) => setCameraLocation(event.target.value)}
              placeholder="Example: North entrance"
            />
            <small>Optional description of where the camera is mounted.</small>
          </label>
          <label className="field-label">
            Source type
            <select
              className="select-input"
              value={sourceType}
              onChange={(event) => setSourceType(event.target.value)}
            >
              <option>Webcam</option>
              <option>RTSP</option>
              <option>IP</option>
              <option>Upload</option>
            </select>
            <small>
              Choose Webcam for the physical browser camera. RTSP/IP requires an
              authorized source URI.
            </small>
          </label>
          {['RTSP', 'IP'].includes(sourceType) && (
            <label className="field-label">
              Authorized source URI
              <input
                className="text-input"
                type="password"
                value={sourceUri}
                onChange={(event) => setSourceUri(event.target.value)}
                required
              />
              <small>Enter only an authorized RTSP or IP camera address.</small>
            </label>
          )}
          <label className="field-label">
            Road segment
            <select
              className="select-input"
              value={cameraRoadSegmentId}
              onChange={(event) => setCameraRoadSegmentId(event.target.value)}
            >
              <option value="">Use default speed limit</option>
              {segments.map((segment) => (
                <option key={segment.id} value={segment.id}>
                  {segment.name}
                </option>
              ))}
            </select>
            <small>
              Optional. Select a road segment when this camera should use a road-specific
              limit.
            </small>
          </label>
          <button className="btn btn-primary" type="submit">
            <Camera size={16} />
            Save camera
          </button>
        </form>

        <form className="card guided-form" onSubmit={submitSegment}>
          <div className="guided-section-title">
            <MapPin size={20} />
            <div>
              <h2>2. Road segment configuration</h2>
              <p>
                Create a named road area so a verified speed limit can be associated with
                the camera.
              </p>
            </div>
          </div>
          <label className="field-label">
            Road segment name
            <input
              className="text-input"
              value={segmentName}
              onChange={(event) => setSegmentName(event.target.value)}
              placeholder="Example: North gate road"
              required
            />
            <small>A unique, recognizable name for this road area.</small>
          </label>
          <label className="field-label">
            Location or description
            <input
              className="text-input"
              value={segmentLocation}
              onChange={(event) => setSegmentLocation(event.target.value)}
              placeholder="Example: 100 metres before the gate"
            />
            <small>Optional details that help the reviewer identify the road.</small>
          </label>
          <button className="btn btn-secondary" type="submit">
            Create road segment
          </button>
        </form>

        <form className="card guided-form" onSubmit={submitLimit}>
          <div className="guided-section-title">
            <ShieldCheck size={20} />
            <div>
              <h2>3. Speed limit</h2>
              <p>
                Enter a verified limit for the selected road and vehicle category.
              </p>
            </div>
          </div>
          <label className="field-label">
            Road segment
            <select
              className="select-input"
              value={limitRoadSegmentId}
              onChange={(event) => setLimitRoadSegmentId(event.target.value)}
              required
            >
              <option value="">Select a road segment</option>
              {segments.map((segment) => (
                <option key={segment.id} value={segment.id}>
                  {segment.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field-label">
            Vehicle category
            <select
              className="select-input"
              value={limitCategory}
              onChange={(event) => setLimitCategory(event.target.value)}
            >
              <option>Car</option>
              <option>Motorcycle</option>
              <option>Bus</option>
              <option>Truck</option>
              <option>Other</option>
            </select>
          </label>
          <label className="field-label">
            Speed limit (km/h)
            <input
              className="text-input"
              type="number"
              min="1"
              max="350"
              step="1"
              value={limitKmh}
              onChange={(event) => setLimitKmh(event.target.value)}
              required
            />
            <small>Use a verified road limit, not an estimated value.</small>
          </label>
          <label className="field-label">
            Verified source
            <input
              className="text-input"
              value={limitSource}
              onChange={(event) => setLimitSource(event.target.value)}
              placeholder="Example: Official road sign or approved document"
              required
            />
          </label>
          <label className="field-label">
            Effective date
            <input
              className="text-input"
              type="date"
              value={limitEffectiveFrom}
              onChange={(event) => setLimitEffectiveFrom(event.target.value)}
              required
            />
          </label>
          <button
            className="btn btn-primary"
            type="submit"
            disabled={!limitRoadSegmentId}
          >
            Save speed limit
          </button>
        </form>

        <section className="card guided-form">
          <div className="guided-section-title">
            <Video size={20} />
            <div>
              <h2>4. Camera calibration</h2>
              <p>
                Calibration connects image pixels to measured real-world metres. It is
                required before speed measurement.
              </p>
            </div>
          </div>
          <label className="field-label">
            Camera to calibrate
            <select
              className="select-input"
              value={selectedCalibrationCameraId}
              onChange={(event) =>
                setSelectedCalibrationCameraId(event.target.value)
              }
            >
              <option value="">Select a camera</option>
              {cameras.map((camera) => (
                <option key={camera.id} value={camera.id}>
                  {camera.name} ({camera.camera_code})
                </option>
              ))}
            </select>
          </label>
          <div className="calibration-guidance">
            <p>
              On Monitor, start the actual camera, capture a fixed reference frame, click
              four road points in order, and enter dimensions measured with a tape or
              verified road markings.
            </p>
            <p>
              Calibration is only valid after the independent calibration test passes.
              Camera movement or a changed camera device invalidates it.
            </p>
          </div>
          <dl className="guided-calibration-status">
            <div>
              <dt>Calibration</dt>
              <dd>{calibrationDetails ? 'CONFIGURED' : 'NOT CONFIGURED'}</dd>
            </div>
            <div>
              <dt>Test result</dt>
              <dd>{calibrationTest?.passed ? 'PASSED' : 'NOT PASSED'}</dd>
            </div>
            <div>
              <dt>Image dimensions</dt>
              <dd>
                {calibrationDetails
                  ? `${calibrationDetails.image_width} × ${calibrationDetails.image_height}`
                  : '—'}
              </dd>
            </div>
          </dl>
          <Link className="btn btn-primary" to="/">
            Open Monitor calibration
          </Link>
        </section>
      </div>

      <section className="card guided-form">
        <div className="guided-section-title">
          <Server size={20} />
          <div>
            <h2>Computer vision and evidence storage</h2>
            <p>
              Check these real service states before starting camera detection or video
              processing.
            </p>
          </div>
        </div>
        <div className="service-status-grid">
          <div>
            <span>Backend</span>
            <strong className={statusClass(backendStatus)}>{backendStatus}</strong>
          </div>
          <div>
            <span>Computer vision</span>
            <strong className={statusClass(cvStatus)}>{cvStatus}</strong>
          </div>
          <div>
            <span>YOLO model</span>
            <strong className={statusClass(modelStatus)}>{modelStatus}</strong>
          </div>
          <div>
            <span>Evidence storage</span>
            <strong className={statusClass(storageStatus)}>{storageStatus}</strong>
          </div>
        </div>
        <button
          className="btn btn-secondary"
          type="button"
          onClick={refreshServiceStatus}
        >
          <Server size={16} />
          Recheck services
        </button>
      </section>

      <details className="card advanced-settings">
        <summary>
          <span>
            <Settings2 size={18} />
            Advanced computer vision settings
          </span>
          <ChevronDown size={18} />
        </summary>
        <div className="advanced-settings-body">
          <p>
            Ordinary users should leave these values at their safe defaults. Change them
            only when you understand their effect.
          </p>
          <form onSubmit={saveSettings}>
            <label className="field-label">
              Default speed limit (km/h)
              <input
                className="text-input"
                type="number"
                min="1"
                max="350"
                value={settings.defaultSpeedLimitKmh}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    defaultSpeedLimitKmh: event.target.value,
                  })
                }
              />
              <small>
                Used only when no road-specific limit applies. Leave blank if not needed.
              </small>
            </label>
            <label className="field-label">
              Default limit source
              <input
                className="text-input"
                value={settings.defaultLimitSource}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    defaultLimitSource: event.target.value,
                  })
                }
              />
              <small>Required when a default speed limit is entered.</small>
            </label>
            <label className="field-label">
              Default limit effective date
              <input
                className="text-input"
                type="date"
                value={settings.defaultLimitEffectiveFrom}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    defaultLimitEffectiveFrom: event.target.value,
                  })
                }
              />
            </label>
            <label className="field-label">
              Detection confidence
              <input
                className="text-input"
                type="number"
                min="0.05"
                max="0.95"
                step="0.05"
                value={settings.detectionConfidence}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    detectionConfidence: event.target.value,
                  })
                }
              />
              <small>
                Safe default: 0.25. Higher values detect fewer objects but with more
                confidence.
              </small>
            </label>
            <label className="field-label">
              OCR confidence threshold
              <input
                className="text-input"
                type="number"
                min="0"
                max="1"
                step="0.05"
                value={settings.ocrConfidence}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    ocrConfidence: event.target.value,
                  })
                }
              />
              <small>
                Safe default: 0.75. Lower values can accept more incorrect plate text.
              </small>
            </label>
            <button className="btn btn-primary" type="submit">
              <Save size={16} />
              Save advanced settings
            </button>
          </form>
        </div>
      </details>

      <section className="card validation-panel">
        <div className="card-header">
          <div>
            <h2 className="card-title">Implemented, tested, and external status</h2>
            <p className="card-subtitle">
              Code implementation is not a real-world test. A PASSED status requires a
              tester, evidence reference, and actual test execution.
            </p>
          </div>
        </div>
        <div className="validation-grid">
          {validationRecords.map((record) => {
            const draft = validationDrafts[record.key] || {};
            const testClass =
              record.testStatus === 'PASSED'
                ? 'status-normal'
                : record.testStatus === 'FAILED'
                  ? 'status-rejected'
                  : 'status-pending-review';
            return (
              <article className="validation-card" key={record.key}>
                <div className="validation-card-header">
                  <h3>{record.title}</h3>
                  <span className={`status-badge ${testClass}`}>
                    {record.testStatus}
                  </span>
                </div>
                <dl className="validation-status-list">
                  <div>
                    <dt>Implementation</dt>
                    <dd>{record.implementationStatus}</dd>
                  </div>
                  <div>
                    <dt>Test type</dt>
                    <dd>{record.testType}</dd>
                  </div>
                  <div>
                    <dt>External status</dt>
                    <dd>{record.externalStatus}</dd>
                  </div>
                  <div>
                    <dt>Tested at</dt>
                    <dd>
                      {record.testedAt
                        ? new Date(record.testedAt).toLocaleString()
                        : 'NOT TESTED'}
                    </dd>
                  </div>
                  <div>
                    <dt>Tester</dt>
                    <dd>{record.testedBy || '—'}</dd>
                  </div>
                </dl>
                <details>
                  <summary>Exact test procedure</summary>
                  <pre>{record.procedure}</pre>
                </details>
                <p className="validation-expected">
                  <strong>Expected result:</strong> {record.expectedResult}
                </p>
                <label className="field-label">
                  Test result
                  <select
                    className="select-input"
                    value={draft.testStatus || 'NOT TESTED'}
                    onChange={(event) =>
                      updateValidationDraft(
                        record.key,
                        'testStatus',
                        event.target.value
                      )
                    }
                  >
                    <option>NOT TESTED</option>
                    <option>PASSED</option>
                    <option>FAILED</option>
                  </select>
                </label>
                <label className="field-label">
                  Test type
                  <select
                    className="select-input"
                    value={draft.testType || 'NOT RECORDED'}
                    onChange={(event) =>
                      updateValidationDraft(
                        record.key,
                        'testType',
                        event.target.value
                      )
                    }
                  >
                    <option>NOT RECORDED</option>
                    <option>AUTOMATED</option>
                    <option>SYNTHETIC</option>
                    <option>REAL CAMERA</option>
                  </select>
                </label>
                <label className="field-label">
                  External configuration
                  <select
                    className="select-input"
                    value={draft.externalStatus || 'NOT CONFIGURED'}
                    onChange={(event) =>
                      updateValidationDraft(
                        record.key,
                        'externalStatus',
                        event.target.value
                      )
                    }
                  >
                    <option>NOT APPLICABLE</option>
                    <option>NOT CONFIGURED</option>
                    <option>CONFIGURED</option>
                    <option>EXTERNALLY UNVERIFIED</option>
                    <option>VERIFIED</option>
                  </select>
                </label>
                <label className="field-label">
                  Tester / organization
                  <input
                    className="text-input"
                    value={draft.testedBy || ''}
                    onChange={(event) =>
                      updateValidationDraft(
                        record.key,
                        'testedBy',
                        event.target.value
                      )
                    }
                  />
                </label>
                <label className="field-label">
                  Evidence reference
                  <input
                    className="text-input"
                    placeholder="Log, photo, video, ticket, or test report"
                    value={draft.evidence || ''}
                    onChange={(event) =>
                      updateValidationDraft(
                        record.key,
                        'evidence',
                        event.target.value
                      )
                    }
                  />
                </label>
                <label className="field-label">
                  Test notes
                  <textarea
                    className="textarea-input"
                    rows={3}
                    value={draft.notes || ''}
                    onChange={(event) =>
                      updateValidationDraft(record.key, 'notes', event.target.value)
                    }
                  />
                </label>
                <button
                  className="btn btn-secondary"
                  type="button"
                  onClick={() => saveValidation(record.key)}
                >
                  Save validation record
                </button>
              </article>
            );
          })}
        </div>
      </section>

      <ComplianceSettings />
    </div>
  );
}
