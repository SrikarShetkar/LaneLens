import { useEffect, useRef, useState } from 'react';
import {
  Camera,
  ChevronDown,
  Loader2,
  Play,
  RotateCcw,
  ScanLine,
  Square,
  TriangleAlert,
} from 'lucide-react';
import VideoValidation from './VideoValidation';
import {
  calibrateCamera,
  detectLiveFrame,
  fetchCameraCalibration,
  fetchBackendHealth,
  fetchCameras,
  fetchLiveDetections,
  fetchSettings,
  fetchProcessingHealth,
  invalidateCameraCalibration,
  testCameraCalibration,
} from '../services/operationsService';

function statusClass(status) {
  if (status === 'streaming') return 'status-normal';
  if (status === 'error') return 'status-rejected';
  return 'status-pending-review';
}

const CALIBRATION_POINT_LABELS = [
  'Top-left',
  'Top-right',
  'Bottom-right',
  'Bottom-left',
];

function calibrationPointOrderError(points) {
  if (points.length !== 4) return 'Click four points before saving calibration.';
  const [topLeft, topRight, bottomRight, bottomLeft] = points;
  if (
    topLeft.x >= topRight.x ||
    topLeft.y >= bottomLeft.y ||
    topRight.y >= bottomRight.y ||
    bottomLeft.x >= bottomRight.x
  ) {
    return 'Point order is incorrect. Click top-left, top-right, bottom-right, then bottom-left.';
  }
  return null;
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
  const [testReferenceSpeed, setTestReferenceSpeed] = useState('');
  const [testIndependentElapsed, setTestIndependentElapsed] = useState('');
  const [testMode, setTestMode] = useState(false);
  const [showVideoValidation, setShowVideoValidation] = useState(false);
  const [calibrationDetails, setCalibrationDetails] = useState(null);
  const [calibrationTest, setCalibrationTest] = useState(null);
  const [calibrationFrameDimensions, setCalibrationFrameDimensions] =
    useState(null);
  const [roadWidthMetres, setRoadWidthMetres] = useState('');
  const [roadLengthMetres, setRoadLengthMetres] = useState('');
  const [calibrationPointError, setCalibrationPointError] = useState(null);
  const [calibrationBusy, setCalibrationBusy] = useState(false);
  const [calibrationAction, setCalibrationAction] = useState(null);
  const [calibrationVersion, setCalibrationVersion] = useState(null);
  const [speedChallanEnabled, setSpeedChallanEnabled] = useState(false);
  const [cameraMotionStatus, setCameraMotionStatus] = useState('INSUFFICIENT DATA');
  const [backendStatus, setBackendStatus] = useState('checking');
  const [cvStatus, setCvStatus] = useState('checking');
  const [modelStatus, setModelStatus] = useState('checking');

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

  async function refreshServiceStatus() {
    try {
      await fetchBackendHealth();
      setBackendStatus('connected');
    } catch {
      setBackendStatus('disconnected');
    }
    try {
      const cvHealth = await fetchProcessingHealth();
      setCvStatus(cvHealth.status === 'ok' ? 'connected' : 'degraded');
      setModelStatus(cvHealth.modelLoaded ? 'loaded' : 'not loaded');
    } catch (err) {
      setCvStatus('disconnected');
      setModelStatus('unknown');
      setError(err.message);
    }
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
            ? 'CAMERA MOTION UNKNOWN'
            : 'CALIBRATION REQUIRED'
          : 'CALIBRATION TEST REQUIRED'
        : 'NOT CALIBRATED'
    );
    setSpeedChallanEnabled(false);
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
    setCameraMotionStatus('INSUFFICIENT DATA');
    setCameraStable(false);
    cameraStableRef.current = false;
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
      const lowConfidence = Number(detection.confidence) < 0.5;
      context.strokeStyle = lowConfidence ? '#f59e0b' : '#2563eb';
      context.lineWidth = lowConfidence ? 2 : 3;
      context.strokeRect(left, top, width, height);
      const plate = detection.plateAggregate?.registrationNumber ||
        detection.ocr?.registrationNumber || '';
      context.fillStyle = 'rgba(15, 23, 42, 0.92)';
      context.fillRect(left, Math.max(0, top - 26), Math.max(width, 210), 26);
      context.fillStyle = '#ffffff';
      context.font = '600 12px Inter, sans-serif';
      context.fillText(
        `#${detection.trackingId} ${detection.vehicleCategory}${lowConfidence ? ' · LOW' : ''}`,
        left + 5,
        Math.max(13, top - 17)
      );
      if (plate) {
        context.font = '600 11px Inter, sans-serif';
        context.fillText(`PLATE ${plate}`, left + 5, Math.max(13, top - 5));
      }
    }
  }

  async function processFrame() {
    if (processingRef.current) return;
    const video = videoRef.current;
    if (!video || video.readyState < 2) return;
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
        cameraId: cameraId ? Number(cameraId) : null,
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
      setCameraMotionStatus(payload.cameraMotionStatus || 'INSUFFICIENT DATA');
      if (payload.calibrationInvalidated) {
        setCalibrationDetails(null);
        setCalibrationTest(null);
        setCalibrationVersion(null);
        setCameraStable(false);
      }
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
      if (!videoTrack) {
        stream.getTracks().forEach((track) => track.stop());
        throw new Error('No camera video track was returned.');
      }
      videoTrack.addEventListener('ended', () => {
        streamRef.current = null;
        if (videoRef.current) videoRef.current.srcObject = null;
        setCameraStatus('error');
        setCameraMessage('The camera disconnected. Reconnect it and restart the camera.');
        setDetections([]);
        setSpeedMeasurements([]);
      });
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
      } else if (err.name === 'NotReadableError') {
        setCameraMessage('The camera is already in use by another application.');
      } else if (err.name === 'SecurityError') {
        setCameraMessage('Camera access is blocked. Use localhost or HTTPS.');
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
      setCameraMotionStatus('INSUFFICIENT DATA');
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
      if (points.length === 4) {
        context.beginPath();
        context.moveTo(points[0].x, points[0].y);
        points.slice(1).forEach((point) => context.lineTo(point.x, point.y));
        context.closePath();
        context.fillStyle = 'rgba(37, 99, 235, 0.12)';
        context.fill();
        context.strokeStyle = '#2563eb';
        context.lineWidth = 3;
        context.stroke();
      }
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
      if (!video || video.readyState < 2) {
        setError('Start the camera and wait for a live frame before capturing.');
        return;
      }
      const canvas = document.createElement('canvas');
      canvas.width = Math.min(video.videoWidth, 640);
      canvas.height = Math.round(canvas.width * video.videoHeight / video.videoWidth);
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      setCalibrationFrame(canvas.toDataURL('image/jpeg', 0.92));
      setCalibrationFrameDimensions({
        width: canvas.width,
        height: canvas.height,
      });
      setCalibrationPoints([]);
      setTestPoints([]);
      setTestMode(false);
      setCalibrationPointError(null);
      setRoadWidthMetres('');
      setRoadLengthMetres('');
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
        setTestPoints((current) => {
          const duplicate = current.some(
            (item) => Math.hypot(item.x - point.x, item.y - point.y) < 2
          );
          if (duplicate) {
            setCalibrationPointError('Choose two different test points.');
            return current;
          }
          setCalibrationPointError(null);
          return current.length >= 2 ? [point] : [...current, point];
        });
      } else {
        setCalibrationPoints((current) => {
          const duplicate = current.some(
            (item) => Math.hypot(item.x - point.x, item.y - point.y) < 2
          );
          if (duplicate) {
            setCalibrationPointError('Choose four distinct points.');
            return current;
          }
          const next =
            current.length >= 4 ? [point] : [...current, point];
          setCalibrationPointError(
            next.length === 4 ? calibrationPointOrderError(next) : null
          );
          return next;
        });
      }
    }

    function applyMeasuredDimensions() {
      const width = Number(roadWidthMetres);
      const length = Number(roadLengthMetres);
      if (
        !Number.isFinite(width) ||
        !Number.isFinite(length) ||
        width <= 0 ||
        length <= 0
      ) {
        setError(
          'Enter positive measured road width and length in metres. Do not estimate them.'
        );
        return;
      }
      setWorldPoints([
        { x: '0', y: '0' },
        { x: String(width), y: '0' },
        { x: String(width), y: String(length) },
        { x: '0', y: String(length) },
      ]);
      setError(null);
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
      if (!calibrationFrame || !calibrationFrameDimensions) {
        setError('Capture a live reference frame before saving calibration.');
        return;
      }
      if (!cameraId || !cameraSignatureRef.current) {
        setError('Select a camera and start its actual camera preview before calibrating.');
        return;
      }
      const pointOrderError = calibrationPointOrderError(calibrationPoints);
      if (pointOrderError) {
        setError(pointOrderError);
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
      const canvas = calibrationCanvasRef.current;
      if (
        !canvas ||
        canvas.width !== calibrationFrameDimensions.width ||
        canvas.height !== calibrationFrameDimensions.height
      ) {
        setError(
          'The reference image dimensions changed. Capture the frame again before saving.'
        );
        return;
      }
      if (
        calibrationPoints.some(
          (point) =>
            point.x < 0 ||
            point.y < 0 ||
            point.x > canvas.width ||
            point.y > canvas.height
        )
      ) {
        setError('Image coordinates are outside the captured reference image.');
        return;
      }
      setCalibrationBusy(true);
      setCalibrationAction('save');
      try {
        const calibrationResult = await calibrateCamera(cameraId, {
          imagePoints: calibrationPoints.map((point) => [point.x, point.y]),
          worldPoints: worldCoordinates,
          imageWidth: calibrationCanvasRef.current.width,
          imageHeight: calibrationCanvasRef.current.height,
          cameraSignature: cameraSignatureRef.current,
          calibratedBy: 'Administrator',
          roadDimensions: {
            widthMetres: Number(roadWidthMetres),
            lengthMetres: Number(roadLengthMetres),
          },
        });
        setCalibrationVersion(calibrationResult.calibration?.version || null);
        await loadCalibration(cameraId);
        setCalibrationStatus('CALIBRATION TEST REQUIRED');
        setError(null);
      } catch (err) {
        setError(err.message);
      } finally {
        setCalibrationBusy(false);
        setCalibrationAction(null);
      }
    }

    async function runCalibrationTest() {
      setError(null);
      if (!cameraId || testPoints.length !== 2 || !testDistance || !testElapsed) {
        setError('Select two test points and enter known distance and elapsed time.');
        return;
      }
      if (
        Math.hypot(
          testPoints[0].x - testPoints[1].x,
          testPoints[0].y - testPoints[1].y
        ) < 2
      ) {
        setError('Choose two different start and end points.');
        return;
      }
      const referenceSpeed = Number(testReferenceSpeed);
      const independentElapsed = testIndependentElapsed
        ? Number(testIndependentElapsed)
        : null;
      if (!Number.isFinite(referenceSpeed) || referenceSpeed <= 0) {
        setError('Enter the independently measured reference speed in km/h.');
        return;
      }
      if (
        independentElapsed !== null &&
        (!Number.isFinite(independentElapsed) || independentElapsed <= 0)
      ) {
        setError('Independent elapsed time must be positive.');
        return;
      }
      setCalibrationBusy(true);
      setCalibrationAction('test');
      try {
        const data = await testCameraCalibration(cameraId, {
          testPoints: testPoints.map((point) => [point.x, point.y]),
          referenceDistanceMetres: Number(testDistance),
          referenceElapsedSeconds: Number(testElapsed),
          referenceSpeedKmh: referenceSpeed,
          independentElapsedSeconds: independentElapsed,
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
        setCalibrationAction(null);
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
      const motionStable = cameraMotionStatus === 'STABLE';
      setCalibrationStatus(
        cameraStable
          ? motionStable
            ? 'CALIBRATED'
            : 'CAMERA MOTION UNKNOWN'
          : 'CALIBRATION REQUIRED'
      );
      setSpeedChallanEnabled(cameraStable && motionStable);
    } else {
      setSpeedChallanEnabled(false);
    }
  }, [cameraStable, cameraMotionStatus, calibrationDetails, calibrationTest]);

  useEffect(() => {
    drawCalibrationCanvas();
  }, [calibrationFrame, calibrationPoints, testPoints, testMode]);

  useEffect(() => {
    loadCalibration(cameraId).catch((err) => setError(err.message));
  }, [cameraId]);

  useEffect(() => {
    loadData().catch((err) => setError(err.message));
    refreshServiceStatus();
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
          <span className="operations-eyebrow">Camera and video input</span>
          <h1 className="page-title">MONITOR</h1>
        </div>
        <div className="header-actions">
          <button
            className="btn btn-secondary"
            type="button"
            onClick={() => setShowVideoValidation((value) => !value)}
            aria-expanded={showVideoValidation}
          >
            <ScanLine size={16} />Video validation
            <ChevronDown size={14} className={showVideoValidation ? 'rotate' : ''} />
          </button>
          <span className={`status-badge ${statusClass(cameraStatus)}`}>
            {cameraStatus === 'streaming' ? 'WORKING' : cameraStatus === 'error' ? 'FAILED' : 'NOT TESTED'}
          </span>
        </div>
      </header>

      {error && <div className="alert alert-error" role="alert"><TriangleAlert size={18} />{error}</div>}

      {showVideoValidation && (
        <section className="card validation-panel" aria-label="Recorded video validation">
          <div className="card-header">
            <div>
              <h2 className="card-title">Recorded video validation</h2>
              <p className="card-subtitle">
                Use this input workflow to confirm the camera stayed still before processing
                an uploaded video for speed. A stable result is required for enforcement.
              </p>
            </div>
            <button className="btn btn-secondary" type="button" onClick={() => setShowVideoValidation(false)}>
              Close
            </button>
          </div>
          <VideoValidation />
        </section>
      )}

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
            <button className="btn btn-primary" type="button" onClick={startCamera} disabled={cameraStatus === 'streaming' || !cameraId}>
              {cameraStatus === 'requesting' ? <Loader2 size={16} className="spinner" /> : <Play size={16} />}
              Start Camera
            </button>
            <button className="btn btn-danger" type="button" onClick={stopCamera} disabled={cameraStatus !== 'streaming'}>
              <Square size={16} />Stop Camera
            </button>
            <button className="btn btn-secondary" type="button" onClick={switchCamera} disabled={cameraStatus !== 'streaming'}>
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
            <h2 className="card-title">Service status</h2>
            <dl className="status-grid">
              <div><dt>Backend</dt><dd>{backendStatus.toUpperCase()}</dd></div>
              <div><dt>Computer vision</dt><dd>{cvStatus.toUpperCase()}</dd></div>
              <div><dt>YOLO model</dt><dd>{modelStatus.toUpperCase()}</dd></div>
              <div><dt>Camera</dt><dd>{cameraStatus === 'streaming' ? 'CONNECTED' : cameraStatus.toUpperCase()}</dd></div>
            </dl>
            <button className="btn btn-secondary" type="button" onClick={refreshServiceStatus}>
              Refresh service status
            </button>
          </section>
          <section className="card">
            <h2 className="card-title">Live status</h2>
            <dl className="status-grid">
              <div><dt>Calibration</dt><dd>{calibrationStatus}</dd></div>
              <div><dt>Calibration version</dt><dd>{calibrationVersion || '—'}</dd></div>
              <div><dt>Camera motion</dt><dd>{cameraMotionStatus}</dd></div>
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
            {cameraMotionStatus === 'MOVEMENT DETECTED' && (
              <p className="alert alert-warning">
                Camera movement detected. Speed and challan generation are disabled.
              </p>
            )}
            {cameraMotionStatus === 'INSUFFICIENT DATA' && cameraStable && (
              <p className="muted-copy">
                Camera-motion status is not yet reliable. Keep the camera stationary and allow several frames.
              </p>
            )}
            {!selectedCamera?.calibrated && <p className="muted-copy">CALIBRATION REQUIRED before speed can be measured.</p>}
            {currentSpeed ? (
              <div className="speed-result">
                <strong>{currentSpeed.speedKmh} km/h</strong>
                <span>{normal ? 'NORMAL' : 'VIOLATION CANDIDATE'}</span>
                <small>{Math.round(currentSpeed.confidence * 100)}% measurement confidence</small>
              </div>
            ) : (
              <p className="muted-copy">
                {detections[0]?.speedUnavailableReason ||
                  'Reliable speed appears only after sufficient valid tracking measurements.'}
              </p>
            )}
            {detections[0] && (
              <div className="plate-readout">
                <span>Number plate</span>
                <strong>
                  {detections[0].plateAggregate?.registrationNumber ||
                    detections[0].ocr?.registrationNumber ||
                    detections[0].ocr?.status ||
                    'NOT CAPTURED'}
                </strong>
                <small>
                  {detections[0].plateAggregate?.status ||
                    detections[0].ocr?.status ||
                    'UNREADABLE'}
                  {detections[0].plateAggregate?.confidence != null &&
                    ` · ${Math.round(detections[0].plateAggregate.confidence * 100)}% agreement`}
                </small>
              </div>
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
            <div className="calibration-instructions">
              <strong>Measure the real road area first</strong>
              <p>
                Use a measuring tape or verified road markings. Measure the width and length
                of the exact road area shown by the four image points. Do not estimate or
                enter image pixels as metres.
              </p>
            </div>
            <label className="field-label">
              Measured road width (metres)
              <input
                className="text-input"
                type="number"
                min="0.01"
                step="0.01"
                value={roadWidthMetres}
                onChange={(event) => setRoadWidthMetres(event.target.value)}
              />
              <small>Enter the actual measured width of the selected road area.</small>
            </label>
            <label className="field-label">
              Measured road length (metres)
              <input
                className="text-input"
                type="number"
                min="0.01"
                step="0.01"
                value={roadLengthMetres}
                onChange={(event) => setRoadLengthMetres(event.target.value)}
              />
              <small>Enter the actual measured length of the selected road area.</small>
            </label>
            <button
              className="btn btn-secondary"
              type="button"
              onClick={applyMeasuredDimensions}
            >
              Use my measured dimensions
            </button>
            <label className="field-label">
              Real-world coordinates (metres)
              <small>
                These coordinates correspond to the four selected image points. X is
                horizontal distance and Y is vertical distance.
              </small>
            </label>
            {worldPoints.map((point, index) => (
              <div className="world-coordinate-row" key={index}>
                <span>{CALIBRATION_POINT_LABELS[index]}</span>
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
              {calibrationAction === 'save' && <Loader2 size={16} className="spinner" />}
              {calibrationAction === 'save' ? 'Saving calibration…' : 'Save calibration'}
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
                {calibrationPointError && (
                  <p className="alert alert-error">{calibrationPointError}</p>
                )}
                <div className="pixel-coordinate-list">
                  {calibrationPoints.map((point, index) => (
                    <span key={`${point.x}-${point.y}`}>
                      {CALIBRATION_POINT_LABELS[index]}: ({point.x.toFixed(1)}, {point.y.toFixed(1)})
                    </span>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>

        <div className="calibration-test-panel">
          <h3>Independent calibration test</h3>
          <p className="muted-copy">
            This test checks whether the saved image-to-road mapping converts a known
            reference movement into the correct speed. Move a reference object over a
            measured distance, select its start and end positions on the reference image,
            and enter the independently measured distance and elapsed time.
          </p>
          <p className="muted-copy">
            A PASS means the test result is within 10% of the independent reference.
            It does not prove real-world enforcement accuracy or legal traffic capability.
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
            <label className="field-label">Independent reference speed (km/h)
              <input className="text-input" type="number" min="0.01" step="0.01" value={testReferenceSpeed}
                onChange={(event) => setTestReferenceSpeed(event.target.value)} />
              <small>Measure with a separate calibrated device. Distance and time alone cannot validate timing.</small>
            </label>
            <label className="field-label">Second elapsed reading (optional, seconds)
              <input className="text-input" type="number" min="0.01" step="0.01" value={testIndependentElapsed}
                onChange={(event) => setTestIndependentElapsed(event.target.value)} />
            </label>
            <button className="btn btn-primary" type="button" onClick={runCalibrationTest} disabled={calibrationBusy}>
              {calibrationAction === 'test' && <Loader2 size={16} className="spinner" />}
              {calibrationAction === 'test' ? 'Running test…' : 'Run test'}
            </button>
          </div>
          {calibrationTest && (
            <div className={`calibration-test-result ${calibrationTest.passed ? 'passed' : 'failed'}`}>
              <strong>{calibrationTest.status}</strong>
              <span>Estimated: {calibrationTest.estimatedSpeedKmh} km/h</span>
              <span>Reference: {calibrationTest.referenceSpeedKmh} km/h</span>
              <span>Error: {calibrationTest.errorPercent}%</span>
              {calibrationTest.failureReason && (
                <span>{calibrationTest.failureReason}</span>
              )}
              <small>
                Result: {calibrationTest.passed
                  ? 'PASS — calibration test accepted'
                  : 'FAIL — do not use this calibration for speed measurement'}
              </small>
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
              <thead><tr><th>Vehicle</th><th>Tracking</th><th>Plate</th><th>Speed</th><th>Confidence</th><th>Time</th></tr></thead>
              <tbody>
                {recent.map((item) => (
                  <tr key={item.id}>
                    <td>{item.vehicle_category}</td>
                    <td>#{item.tracking_id}</td>
                    <td>{item.plate_registration_number || item.ocr_status || 'NOT CAPTURED'}</td>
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
