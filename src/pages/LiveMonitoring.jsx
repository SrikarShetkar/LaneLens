import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  AlertCircle,
  Camera,
  CheckCircle2,
  Gauge,
  Play,
  RefreshCw,
  Square,
  Upload,
  Video,
} from 'lucide-react';
import {
  analyzeVideoFile,
  detectLiveFrame,
  fetchBackendHealth,
  fetchJobDetections,
  fetchProcessingHealth,
  fetchProcessingJob,
  fetchProcessingJobs,
  fetchSettings,
  signedAssetUrl,
  startProcessing,
} from '../services/operationsService';
import DeviceCamera from '../components/DeviceCamera';
import './BrowserMonitoring.css';
import ReferenceCalibration, { buildReferenceOptions } from '../components/ReferenceCalibration';
import { formatDateTime, formatPlate, formatPoint, formatSpeed, statusBadgeClass } from '../utils/format';

const VIDEO_EXTENSIONS = /\.(mp4|webm|mov|m4v|avi)$/i;
const UNAVAILABLE_TEXT = 'PHYSICAL SPEED CALIBRATION UNAVAILABLE';

function speedCellText(item) {
  if (item.speedReliable && item.measuredSpeedKmh !== null && item.measuredSpeedKmh !== undefined) {
    return formatSpeed(item.measuredSpeedKmh);
  }
  return item.speedUnavailableReason || UNAVAILABLE_TEXT;
}

function StatCard({ label, value, sub, tone }) {
  return (
    <div className={`metric-card monitor-stat ${tone || ''}`}>
      <span className="metric-label">{label}</span>
      <strong className="metric-value">{value}</strong>
      {sub && <small className="metric-sub">{sub}</small>}
    </div>
  );
}

function CalibrationCard({
  status,
  physicalScaleEstablished,
  speedPermitted,
  method,
  confidence,
  vanishingPoint,
  speedUnavailableReason,
  cameraMovementDetected,
  previewUrl,
  previewWidth,
  previewHeight,
  referencePoints,
  waitingLabel,
}) {
  const badgeClass = status === 'CALIBRATED' || speedPermitted
    ? 'status-normal'
    : (cameraMovementDetected || status === 'CAMERA MOVEMENT DETECTED' ? 'status-rejected' : 'status-pending-review');
  const hasOverlay = previewWidth > 0 && previewHeight > 0 &&
    ((Array.isArray(referencePoints) && referencePoints.length > 0) || Array.isArray(vanishingPoint));

  return (
    <section className="card calibration-card">
      <div className="card-header">
        <div>
          <h2 className="card-title">Automatic scene calibration</h2>
          <p className="card-subtitle">Metric scale status and speed permission</p>
        </div>
        <span className={`status-badge ${badgeClass}`}>{status || waitingLabel || 'Estimating…'}</span>
      </div>

      {previewUrl ? (
        <div className="calibration-preview">
          <img src={previewUrl} alt="Scene calibration preview" />
          {hasOverlay && (
            <svg viewBox={`0 0 ${previewWidth} ${previewHeight}`}>
              {Array.isArray(referencePoints) && referencePoints.map((pt, idx) => (
                Array.isArray(pt) && pt.length >= 2 ? (
                  <g key={idx}>
                    <circle cx={pt[0]} cy={pt[1]} r={Math.max(6, previewWidth / 130)} fill={idx === 0 ? '#22c55e' : '#f59e0b'} stroke="#fff" strokeWidth="2" />
                    <text x={pt[0] + 12} y={pt[1] - 12} fill="#fff" fontSize={Math.max(14, previewWidth / 50)} fontWeight="bold">P{idx + 1}</text>
                  </g>
                ) : null
              ))}
              {Array.isArray(vanishingPoint) && vanishingPoint.length >= 2 && (
                <circle cx={vanishingPoint[0]} cy={vanishingPoint[1]} r={Math.max(5, previewWidth / 160)} fill="none" stroke="#38bdf8" strokeWidth={Math.max(2, previewWidth / 350)} />
              )}
            </svg>
          )}
        </div>
      ) : null}

      <dl className="violation-metadata calibration-meta">
        <div>
          <dt>Speed permitted</dt>
          <dd>{speedPermitted ? 'Yes — metric km/h available' : 'No — speeds withheld'}</dd>
        </div>
        <div>
          <dt>Physical scale established</dt>
          <dd>{physicalScaleEstablished ? 'Yes' : 'No'}</dd>
        </div>
        <div>
          <dt>Calibration method</dt>
          <dd>{method || '—'}</dd>
        </div>
        <div>
          <dt>Confidence</dt>
          <dd>{confidence !== null && confidence !== undefined && Number.isFinite(Number(confidence)) ? `${(Number(confidence) * (Number(confidence) <= 1 ? 100 : 1)).toFixed(0)}%` : '—'}</dd>
        </div>
        <div>
          <dt>Vanishing point</dt>
          <dd>{formatPoint(vanishingPoint)}</dd>
        </div>
        <div>
          <dt>Camera movement</dt>
          <dd>{cameraMovementDetected ? 'CAMERA MOVEMENT DETECTED' : 'Not detected / tracking'}</dd>
        </div>
      </dl>
      {speedUnavailableReason && (
        <p className="speed-unavailable-note">{speedUnavailableReason}</p>
      )}
    </section>
  );
}

export default function LiveMonitoring({ user }) {
  const canOperate = !user?.role || ['admin', 'operator'].includes(user.role);

  const [mode, setMode] = useState('live');
  const [settings, setSettings] = useState(null);
  const [backendHealth, setBackendHealth] = useState(null);
  const [cvHealth, setCvHealth] = useState(null);
  const [healthError, setHealthError] = useState(null);

  const [recording, setRecording] = useState(false);
  const cameraGeneration = useRef(0);
  const requestGeneration = useRef(0);
  const jobPreviewRef = useRef(null);
  // Measurements apply only to frames from the selected source.
  const [refDistance, setRefDistance] = useState('');
  const [refHfov, setRefHfov] = useState('');
  const [refPoints, setRefPoints] = useState([]);
  const refOptionsRef = useRef({});

  const [refInputError, setRefInputError] = useState(null);

  // Live webcam state
  const videoRef = useRef(null);
  const overlayCanvasRef = useRef(null);
  const streamRef = useRef(null);
  const webcamTimerRef = useRef(null);
  const webcamRunningRef = useRef(false);
  const sessionIdRef = useRef(null);
  const [webcamActive, setWebcamActive] = useState(false);
  const [webcamBusy, setWebcamBusy] = useState(false);
  const [liveError, setLiveError] = useState(null);
  const [livePayload, setLivePayload] = useState(null);
  const [liveViolationCount, setLiveViolationCount] = useState(0);
  const [liveRefPreview, setLiveRefPreview] = useState('');

  // Upload & job state
  const fileInputRef = useRef(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState(null);
  const [selectedFileName, setSelectedFileName] = useState('');
  const [localVideoUrl, setLocalVideoUrl] = useState('');
  const localPreviewVideoRef = useRef(null);
  const [uploadRefPreview, setUploadRefPreview] = useState('');
  const [job, setJob] = useState(null);
  const [jobViolations, setJobViolations] = useState([]);
  const [detections, setDetections] = useState([]);
  const [jobPollError, setJobPollError] = useState(null);
  const pollTimerRef = useRef(null);
  const activeJobIdRef = useRef(null);
  const [recentJobs, setRecentJobs] = useState([]);
  const [recentJobsError, setRecentJobsError] = useState(null);
  const [retrying, setRetrying] = useState(false);

  const localVideoObjectRef = useRef('');

  useEffect(() => {
    try {
      refOptionsRef.current = buildReferenceOptions({ distance: refDistance, hfov: refHfov, points: refPoints });
      setRefInputError(null);
    } catch (err) {
      refOptionsRef.current = {};
      setRefInputError(err.message);
    }
  }, [refDistance, refHfov, refPoints]);

  const loadHealth = useCallback(async () => {
    const [backendResult, cvResult] = await Promise.allSettled([
      fetchBackendHealth(),
      fetchProcessingHealth(),
    ]);
    setBackendHealth(backendResult.status === 'fulfilled' ? { ok: true, data: backendResult.value } : { ok: false, error: backendResult.reason?.message });
    setCvHealth(cvResult.status === 'fulfilled' ? { ok: true, data: cvResult.value } : { ok: false, error: cvResult.reason?.message });
    setHealthError(null);
  }, []);

  const loadRecentJobs = useCallback(async () => {
    try {
      const data = await fetchProcessingJobs();
      setRecentJobs(data.jobs || []);
      setRecentJobsError(null);
    } catch (err) {
      setRecentJobsError(err.message);
    }
  }, []);

  useEffect(() => {
    fetchSettings().then((data) => setSettings(data.settings)).catch(() => {});
    loadHealth();
    loadRecentJobs();
    const healthTimer = setInterval(loadHealth, 15000);
    return () => clearInterval(healthTimer);
  }, [loadHealth, loadRecentJobs]);

  const drawLiveOverlay = useCallback((frameDetections) => {
    const canvas = overlayCanvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;
    const width = video.videoWidth || 1280;
    const height = video.videoHeight || 720;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, width, height);
    const lineWidth = Math.max(2, Math.round(width / 420));
    const fontSize = Math.max(14, Math.round(width / 55));
    ctx.font = `700 ${fontSize}px Inter, system-ui, sans-serif`;
    for (const det of frameDetections || []) {
      if (!Array.isArray(det.bbox) || det.bbox.length < 4) continue;
      const [x1, y1, x2, y2] = det.bbox.map(Number);
      if (![x1, y1, x2, y2].every(Number.isFinite)) continue;
      const color = det.violationId ? '#ef4444' : (det.speedReliable ? '#22c55e' : '#3b82f6');
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.strokeRect(x1, y1, Math.max(1, x2 - x1), Math.max(1, y2 - y1));
      const label = `${det.registrationNumber || det.vehicleCategory || 'vehicle'}${det.speedReliable ? ` · ${Number(det.measuredSpeedKmh).toFixed(0)} km/h` : ''}`;
      const textWidth = ctx.measureText(label).width;
      const boxTop = y1 - fontSize * 1.8 < 0 ? y1 : y1 - fontSize * 1.8;
      ctx.fillStyle = color;
      ctx.fillRect(x1, boxTop, textWidth + fontSize, fontSize * 1.5);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(label, x1 + fontSize * 0.4, boxTop + fontSize * 1.1);
    }
  }, []);

  const stopWebcam = useCallback(() => {
    cameraGeneration.current++;
    webcamRunningRef.current = false;
    if (webcamTimerRef.current) {
      clearTimeout(webcamTimerRef.current);
      webcamTimerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    const canvas = overlayCanvasRef.current;
    if (canvas) {
      canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    }
    setWebcamActive(false);
  }, []);

  const startWebcam = useCallback(async () => {
    if (!canOperate) {
      setLiveError('An operator or admin account is required to run live detection.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setLiveError('Camera access requires a browser with getUserMedia support on localhost or HTTPS.');
      return;
    }
    setWebcamBusy(true);
    setLiveError(null);
    stopWebcam();
    clearReference();
    const generation = cameraGeneration.current;
    const current = () => generation === cameraGeneration.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      if (!current() || !videoRef.current) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      streamRef.current = stream;
      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        if (current()) { stopWebcam(); setLiveError('Camera disconnected. Restart the webcam.'); }
      });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      if (!current()) return;
      sessionIdRef.current = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `webcam-${Date.now()}`;
      setLiveViolationCount(0);
      setLivePayload(null);
      webcamRunningRef.current = true;
      setWebcamActive(true);

      const loop = async () => {
        if (!current() || !webcamRunningRef.current) return;
        let nextDelay = 900;
        const video = videoRef.current;
        if (video && video.readyState >= 2 && video.videoWidth > 0) {
          try {
            const capture = document.createElement('canvas');
            capture.width = video.videoWidth;
            capture.height = video.videoHeight;
            capture.getContext('2d').drawImage(video, 0, 0, capture.width, capture.height);
            const image = capture.toDataURL('image/jpeg', 0.82);
            const payload = await detectLiveFrame({
              image,
              cameraId: null,
              cameraLabel: 'Browser webcam',
              sessionId: sessionIdRef.current,
              autoCalibrate: true,
              timestamp: new Date().toISOString(),
              ...refOptionsRef.current,
            });
            if (!current() || !webcamRunningRef.current) return;
            setLivePayload(payload);
            setLiveError(null);
            setLiveViolationCount((count) => count + (Array.isArray(payload.createdViolations) ? payload.createdViolations.length : (payload.violationCreated ? 1 : 0)));
            drawLiveOverlay(payload.detections || []);
          } catch (err) {
            if (current() && webcamRunningRef.current) {
              setLiveError(err.message);
              nextDelay = 2500;
            }
          }
        }
        if (current() && webcamRunningRef.current) {
          webcamTimerRef.current = setTimeout(loop, nextDelay);
        }
      };
      loop();
    } catch (err) {
      if (!current()) return;
      webcamRunningRef.current = false;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
      }
      setWebcamActive(false);
      setLiveError(`Could not start webcam: ${err.message}`);
    } finally {
      setWebcamBusy(false);
    }
  }, [canOperate, drawLiveOverlay, stopWebcam]);

  function stopJobPolling() {
    activeJobIdRef.current = null;
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }

  const startJobPolling = useCallback((jobId) => {
    stopJobPolling();
    activeJobIdRef.current = jobId;
    setUploading(true);
    setJobPollError(null);

    const loop = async () => {
      if (activeJobIdRef.current !== jobId) return;
      try {
        const [jobData, detData] = await Promise.all([
          fetchProcessingJob(jobId),
          fetchJobDetections(jobId),
        ]);
        if (activeJobIdRef.current !== jobId) return;
        const currentJob = jobData.job || detData.job;
        setJob(currentJob);
        setJobViolations(jobData.violations || []);
        setDetections(detData.detections || []);
        setJobPollError(null);
        if (currentJob && (currentJob.status === 'Completed' || currentJob.status === 'Failed')) {
          stopJobPolling();
          setUploading(false);
          loadRecentJobs();
          return;
        }
      } catch (err) {
        if (activeJobIdRef.current !== jobId) return;
        setJobPollError(err.message);
      }
      if (activeJobIdRef.current === jobId) {
        pollTimerRef.current = setTimeout(loop, 1000);
      }
    };
    loop();
  }, [loadRecentJobs]);

  const loadJobOnce = useCallback(async (jobId) => {
    const generation = requestGeneration.current;
    const [jobData, detData] = await Promise.all([
      fetchProcessingJob(jobId),
      fetchJobDetections(jobId),
    ]);
    if (generation !== requestGeneration.current) return;
    const currentJob = jobData.job || detData.job;
    setJob(currentJob);
    setJobViolations(jobData.violations || []);
    setDetections(detData.detections || []);
    return currentJob;
  }, []);

  // Cleanup all browser resources and timers on unmount.
  useEffect(() => {
    return () => {
      requestGeneration.current++;
      stopWebcam();
      stopJobPolling();
      if (localVideoObjectRef.current) {
        URL.revokeObjectURL(localVideoObjectRef.current);
      }
    };
  }, [stopWebcam]);

  function clearReference() {
    refOptionsRef.current = {};
    setRefPoints([]);
    setRefDistance('');
    setRefHfov('');
    setUploadRefPreview('');
    setLiveRefPreview('');
    setRefInputError(null);
  }

  function changeMode(next) {
    if (mode === next) return;
    stopWebcam();
    setRecording(false);
    clearReference();
    setMode(next);
  }

  function captureLiveReference() {
    const video = videoRef.current;
    if (!video || !video.videoWidth) {
      setLiveError('Start the webcam first so a reference frame can be captured.');
      return;
    }
    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
    setLiveRefPreview(c.toDataURL('image/jpeg', 0.9));
    setLiveError(null);
  }

  function captureUploadReference() {
    const video = localPreviewVideoRef.current || jobPreviewRef.current;
    if (!video || !video.videoWidth) {
      setUploadError('Load the video preview first (play or pause on the road frame you measured), then capture it.');
      return;
    }
    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
    setUploadRefPreview(c.toDataURL('image/jpeg', 0.9));
    setUploadError(null);
  }

  function openJobInView(selected) {
    changeMode('upload');
    clearReference();
    requestGeneration.current++;
    setRecording(false);
    setJob(selected);
    setDetections([]);
    setJobViolations([]);
    setJobPollError(null);
    setSelectedFileName(selected.source_name || selected.job_code || `Job #${selected.id}`);
    setUploadError(null);
    if (localVideoObjectRef.current) {
      URL.revokeObjectURL(localVideoObjectRef.current);
      localVideoObjectRef.current = '';
    }
    setLocalVideoUrl('');
    if (selected.status === 'Completed' || selected.status === 'Failed') {
      stopJobPolling();
      setUploading(false);
      loadJobOnce(selected.id).catch((err) => setJobPollError(err.message));
    } else {
      setJob(selected);
      startJobPolling(selected.id);
    }
  }

  async function handleVideoFile(file) {
    if (!file) return;
    if (!canOperate) {
      setUploadError('An operator or admin account is required to upload and analyze videos.');
      return;
    }
    if (!VIDEO_EXTENSIONS.test(file.name)) {
      setUploadError('Unsupported video format. Choose an MP4, MOV, WebM, M4V or AVI file.');
      return;
    }
    if (uploading) return;
    clearReference();
    const generation = ++requestGeneration.current;
    stopJobPolling();
    setUploadError(null);
    setJobPollError(null);
    setUploading(true);
    setSelectedFileName(file.name);
    setJob(null);
    setDetections([]);
    setJobViolations([]);
    setUploadRefPreview('');
    if (localVideoObjectRef.current) {
      URL.revokeObjectURL(localVideoObjectRef.current);
    }
    const objectUrl = URL.createObjectURL(file);
    localVideoObjectRef.current = objectUrl;
    setLocalVideoUrl(objectUrl);
    loadRecentJobs();

    try {
      const response = await analyzeVideoFile(file);
      if (generation !== requestGeneration.current) return;
      const created = response.job;
      setJob(created);
      if (created?.id) {
        startJobPolling(created.id);
      } else {
        setUploading(false);
      }
      loadRecentJobs();
    } catch (err) {
      if (generation !== requestGeneration.current) return;
      setUploadError(err.message);
      setUploading(false);
      loadRecentJobs();
    }
  }

  async function handleRerunJob() {
    if (!job?.id) return;
    let refOptions;
    try {
      refOptions = buildReferenceOptions({ distance: refDistance, hfov: refHfov, points: refPoints });
    } catch (err) {
      setUploadError(err.message);
      return;
    }
    setRetrying(true);
    setUploadError(null);
    try {
      const generation = requestGeneration.current;
      await startProcessing(job.id, { referencePoints: null, referenceDistanceMetres: null, hfovDeg: null, ...refOptions });
      if (generation !== requestGeneration.current) return;
      startJobPolling(job.id);
    } catch (err) {
      setUploadError(err.message);
    } finally {
      setRetrying(false);
    }
  }

  const defaultLimit = settings?.defaultSpeedLimitKmh ?? 60;
  const liveDetections = livePayload?.detections || [];
  const liveLimit = livePayload?.applicableLimit?.limitKmh ?? defaultLimit;
  const livePlates = liveDetections.filter((d) => Boolean(d.registrationNumber)).length;
  const liveSpeeds = liveDetections.filter((d) => d.speedReliable && d.measuredSpeedKmh != null).length;

  const jobLimit = job?.speedLimit ?? defaultLimit;
  const jobInProgress = Boolean(job && job.status !== 'Completed' && job.status !== 'Failed');
  const progressValue = Math.min(100, Math.max(0, Number(job?.progress ?? 0)));
  const autoCal = job?.autoCalibration || {};
  const jobPreviewUrl = job?.previewFrameUrl ? signedAssetUrl(job.previewFrameUrl) : '';

  const cvHealthy = Boolean(cvHealth?.ok && cvHealth.data && cvHealth.data.status !== 'unavailable' && cvHealth.data.modelLoaded !== false);
  const ocrInfo = cvHealth?.data?.ocr;
  const ocrWorking = Boolean(ocrInfo && !['NOT CONFIGURED', 'UNAVAILABLE', 'NOT VERIFIED', 'BLOCKED'].includes(String(ocrInfo.status || '').toUpperCase()));

  return (
    <div className="operations-page monitor-page stack-lg">
      <div className="page-header">
        <div className="page-header-main">
          <span className="operations-eyebrow">LaneLens</span>
          <div className="title-row">
            <h1 className="page-title">MONITOR</h1>
            <span className="limit-inline">Speed limit: {defaultLimit} km/h</span>
          </div>
          <p className="card-subtitle">
            Live webcam or video upload with automatic scene calibration, vehicle tracking, Indian plate OCR and speed estimates when a physical scale is available.
          </p>
        </div>
        <div className="header-actions health-pills">
          {canOperate && <Link to="/calibration" className="btn btn-secondary btn-small">Fixed camera</Link>}
          <span className={`status-badge ${backendHealth?.ok ? 'status-normal' : 'status-rejected'}`} title={backendHealth?.ok ? backendHealth.data?.mode : (backendHealth?.error || 'Checking backend…')}>
            Backend {backendHealth?.ok ? 'online' : 'offline'}
          </span>
          <span className={`status-badge ${cvHealthy ? 'status-normal' : 'status-pending-review'}`}>
            CV {cvHealthy ? 'ready' : 'not ready'}
          </span>
          <span className={`status-badge ${ocrWorking ? 'status-normal' : 'status-pending-review'}`}>
            OCR {ocrWorking ? 'ready' : 'checking'}
          </span>
        </div>
      </div>

      {!canOperate && (
        <div className="alert alert-warning" role="status">
          <AlertCircle size={18} />
          Your role is <strong>{user?.role}</strong>. Operator or admin role is required to start webcam analysis, upload videos or re-run jobs.
        </div>
      )}

      {healthError && <div className="alert alert-warning"><AlertCircle size={18} />{healthError}</div>}

      <section className="card">
        <div className="filter-tabs monitor-mode-tabs" role="tablist" aria-label="Monitor input mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'live'}
            className={`filter-tab${mode === 'live' ? ' active' : ''}`}
            onClick={() => changeMode('live')}
          >
            <Camera size={16} /> Live webcam
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'upload'}
            className={`filter-tab${mode === 'upload' ? ' active' : ''}`}
            onClick={() => changeMode('upload')}
          >
            <Upload size={16} /> Upload video
          </button>
        </div>

        {mode === 'live' ? (
          <div className="monitor-live-panel">
            <div className="monitor-two-col">
              <div>
                <div className="webcam-stage">
                  <video ref={videoRef} autoPlay playsInline muted className="webcam-video" />
                  <canvas ref={overlayCanvasRef} className="webcam-overlay" />
                  {!webcamActive && (
                    <div className="camera-overlay-message webcam-placeholder">
                      <Camera size={36} />
                      <h2>Live webcam monitoring</h2>
                      <p>Start the camera to detect vehicles, read visible plates and check calibration.</p>
                    </div>
                  )}
                </div>
                <div className="camera-actions">
                  {!webcamActive ? (
                    <button type="button" className="btn btn-primary" onClick={startWebcam} disabled={webcamBusy || !canOperate}>
                      <Play size={16} />{webcamBusy ? 'Starting…' : 'Start webcam'}
                    </button>
                  ) : (
                    <button type="button" className="btn btn-danger" onClick={stopWebcam}>
                      <Square size={16} />Stop webcam
                    </button>
                  )}
                  <span className="camera-status-copy">
                    {webcamActive
                      ? `Live · session ${sessionIdRef.current ? sessionIdRef.current.slice(0, 8) : ''} · ${liveDetections.length} vehicle(s) in latest frame`
                      : 'Webcam stopped'}
                  </span>
                </div>
                {liveError && <div className="alert alert-error" role="alert"><AlertCircle size={18} />{liveError}</div>}
              </div>

              <div className="stack-sm">
                <div className="metric-grid live-stats-grid">
                  <StatCard label="Speed limit" value={`${liveLimit} km/h`} />
                  <StatCard label="Vehicles (frame)" value={liveDetections.length} />
                  <StatCard label="Plates read (frame)" value={livePlates} />
                  <StatCard label="Speeds measured" value={liveSpeeds} />
                  <StatCard label="Violations flagged" value={liveViolationCount} tone={liveViolationCount > 0 ? 'tone-danger' : ''} />
                </div>
                <CalibrationCard
                  status={livePayload ? (livePayload.calibrationStatus || (livePayload.speedPermitted ? 'CALIBRATED' : UNAVAILABLE_TEXT)) : null}
                  physicalScaleEstablished={Boolean(livePayload?.physicalScaleEstablished)}
                  speedPermitted={Boolean(livePayload?.speedPermitted)}
                  method={livePayload?.autoCalibration?.method}
                  confidence={livePayload?.autoCalibration?.confidence}
                  vanishingPoint={livePayload?.autoCalibration?.vanishingPoint}
                  speedUnavailableReason={livePayload ? livePayload.speedUnavailableReason : null}
                  cameraMovementDetected={Boolean(livePayload?.cameraMovementDetected)}
                  waitingLabel="Start webcam to estimate scene"
                />
              </div>
            </div>

            <ReferenceCalibration
              distance={refDistance}
              onDistanceChange={setRefDistance}
              hfov={refHfov}
              onHfovChange={setRefHfov}
              points={refPoints}
              onPointsChange={setRefPoints}
              previewSrc={liveRefPreview}
              onCaptureFrame={captureLiveReference}
              captureLabel="Capture current webcam frame"
              captureDisabled={!webcamActive}
            />
            {refInputError && <p className="field-warning-text">{refInputError}</p>}

            <div className="table-section">
              <div className="card-header">
                <div>
                  <h2 className="card-title">Live detections</h2>
                  <p className="card-subtitle">Latest processed webcam frame · multi-frame plate consensus and calibrated speed only</p>
                </div>
              </div>
              <div className="table-wrapper">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Vehicle</th>
                      <th>Track</th>
                      <th>Category</th>
                      <th>Plate / OCR</th>
                      <th>Speed</th>
                      <th>Violation</th>
                    </tr>
                  </thead>
                  <tbody>
                    {liveDetections.length === 0 ? (
                      <tr><td colSpan={6} className="cell-empty">{webcamActive ? 'No vehicles detected in the latest frame.' : 'Start the webcam to see live detections.'}</td></tr>
                    ) : liveDetections.map((det, index) => (
                      <tr key={`${det.trackingId ?? 't'}-${index}`}>
                        <td>
                          {det.vehicleCrop
                            ? <img src={det.vehicleCrop} alt="Vehicle crop" className="det-thumb" />
                            : <span className="muted-copy">—</span>}
                        </td>
                        <td>#{det.trackingId ?? '—'}</td>
                        <td>{det.vehicleCategory || '—'}</td>
                        <td>
                          <div className="plate-cell">
                            <strong>{formatPlate(det.registrationNumber, det.plateStatus)}</strong>
                            <span className={`status-badge ${statusBadgeClass(det.plateStatus)}`}>{det.plateStatus || 'UNREADABLE'}</span>
                          </div>
                        </td>
                        <td className={det.speedReliable ? 'over' : ''}>{speedCellText(det)}</td>
                        <td>
                          {det.violationId
                            ? <Link className="link-secondary" to="/violations">Review #{det.violationId}</Link>
                            : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        ) : (
          <div className="monitor-upload-panel">
            {canOperate && (recording
              ? <div className="ll-browser ll-recorder"><DeviceCamera onClose={() => setRecording(false)}
                  onFile={file => { setRecording(false); handleVideoFile(file); }} /></div>
              : <button type="button" className="btn btn-secondary" disabled={uploading}
                  onClick={() => setRecording(true)}><Camera size={16} />Record video for analysis</button>)}
            {!recording && (
            <div
              className={`dropzone${dragOver ? ' dragover' : ''}`}
              onDragOver={(event) => { event.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDragOver(false);
                handleVideoFile(event.dataTransfer?.files?.[0]);
              }}
              onClick={() => { if (canOperate && !uploading) fileInputRef.current?.click(); }}
              role="button"
              tabIndex={0}
              onKeyDown={(event) => {
                if ((event.key === 'Enter' || event.key === ' ') && canOperate) {
                  event.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
            >
              <Upload size={32} className="upload-icon" />
              <h3>Drop an MP4, MOV, WebM or AVI video here, or click to browse</h3>
              <p className="muted-copy">
                Selecting or recording a clip uploads it for vehicle and plate analysis. For speed, capture a frame, mark two points a measured distance apart, then re-run analysis.
              </p>
              <input
                ref={fileInputRef}
                type="file"
                className="visually-hidden"
                accept=".mp4,.webm,.mov,.m4v,.avi,video/mp4,video/webm,video/quicktime"
                aria-label="Upload video file"
                disabled={!canOperate || uploading}
                onClick={(event) => { event.stopPropagation(); event.target.value = ''; }}
                onChange={(event) => handleVideoFile(event.target.files?.[0])}
              />
            </div>)}

            <ReferenceCalibration
              distance={refDistance}
              onDistanceChange={setRefDistance}
              hfov={refHfov}
              onHfovChange={setRefHfov}
              points={refPoints}
              onPointsChange={setRefPoints}
              previewSrc={uploadRefPreview}
              onCaptureFrame={captureUploadReference}
              captureLabel="Capture frame from preview video"
              captureDisabled={!localVideoUrl && !job?.videoUrl}
            />
            {refInputError && <p className="field-warning-text">{refInputError}</p>}

            {localVideoUrl && (
              <div className="upload-local-preview">
                <div className="card-header">
                  <div>
                    <h3 className="card-title">Selected video: {selectedFileName}</h3>
                    <p className="card-subtitle">Use this preview to capture a road frame and click two reference points, then re-run with metric calibration if needed.</p>
                  </div>
                </div>
                <video ref={localPreviewVideoRef} src={localVideoUrl} controls muted playsInline className="evidence-video" />
              </div>
            )}

            {uploadError && (
              <div className="alert alert-error" role="alert"><AlertCircle size={18} />{uploadError}</div>
            )}
            {jobPollError && (
              <div className="alert alert-warning" role="status"><AlertCircle size={18} />Progress update delayed: {jobPollError}</div>
            )}
          </div>
        )}
      </section>

      {mode === 'upload' && job && (
        <section className="card job-result-card" aria-label="Video analysis results">
          <div className="card-header">
            <div>
              <h2 className="card-title">{job.source_name || selectedFileName || job.job_code}</h2>
              <p className="card-subtitle">
                {job.job_code} · {job.frameWidth ? `${job.frameWidth}×${job.frameHeight}` : 'resolution pending'}
                {job.durationSeconds ? ` · ${Number(job.durationSeconds).toFixed(1)} s` : ''}
                {job.fps ? ` · ${Number(job.fps).toFixed(1)} fps` : ''}
              </p>
            </div>
            <div className="status-pair">
              <span className={`status-badge ${job.status === 'Completed' ? 'status-normal' : job.status === 'Failed' ? 'status-rejected' : 'status-pending-review'}`}>
                {job.status}
              </span>
              {(job.status === 'Completed' || job.status === 'Failed') && canOperate && (
                <button type="button" className="btn btn-secondary btn-small" onClick={handleRerunJob} disabled={uploading || retrying || Boolean(refInputError)}>
                  <RefreshCw size={14} />{retrying ? 'Starting…' : 'Re-run analysis'}
                </button>
              )}
            </div>
          </div>

          <div className="progress-block" data-testid="job-progress">
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${progressValue}%` }} />
            </div>
            <div className="progress-meta">
              <span>{Math.round(progressValue)}%</span>
              <span>{job.stage || job.status}{jobInProgress ? '…' : ''}</span>
            </div>
          </div>

          {job.status === 'Failed' && (
            <div className="alert alert-error" role="alert">
              <AlertCircle size={18} />
              <div>
                <strong>Video analysis failed</strong>
                <p>{job.errorMessage || job.error_message || 'The video could not be processed.'}</p>
              </div>
            </div>
          )}

          {job.status === 'Completed' && (
            <div className="alert alert-success" role="status">
              <CheckCircle2 size={18} />
              <span>Analysis complete — {job.vehiclesDetected} vehicle(s), {job.platesRecognized} verified plate(s), {job.violationCandidates} speed violation candidate(s).</span>
            </div>
          )}

          <div className="metric-grid job-stat-grid">
            <StatCard label="Speed limit" value={`${jobLimit} km/h`} />
            <StatCard label="Vehicles detected" value={job.vehiclesDetected ?? 0} />
            <StatCard label="Plates recognized" value={job.platesRecognized ?? 0} />
            <StatCard label="Speeds measured" value={job.speedMeasurements ?? 0} />
            <StatCard label="Violation candidates" value={job.violationCandidates ?? jobViolations.length} tone={(job.violationCandidates || 0) > 0 ? 'tone-danger' : ''} />
          </div>

          <div className="job-evidence-grid">
            <div className="card nested-card">
              <h3 className="card-title">Source video evidence</h3>
              {job.videoUrl ? (
                <video ref={jobPreviewRef} crossOrigin="anonymous" controls playsInline preload="metadata" src={signedAssetUrl(job.videoUrl)} className="evidence-video" />
              ) : (
                <p className="muted-copy">Video preview becomes available after upload completes.</p>
              )}
            </div>
            <CalibrationCard
              status={job.calibrationStatus || (job.status === 'Completed' ? UNAVAILABLE_TEXT : null)}
              physicalScaleEstablished={Boolean(job.physicalScaleEstablished)}
              speedPermitted={Boolean(job.speedPermitted)}
              method={job.method || autoCal.method}
              confidence={job.confidence ?? autoCal.confidence}
              vanishingPoint={job.vanishingPoint || autoCal.vanishingPoint}
              speedUnavailableReason={job.speedUnavailableReason || (!job.speedPermitted && job.status === 'Completed' ? UNAVAILABLE_TEXT : null)}
              cameraMovementDetected={Boolean(job.cameraMovementDetected)}
              previewUrl={jobPreviewUrl}
              previewWidth={job.frameWidth}
              previewHeight={job.frameHeight}
              referencePoints={job.referencePoints}
              waitingLabel={jobInProgress ? 'Calibrating scene…' : 'Calibration status pending'}
            />
          </div>

          <div className="table-section">
            <div className="card-header">
              <div>
                <h3 className="card-title">Tracked vehicles & evidence</h3>
                <p className="card-subtitle">{detections.length} tracked vehicle(s) recorded · speeds shown only when physical scale and tracking are reliable</p>
              </div>
            </div>
            <div className="table-wrapper">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Evidence</th>
                    <th>Track</th>
                    <th>Category</th>
                    <th>Plate</th>
                    <th>Measured speed</th>
                    <th>Violation</th>
                  </tr>
                </thead>
                <tbody>
                  {detections.length === 0 ? (
                    <tr><td colSpan={6} className="cell-empty">{jobInProgress ? 'Vehicles will appear here once analysis finishes.' : 'No vehicles were detected in this video.'}</td></tr>
                  ) : detections.map((d) => (
                    <tr key={d.id || d.tracking_id}>
                      <td>
                        {d.evidenceLinks?.vehicle
                          ? <a href={signedAssetUrl(d.evidenceLinks.vehicle)} target="_blank" rel="noreferrer"><img src={signedAssetUrl(d.evidenceLinks.vehicle)} alt={`Track ${d.tracking_id}`} className="det-thumb" loading="lazy" /></a>
                          : <span className="muted-copy">—</span>}
                      </td>
                      <td className="cell-strong">#{d.tracking_id}</td>
                      <td>{d.vehicle_category || '—'}</td>
                      <td>
                        <div className="plate-cell">
                          <strong>{formatPlate(d.registrationNumber, d.plateStatus)}</strong>
                          <span className={`status-badge ${statusBadgeClass(d.plateStatus)}`}>{d.plateStatus || 'UNREADABLE'}</span>
                          {d.plate_confidence != null && <small className="muted-copy">{Math.round(Number(d.plate_confidence) * 100)}% conf.</small>}
                        </div>
                      </td>
                      <td className={d.speedReliable ? 'over' : ''}>{speedCellText(d)}</td>
                      <td>
                        {d.violationId
                          ? <Link className="link-secondary" to="/violations">{d.violationStatus || 'Open'} #{d.violationId}</Link>
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      <section className="card recent-jobs-card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Recent analysis jobs</h2>
            <p className="card-subtitle">Click a job to open its calibration summary, evidence video and detections.</p>
          </div>
          <button type="button" className="btn btn-secondary btn-small" onClick={loadRecentJobs}>
            <RefreshCw size={14} />Refresh
          </button>
        </div>
        {recentJobsError && <div className="alert alert-error"><AlertCircle size={16} />{recentJobsError}</div>}
        <div className="table-wrapper">
          <table className="data-table recent-jobs-table">
            <thead>
              <tr>
                <th>Video / Job</th>
                <th>Status</th>
                <th>Progress</th>
                <th>Calibration</th>
                <th>Vehicles</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {recentJobs.length === 0 ? (
                <tr><td colSpan={7} className="cell-empty">No uploaded analysis jobs yet.</td></tr>
              ) : recentJobs.map((item) => (
                <tr
                  key={item.id}
                  className={`recent-job-row${job?.id === item.id ? ' selected-row' : ''}`}
                  onClick={() => openJobInView(item)}
                >
                  <td>
                    <div className="cell-strong">{item.source_name || item.job_code}</div>
                    <div className="cell-sub">{item.job_code}</div>
                  </td>
                  <td><span className={`status-badge ${item.status === 'Completed' ? 'status-normal' : item.status === 'Failed' ? 'status-rejected' : 'status-pending-review'}`}>{item.status}</span></td>
                  <td>{Math.round(Number(item.progress || 0))}%</td>
                  <td><small>{item.calibrationStatus || '—'}</small></td>
                  <td>{item.vehiclesDetected ?? 0}</td>
                  <td><small>{formatDateTime(item.created_at)}</small></td>
                  <td>
                    <button type="button" className="btn btn-secondary btn-small" onClick={(event) => { event.stopPropagation(); openJobInView(item); }}>
                      <Video size={13} />Open
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <p className="muted-copy monitor-footnote">
        <Activity size={13} /> Speeds are reported in km/h only when physical scale is established and tracking is reliable.
        <Gauge size={13} /> Internal violation records only — not official government challans.
      </p>
    </div>
  );
}
