import { useEffect, useRef, useState } from 'react';
import {
  Camera,
  Loader2,
  Play,
  RotateCcw,
  Square,
  TriangleAlert,
} from 'lucide-react';
import {
  calibrateCamera,
  detectLiveFrame,
  fetchCameraCalibration,
  fetchCameras,
  fetchLiveDetections,
  fetchSettings,
  invalidateCameraCalibration,
  testCameraCalibration,
} from '../services/operationsService';

function statusClass(status) {
  if (status === 'streaming') return 'status-normal';
  if (status === 'error') return 'status-rejected';
  return 'status-pending-review';
}

export default function LiveMonitoring() {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const intervalRef = useRef(null);
  const processingRef = useRef(false);
  const sessionRef = useRef(null);
  const facingModeRef = useRef('environment');
  const cameraStableRef = useRef(false);
  const selectedDeviceRef = useRef('');
  const calibrationCanvasRef = useRef(null);
  const calibrationImageRef = useRef(null);
  const cameraSignatureRef = useRef(null);

  const [cameras, setCameras] = useState([]);
  const [cameraId, setCameraId] = useState('');
  const [devices, setDevices] = useState([]);
  const [selectedDevice, setSelectedDevice] = useState('');
  const [cameraStatus, setCameraStatus] = useState('idle');
  const [cameraMessage, setCameraMessage] = useState('Choose a configured camera and start the feed.');
  const [cameraStable, setCameraStable] = useState(false);
  const [detections, setDetections] = useState([]);
  const [speedMeasurements, setSpeedMeasurements] = useState([]);
  const [recent, setRecent] = useState([]);
  const [settings, setSettings] = useState(null);
  const [applicableLimit, setApplicableLimit] = useState(null);
  const [calibrationStatus, setCalibrationStatus] = useState('NOT CALIBRATED');
  const [violationCreated, setViolationCreated] = useState(false);
  const [error, setError] = useState(null);
  const [calibrationFrame, setCalibrationFrame] = useState(null);
  const [calibrationPoints, setCalibrationPoints] = useState([]);
  const [worldPoints, setWorldPoints] = useState(
    Array.from({ length: 4 }, () => ({ x: '', y: '' }))
  );
  const [testPoints, setTestPoints] = useState([]);
  const [testDistance, setTestDistance] = useState('');
  const [testElapsed, setTestElapsed] = useState('');
  const [testMode, setTestMode] = useState(false);
  const [calibrationDetails, setCalibrationDetails] = useState(null);
  const [calibrationTest, setCalibrationTest] = useState(null);
  const [calibrationBusy, setCalibrationBusy] = useState(false);
  const [calibrationVersion, setCalibrationVersion] = useState(null);
  const [speedChallanEnabled, setSpeedChallanEnabled] = useState(false);

  const selectedCamera = cameras.find((camera) => String(camera.id) === String(cameraId));

  async function loadData() {
    const [cameraData, settingsData, liveData] = await Promise.all([
      fetchCameras(),
      fetchSettings(),
      fetchLiveDetections(30),
    ]);
    const configured = cameraData.cameras || [];
    setCameras(configured);
    setSettings(settingsData.settings);
    setRecent(liveData.detections || []);
    if (!cameraId && configured.length) setCameraId(String(configured[0].id));
  }

  async function loadCalibration(id) {
    if (!id) {
      setCalibrationDetails(null);
      setCalibrationTest(null);
      setCalibrationVersion(null);
      setSpeedChallanEnabled(false);
      setCalibrationPoints([]);
      setWorldPoints(Array.from({ length: 4 }, () => ({ x: '', y: '' })));
      return;
    }
    const data = await fetchCameraCalibration(id);
    const active = data.calibration;
    setCalibrationDetails(active);
    setCalibrationVersion(active?.version || null);
    if (active?.calibration_points_json) {
      const pointsData = typeof active.calibration_points_json === 'string'
        ? JSON.parse(active.calibration_points_json)
        : active.calibration_points_json;
      setCalibrationPoints(
        (pointsData.imagePoints || []).map(([x, y]) => ({ x, y }))
      );
      setWorldPoints(
        (pointsData.worldPoints || []).map(([x, y]) => ({ x, y }))
      );
    }
    const testResult = active?.test_result
      ? (typeof active.test_result === 'string'
          ? JSON.parse(active.test_result)
          : active.test_result)
      : null;
    setCalibrationTest(testResult);
    setCalibrationStatus(
      active
        ? testResult?.passed
          ? cameraStable
            ? 'CALIBRATED'
            : 'CALIBRATION REQUIRED'
          : 'CALIBRATION TEST REQUIRED'
        : 'NOT CALIBRATED'
    );
    setSpeedChallanEnabled(Boolean(active && testResult?.passed && cameraStable));
  }

  async function enumerateDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const allDevices = await navigator.mediaDevices.enumerateDevices();
    const cameraDevices = allDevices.filter((device) => device.kind === 'videoinput');
    setDevices(cameraDevices);
    if (!selectedDevice && cameraDevices.length) {
      setSelectedDevice(cameraDevices[0].deviceId);
      selectedDeviceRef.current = cameraDevices[0].deviceId;
    }
  }

  function stopCamera() {
    if (intervalRef.current) window.clearInterval(intervalRef.current);
    intervalRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setCameraStatus('stopped');
    setCameraMessage('Camera stopped and released.');
    setDetections([]);
    setSpeedMeasurements([]);
  }

  function drawDetections(payload) {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext('2d');
    context.clearRect(0, 0, canvas.width, canvas.height);
    const scaleX = canvas.width / (payload.frameWidth || canvas.width);
    const scaleY = canvas.height / (payload.frameHeight || canvas.height);
    for (const detection of payload.detections || []) {
      const [x1, y1, x2, y2] = detection.bbox;
      const left = x1 * scaleX;
      const top = y1 * scaleY;
      const width = (x2 - x1) * scaleX;
      const height = (y2 - y1) * scaleY;
      context.strokeStyle = '#2563eb';
      context.lineWidth = 3;
      context.strokeRect(left, top, width, height);
      context.fillStyle = 'rgba(15, 23, 42, 0.92)';
      context.fillRect(left, Math.max(0, top - 26), width, 26);
      context.fillStyle = '#ffffff';
      context.font = '600 12px Inter, sans-serif';
      context.fillText(
        `#${detection.trackingId} ${detection.vehicleCategory}`,
        left + 5,
        Math.max(13, top - 9)
      );
    }
  }

  async function processFrame() {
    if (processingRef.current) return;
    const video = videoRef.current;
    if (!video || video.readyState < 2 || !cameraId) return;
    processingRef.current = true;
    try {
      const frameCanvas = document.createElement('canvas');
      frameCanvas.width = Math.min(video.videoWidth, 640);
      frameCanvas.height = Math.round(frameCanvas.width * video.videoHeight / video.videoWidth);
      frameCanvas.getContext('2d').drawImage(
        video,
        0,
        0,
        frameCanvas.width,
        frameCanvas.height
      );
      const payload = await detectLiveFrame({
        image: frameCanvas.toDataURL('image/jpeg', 0.72),
        cameraId: Number(cameraId),
        cameraLabel: selectedCamera?.name || 'Browser camera',
        confidence: settings?.detectionConfidence ?? 0.25,
        timestamp: new Date().toISOString(),
        sessionId: sessionRef.current,
        cameraStable: cameraStableRef.current,
        cameraSignature: cameraSignatureRef.current,
      });
      setDetections(payload.detections || []);
      setSpeedMeasurements(payload.speedMeasurements || []);
      setApplicableLimit(payload.applicableLimit || null);
      setCalibrationStatus(payload.calibrationStatus || 'NOT CALIBRATED');
      setCalibrationVersion(payload.calibrationVersion || null);
      setSpeedChallanEnabled(Boolean(payload.speedChallanEnabled));
      setCalibrationTest(payload.testResult || null);
      setViolationCreated(Boolean(payload.violationCreated));
      if (canvasRef.current) {
        canvasRef.current.width = video.videoWidth;
        canvasRef.current.height = video.videoHeight;
      }
      drawDetections(payload);
      const liveData = await fetchLiveDetections(30);
      setRecent(liveData.detections || []);
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      processingRef.current = false;
    }
  }

  async function startCamera() {
    if (!cameraId) {
      setCameraStatus('error');
      setCameraMessage('Configure a camera in Settings before starting.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraStatus('error');
      setCameraMessage('This browser does not support camera access.');
      return;
    }
    stopCamera();
    setCameraStatus('requesting');
    setCameraMessage('Requesting camera permission…');
    try {
      const constraints = selectedDeviceRef.current
        ? {
            deviceId: { exact: selectedDeviceRef.current },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          }
        : {
            facingMode: { ideal: facingModeRef.current },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          };
      const stream = await navigator.mediaDevices.getUserMedia({
        video: constraints,
        audio: false,
      });
      streamRef.current = stream;
      const videoTrack = stream.getVideoTracks()[0];
      const trackSettings = videoTrack?.getSettings?.() || {};
      cameraSignatureRef.current = {
        deviceId: trackSettings.deviceId || selectedDeviceRef.current || null,
        facingMode: trackSettings.facingMode || facingModeRef.current,
        width: trackSettings.width || null,
        height: trackSettings.height || null,
        zoom: trackSettings.zoom || null,
        orientation: trackSettings.deviceOrientation || null,
      };
      videoRef.current.srcObject = stream;
      await videoRef.current.play();
      sessionRef.current = crypto.randomUUID();
      await enumerateDevices();
      setCameraStatus('streaming');
      setCameraMessage('Live camera connected. Actual frames are being processed.');
      intervalRef.current = window.setInterval(processFrame, 700);
    } catch (err) {
      setCameraStatus('error');
      if (err.name === 'NotAllowedError') {
        setCameraMessage('Camera permission denied. Allow camera access in browser settings.');
      } else if (err.name === 'NotFoundError' || err.name === 'OverconstrainedError') {
        setCameraMessage('The selected camera is unavailable.');
      } else {
        setCameraMessage(err.message || 'Camera could not be started.');
      }
    }
  }

  async function switchCamera() {
    const wasStreaming = cameraStatus === 'streaming';
    const cameraIndex = devices.findIndex((device) => device.deviceId === selectedDevice);
    if (devices.length > 1 && cameraIndex >= 0) {
      const next = devices[(cameraIndex + 1) % devices.length];
      setSelectedDevice(next.deviceId);
      selectedDeviceRef.current = next.deviceId;
      facingModeRef.current = 'environment';
    } else {
      facingModeRef.current = facingModeRef.current === 'environment' ? 'user' : 'environment';
      setSelectedDevice('');
      selectedDeviceRef.current = '';
    }
    if (wasStreaming) {
      cameraSignatureRef.current = null;
      setCameraStable(false);
      setCalibrationStatus('CALIBRATION INVALID');
      setSpeedChallanEnabled(false);
      stopCamera();
      window.setTimeout(startCamera, 200);
    }
  }

    function drawCalibrationCanvas() {
      const canvas = calibrationCanvasRef.current;
      const image = calibrationImageRef.current;
      if (!canvas || !image || !image.naturalWidth) return;
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0);
      const points = testMode ? testPoints : calibrationPoints;
      points.forEach((point, index) => {
        context.fillStyle = testMode ? '#f59e0b' : '#2563eb';
        context.beginPath();
        context.arc(point.x, point.y, 10, 0, Math.PI * 2);
        context.fill();
        context.fillStyle = '#ffffff';
        context.font = '700 16px Inter, sans-serif';
        context.fillText(String(index + 1), point.x - 5, point.y + 6);
      });
    }

    function captureCalibrationFrame() {
      const video = videoRef.current;
      const canvas = calibrationCanvasRef.current;
      if (!video || video.readyState < 2 || !canvas) {
        setError('Start the camera and wait for a live frame before capturing.');
        return;
      }
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      setCalibrationFrame(canvas.toDataURL('image/jpeg', 0.92));
      setCalibrationPoints([]);
      setTestPoints([]);
      setTestMode(false);
      setError(null);
    }

    function handleCalibrationCanvasClick(event) {
      const canvas = calibrationCanvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const point = {
        x: (event.clientX - rect.left) * canvas.width / rect.width,
        y: (event.clientY - rect.top) * canvas.height / rect.height,
      };
      if (testMode) {
        setTestPoints((current) => current.length >= 2 ? [point] : [...current, point]);
      } else {
        setCalibrationPoints((current) => current.length >= 4 ? [point] : [...current, point]);
      }
    }

    function validQuadrilateral(points) {
      if (points.length !== 4) return false;
      const coordinates = points.map((point) => [point.x, point.y]);
      if (new Set(coordinates.map((point) => point.join(','))).size !== 4) return false;
      let sign = null;
      let area = 0;
      for (let index = 0; index < 4; index += 1) {
        const current = coordinates[index];
        const next = coordinates[(index + 1) % 4];
        const previous = coordinates[(index + 3) % 4];
        const cross = (
          (current[0] - previous[0]) * (next[1] - current[1]) -
          (current[1] - previous[1]) * (next[0] - current[0])
        );
        if (Math.abs(cross) < 1e-6) return false;
        if (sign === null) sign = Math.sign(cross);
        if (Math.sign(cross) !== sign) return false;
        area += current[0] * next[1] - next[0] * current[1];
      }
      return Math.abs(area) > 1e-6;
    }

    async function saveCalibration() {
      setError(null);
      if (!cameraId || !cameraSignatureRef.current) {
        setError('Start the selected camera before calibrating.');
        return;
      }
      if (!validQuadrilateral(calibrationPoints)) {
        setError('Select four distinct, convex quadrilateral points in order.');
        return;
      }
      const worldCoordinates = worldPoints.map((point) => [
        Number(point.x),
        Number(point.y),
      ]);
      if (worldCoordinates.some((point) => point.some((value) => !Number.isFinite(value)))) {
        setError('Enter real-world X/Y coordinates for every reference point.');
        return;
      }
      if (!validQuadrilateral(worldCoordinates.map(([x, y]) => ({ x, y })))) {
        setError('World coordinates must form a valid convex quadrilateral.');
        return;
      }
      const dimensions = worldCoordinates.flat();
      if (dimensions.some((value) => Math.abs(value) > 1000)) {
        setError('World coordinates exceed the supported 1000 metre range.');
        return;
      }
      setCalibrationBusy(true);
      try {
        await calibrateCamera(cameraId, {
          imagePoints: calibrationPoints.map((point) => [point.x, point.y]),
          worldPoints: worldCoordinates,
          imageWidth: calibrationCanvasRef.current.width,
          imageHeight: calibrationCanvasRef.current.height,
          cameraSignature: cameraSignatureRef.current,
          calibratedBy: 'Administrator',
        });
        await loadCalibration(cameraId);
        setCalibrationStatus('CALIBRATION TEST REQUIRED');
        setError(null);
      } catch (err) {
        setError(err.message);
      } finally {
        setCalibrationBusy(false);
      }
    }

    async function runCalibrationTest() {
      setError(null);
      if (!cameraId || testPoints.length !== 2 || !testDistance || !testElapsed) {
        setError('Select two test points and enter known distance and elapsed time.');
        return;
      }
      setCalibrationBusy(true);
      try {
        const data = await testCameraCalibration(cameraId, {
          testPoints: testPoints.map((point) => [point.x, point.y]),
          referenceDistanceMetres: Number(testDistance),
          referenceElapsedSeconds: Number(testElapsed),
        });
        setCalibrationTest(data.testResult);
        setCalibrationStatus(
          data.testResult.passed
            ? cameraStable
              ? 'CALIBRATED'
              : 'CALIBRATION REQUIRED'
            : 'CALIBRATION TEST FAILED'
        );
        setSpeedChallanEnabled(Boolean(data.testResult.passed && cameraStable));
        await loadCalibration(cameraId);
      } catch (err) {
        setError(err.message);
      } finally {
        setCalibrationBusy(false);
      }
    }

    async function invalidateCalibration() {
      setError(null);
      if (!cameraId) return;
      try {
        await invalidateCameraCalibration(cameraId);
        setCalibrationDetails(null);
        setCalibrationTest(null);
        setCalibrationVersion(null);
        setCalibrationStatus('CALIBRATION INVALID');
        setSpeedChallanEnabled(false);
        setCameraStable(false);
        setError(null);
      } catch (err) {
        setError(err.message);
      }
    }

  useEffect(() => {
    cameraStableRef.current = cameraStable;
    if (calibrationDetails && calibrationTest?.passed) {
      setCalibrationStatus(cameraStable ? 'CALIBRATED' : 'CALIBRATION REQUIRED');
      setSpeedChallanEnabled(cameraStable);
    }
  }, [cameraStable]);

  useEffect(() => {
    drawCalibrationCanvas();
  }, [calibrationFrame, calibrationPoints, testPoints, testMode]);

  useEffect(() => {
    loadCalibration(cameraId).catch((err) => setError(err.message));
  }, [cameraId]);

  useEffect(() => {
    loadData().catch((err) => setError(err.message));
    enumerateDevices().catch(() => {});
    if (navigator.mediaDevices) {
      navigator.mediaDevices.addEventListener('devicechange', enumerateDevices);
    }
    return () => {
      stopCamera();
      if (navigator.mediaDevices) {
        navigator.mediaDevices.removeEventListener('devicechange', enumerateDevices);
      }
    };
  }, []);

  const currentSpeed = speedMeasurements[0];
  const normal = currentSpeed && applicableLimit &&
    currentSpeed.speedKmh <= applicableLimit.limitKmh;

  return (
    <div className="operations-page">
      <header className="page-header">
        <div>
          <span className="operations-eyebrow">Actual camera workflow</span>
          <h1 className="page-title">Monitor</h1>
        </div>
        <span className={`status-badge ${statusClass(cameraStatus)}`}>
          {cameraStatus === 'streaming' ? 'CAMERA LIVE' : cameraStatus.toUpperCase()}
        </span>
      </header>

      {error && <div className="alert alert-error" role="alert"><TriangleAlert size={18} />{error}</div>}

      <div className="monitor-layout">
        <section className="camera-stage">
          <div className="camera-video-wrap">
            <video ref={videoRef} muted playsInline autoPlay />
            <canvas ref={canvasRef} className="detection-overlay" />
            {cameraStatus !== 'streaming' && (
              <div className="camera-overlay-message">
                <Camera size={32} />
                <strong>{cameraStatus === 'error' ? 'Camera unavailable' : 'Camera preview'}</strong>
                <span>{cameraMessage}</span>
              </div>
            )}
          </div>
          <div className="camera-controls">
            <label className="field-inline grow">
              <span>Camera</span>
              <select
                className="select-input"
                value={cameraId}
                onChange={(event) => setCameraId(event.target.value)}
                disabled={cameraStatus === 'streaming'}
              >
                {!cameras.length && <option value="">No configured camera</option>}
                {cameras.map((camera) => (
                  <option key={camera.id} value={camera.id}>
                    {camera.name} · {camera.calibrated ? 'CALIBRATED' : 'NOT CALIBRATED'}
                  </option>
                ))}
              </select>
            </label>
            {devices.length > 1 && (
              <label className="field-inline grow">
                <span>Device</span>
                <select
                  className="select-input"
                  value={selectedDevice}
                  onChange={(event) => {
                    setSelectedDevice(event.target.value);
                    selectedDeviceRef.current = event.target.value;
                  }}
                  disabled={cameraStatus === 'streaming'}
                >
                  {devices.map((device, index) => (
                    <option key={device.deviceId} value={device.deviceId}>
                      {device.label || `Camera ${index + 1}`}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button className="btn btn-primary" type="button" onClick={startCamera} disabled={cameraStatus === 'streaming'}>
              {cameraStatus === 'requesting' ? <Loader2 size={16} className="spinner" /> : <Play size={16} />}
              Start Camera
            </button>
            <button className="btn btn-danger" type="button" onClick={stopCamera} disabled={cameraStatus !== 'streaming'}>
              <Square size={16} />Stop Camera
            </button>
            <button className="btn btn-secondary" type="button" onClick={switchCamera}>
              <RotateCcw size={16} />Switch Camera
            </button>
          </div>
          <label className="stationary-check">
            <input
              type="checkbox"
              checked={cameraStable}
              onChange={(event) => setCameraStable(event.target.checked)}
            />
            Camera is mounted on a stationary road-facing setup
          </label>
          <p className="camera-status-copy">{cameraMessage}</p>
        </section>

        <aside className="monitor-sidebar">
          <section className="card">
            <h2 className="card-title">Live status</h2>
            <dl className="status-grid">
              <div><dt>Calibration</dt><dd>{calibrationStatus}</dd></div>
              <div><dt>Calibration version</dt><dd>{calibrationVersion || '—'}</dd></div>
              <div><dt>Reference points</dt><dd>{calibrationPoints.length} / 4</dd></div>
              <div><dt>Challan generation</dt><dd>{speedChallanEnabled ? 'ENABLED' : 'DISABLED'}</dd></div>
              <div><dt>Speed limit</dt><dd>{applicableLimit ? `${applicableLimit.limitKmh} km/h` : 'NOT CONFIGURED'}</dd></div>
              <div><dt>Vehicles detected</dt><dd>{detections.length}</dd></div>
              <div><dt>Detection status</dt><dd>{detections.length ? 'VEHICLE DETECTED' : 'NO VEHICLE'}</dd></div>
            </dl>
          </section>

          <section className="card">
            <h2 className="card-title">Measured speed</h2>
            {!cameraStable && <p className="muted-copy">A stationary camera setup is required for speed measurement.</p>}
            {!selectedCamera?.calibrated && <p className="muted-copy">CALIBRATION REQUIRED before speed can be measured.</p>}
            {currentSpeed ? (
              <div className="speed-result">
                <strong>{currentSpeed.speedKmh} km/h</strong>
                <span>{normal ? 'NORMAL' : 'VIOLATION CANDIDATE'}</span>
                <small>{Math.round(currentSpeed.confidence * 100)}% measurement confidence</small>
              </div>
            ) : (
              <p className="muted-copy">Reliable speed appears only after sufficient valid tracking measurements.</p>
            )}
            {violationCreated && <p className="alert alert-warning">Pending violation evidence created.</p>}
          </section>
        </aside>
      </div>

      <section className="card calibration-panel">
        <div className="card-header">
          <div>
            <h2 className="card-title">Camera calibration</h2>
            <p className="card-subtitle">
              Capture a fixed-camera road frame, select four road-surface corners, and enter
              their real-world coordinates.
            </p>
          </div>
          <span className={`status-badge ${speedChallanEnabled ? 'status-normal' : 'status-pending-review'}`}>
            {calibrationStatus}
          </span>
        </div>

        <div className="calibration-summary">
          <div><span>Camera calibrated</span><strong>{calibrationDetails ? 'YES' : 'NO'}</strong></div>
          <div><span>Reference points</span><strong>{calibrationPoints.length} / 4</strong></div>
          <div><span>Calibration date</span><strong>{calibrationDetails?.calibrated_at ? new Date(calibrationDetails.calibrated_at).toLocaleString() : '—'}</strong></div>
          <div><span>Calibration version</span><strong>{calibrationVersion || '—'}</strong></div>
          <div><span>Test measurement</span><strong>{calibrationTest ? `${calibrationTest.status} · ${calibrationTest.errorPercent}% error` : 'NOT TESTED'}</strong></div>
          <div><span>Speed challan generation</span><strong>{speedChallanEnabled ? 'ENABLED' : 'DISABLED'}</strong></div>
        </div>

        <div className="calibration-grid">
          <div>
            <button className="btn btn-primary" type="button" onClick={captureCalibrationFrame} disabled={cameraStatus !== 'streaming'}>
              <Camera size={16} />Capture calibration frame
            </button>
            <p className="muted-copy">
              The camera must be fixed, stationary, and at the exact position used for monitoring.
            </p>
            <label className="field-label">Real-world coordinates (metres)</label>
            {worldPoints.map((point, index) => (
              <div className="world-coordinate-row" key={index}>
                <span>Point {index + 1}</span>
                <input
                  className="text-input"
                  type="number"
                  step="0.01"
                  placeholder="X"
                  value={point.x}
                  onChange={(event) => setWorldPoints((current) =>
                    current.map((item, itemIndex) =>
                      itemIndex === index ? { ...item, x: event.target.value } : item
                    )
                  )}
                />
                <input
                  className="text-input"
                  type="number"
                  step="0.01"
                  placeholder="Y"
                  value={point.y}
                  onChange={(event) => setWorldPoints((current) =>
                    current.map((item, itemIndex) =>
                      itemIndex === index ? { ...item, y: event.target.value } : item
                    )
                  )}
                />
              </div>
            ))}
            <button className="btn btn-primary" type="button" onClick={saveCalibration} disabled={calibrationBusy}>
              Save calibration
            </button>
            <button className="btn btn-secondary" type="button" onClick={invalidateCalibration}>
              Camera moved / zoom changed — invalidate
            </button>
          </div>

          <div className="calibration-canvas-wrap">
            {!calibrationFrame ? (
              <p className="muted-copy">Capture a live road frame to begin calibration.</p>
            ) : (
              <>
                <img
                  ref={calibrationImageRef}
                  src={calibrationFrame}
                  alt="Captured road calibration frame"
                  onLoad={drawCalibrationCanvas}
                  hidden
                />
                <canvas ref={calibrationCanvasRef} onClick={handleCalibrationCanvasClick} />
                <p className="muted-copy">
                  Click four corners in order: top-left, top-right, bottom-right, bottom-left.
                  The selected points must form a convex quadrilateral.
                </p>
              </>
            )}
          </div>
        </div>

        <div className="calibration-test-panel">
          <h3>Independent calibration test</h3>
          <p className="muted-copy">
            Move a reference object over a known measured distance. Select its start and end
            positions on the captured frame and enter the independent distance and elapsed time.
          </p>
          <div className="calibration-test-controls">
            <button className="btn btn-secondary" type="button" onClick={() => {
              setTestMode(false);
              setCalibrationPoints([]);
            }}>
              Select calibration points
            </button>
            <button className="btn btn-secondary" type="button" onClick={() => {
              setTestMode(true);
              setTestPoints([]);
            }}>
              Select test start/end points
            </button>
            <label className="field-label">Known distance (metres)
              <input className="text-input" type="number" min="0.01" step="0.01" value={testDistance}
                onChange={(event) => setTestDistance(event.target.value)} />
            </label>
            <label className="field-label">Elapsed time (seconds)
              <input className="text-input" type="number" min="0.01" step="0.01" value={testElapsed}
                onChange={(event) => setTestElapsed(event.target.value)} />
            </label>
            <button className="btn btn-primary" type="button" onClick={runCalibrationTest} disabled={calibrationBusy}>
              Run test
            </button>
          </div>
          {calibrationTest && (
            <div className={`calibration-test-result ${calibrationTest.passed ? 'passed' : 'failed'}`}>
              <strong>{calibrationTest.status}</strong>
              <span>Estimated: {calibrationTest.estimatedSpeedKmh} km/h</span>
              <span>Reference: {calibrationTest.referenceSpeedKmh} km/h</span>
              <span>Error: {calibrationTest.errorPercent}%</span>
            </div>
          )}
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <div><h2 className="card-title">Recent detection events</h2><p className="card-subtitle">Actual persisted camera detections</p></div>
        </div>
        {!recent.length ? (
          <div className="empty-state compact"><h3>No detections yet</h3><p>Start the camera and point it at moving vehicles.</p></div>
        ) : (
          <div className="table-wrapper">
            <table className="data-table">
              <thead><tr><th>Vehicle</th><th>Tracking</th><th>Speed</th><th>Confidence</th><th>Time</th></tr></thead>
              <tbody>
                {recent.map((item) => (
                  <tr key={item.id}>
                    <td>{item.vehicle_category}</td>
                    <td>#{item.tracking_id}</td>
                    <td>{item.measured_speed_kmh == null ? '—' : `${item.measured_speed_kmh} km/h`}</td>
                    <td>{item.confidence ? `${Math.round(item.confidence * 100)}%` : '—'}</td>
                    <td>{item.timestamp}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
