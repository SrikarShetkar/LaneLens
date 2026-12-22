import { useEffect, useState } from 'react';
import { AlertCircle, Download, Loader2, Upload } from 'lucide-react';
import {
  downloadVideoValidationReport,
  fetchCameras,
  fetchVideoValidationRuns,
  signedAssetUrl,
  startVideoValidation,
  updateVideoValidation,
  uploadRecordedVideo,
} from '../services/operationsService';

export default function VideoValidation() {
  const [cameras, setCameras] = useState([]);
  const [runs, setRuns] = useState([]);
  const [file, setFile] = useState(null);
  const [videoIdentifier, setVideoIdentifier] = useState('');
  const [testerName, setTesterName] = useState('');
  const [testScenario, setTestScenario] = useState('');
  const [sourceClassification, setSourceClassification] = useState('');
  const [cameraId, setCameraId] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [observations, setObservations] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [previewError, setPreviewError] = useState(false);

  async function load() {
    const [cameraData, runData] = await Promise.all([
      fetchCameras(),
      fetchVideoValidationRuns(),
    ]);
    setCameras(cameraData.cameras || []);
    const nextRuns = runData.runs || [];
    setRuns(nextRuns);
    if (!selectedId && nextRuns.length) setSelectedId(nextRuns[0].id);
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, []);

  useEffect(() => {
    if (!runs.some((run) => run.status === 'Processing')) return undefined;
    const timer = window.setInterval(() => {
      load().catch((err) => setError(err.message));
    }, 1500);
    return () => window.clearInterval(timer);
  }, [runs]);

  useEffect(() => {
    const selected = runs.find((run) => run.id === selectedId);
    setObservations(selected?.false_positive_observations || '');
    setPreviewError(false);
  }, [selectedId, runs]);

  async function submit(event) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (!file || !videoIdentifier.trim() || !testerName.trim() ||
        !sourceClassification) {
      setError(
        'Select a recorded video, classify its footage source, and enter a video identifier and tester name.'
      );
      return;
    }
    setBusy(true);
    try {
      const data = await uploadRecordedVideo(file, {
        videoIdentifier,
        testerName,
        testScenario,
        cameraId,
        sourceClassification,
      });
      setSelectedId(data.run.id);
      setFile(null);
      setVideoIdentifier('');
      setTesterName('');
      setTestScenario('');
      setSourceClassification('');
      setNotice('Recorded video uploaded. It remains NOT TESTED until processing is started.');
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function process(id) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await startVideoValidation(id);
      setNotice('Recorded-video frame processing started.');
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveObservations() {
    if (!selectedId) return;
    setError(null);
    setNotice(null);
    try {
      await updateVideoValidation(selectedId, {
        testerName: selected?.tester_name || testerName,
        falsePositiveObservations: observations,
      });
      setNotice('False-positive observations saved.');
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function downloadReport() {
    if (!selectedId) return;
    setError(null);
    try {
      await downloadVideoValidationReport(selectedId);
    } catch (err) {
      setError(err.message);
    }
  }

  const selected = runs.find((run) => run.id === selectedId);

  return (
    <div className="video-validation-panel">
      {error && <div className="alert alert-error" role="alert"><AlertCircle size={18} />{error}</div>}
      {notice && <div className="alert alert-success" role="status">{notice}</div>}

      <div className="alert alert-warning">
        This mode validates uploaded recorded-camera footage only. It does not prove
        real-world enforcement accuracy or legal traffic-challan capability.
      </div>

      <form className="card upload-panel" onSubmit={submit}>
        <div className="upload-icon"><Upload size={24} /></div>
        <div>
          <h2 className="card-title">Upload recorded camera video</h2>
          <p>MP4, MOV, M4V, or WebM. Maximum size: 500 MB.</p>
        </div>
        <label className="field-inline">
          <span>Footage source classification</span>
          <select
            className="select-input"
            value={sourceClassification}
            onChange={(event) => setSourceClassification(event.target.value)}
            required
          >
            <option value="">Select footage source</option>
            <option value="REAL RECORDED CAMERA FOOTAGE">REAL RECORDED CAMERA FOOTAGE</option>
            <option value="SYNTHETIC TEST FOOTAGE">SYNTHETIC TEST FOOTAGE</option>
          </select>
        </label>
        <label className="field-inline">
          <span>Video identifier</span>
          <input
            className="text-input"
            value={videoIdentifier}
            onChange={(event) => setVideoIdentifier(event.target.value)}
            placeholder="Evidence filename or test ID"
            required
          />
        </label>
        <label className="field-inline">
          <span>Authorized tester</span>
          <input
            className="text-input"
            value={testerName}
            onChange={(event) => setTesterName(event.target.value)}
            required
          />
        </label>
        <label className="field-inline">
          <span>Test scenario</span>
          <input
            className="text-input"
            value={testScenario}
            onChange={(event) => setTestScenario(event.target.value)}
            placeholder="Stationary, vehicle, pedestrian, lighting, shadow, vibration, shift..."
          />
        </label>
        <label className="field-inline">
          <span>Associated camera</span>
          <select className="select-input" value={cameraId} onChange={(event) => setCameraId(event.target.value)}>
            <option value="">Unassociated / calibration not configured</option>
            {cameras.map((camera) => (
              <option key={camera.id} value={camera.id}>{camera.name} ({camera.camera_code})</option>
            ))}
          </select>
        </label>
        <input
          className="file-input"
          type="file"
          accept="video/mp4,video/webm,video/quicktime,video/x-m4v"
          onChange={(event) => setFile(event.target.files?.[0] || null)}
        />
        <button className="btn btn-primary" type="submit" disabled={busy || !file}>
          {busy ? <Loader2 size={16} className="spinner" /> : <Upload size={16} />}
          Upload recorded video
        </button>
      </form>

      <section className="card">
        <div className="card-header">
          <div><h2 className="card-title">Recorded-video validation runs</h2></div>
          <button className="btn btn-secondary" type="button" onClick={() => load().catch((err) => setError(err.message))}>Refresh</button>
        </div>
        {!runs.length ? (
          <div className="empty-state compact">
            <h3>NOT TESTED</h3>
            <p>No recorded camera video has been uploaded.</p>
          </div>
        ) : (
          <div className="table-wrapper">
            <table className="data-table">
              <thead><tr><th>Video ID</th><th>Tester</th><th>Status</th><th>Progress</th><th>Action</th></tr></thead>
              <tbody>
                {runs.map((run) => (
                  <tr key={run.id} className={run.id === selectedId ? 'selected-row' : ''} onClick={() => setSelectedId(run.id)}>
                    <td>{run.video_identifier}</td>
                    <td>{run.tester_name}</td>
                    <td><span className="status-badge">{run.status}</span></td>
                    <td>{run.progress}%</td>
                    <td>
                      {run.status === 'Queued' && (
                        <button className="row-action" type="button" onClick={(event) => {
                          event.stopPropagation();
                          process(run.id);
                        }}>Run frame validation</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selected && (
        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">{selected.video_identifier}</h2>
              <p className="card-subtitle">
                Source classification: {selected.source_classification || 'UNCLASSIFIED'}
              </p>
            </div>
            {selected.status === 'Completed' && (
              <button className="btn btn-secondary" type="button" onClick={downloadReport}>
                <Download size={16} />Download test report
              </button>
            )}
          </div>

          <div className="validation-summary">
            <div><span>Run status</span><strong>{selected.status}</strong></div>
            <div><span>Footage source</span><strong>{selected.source_classification || 'UNCLASSIFIED'}</strong></div>
            <div><span>Frame progress</span><strong>{selected.progress}% ({selected.processed_frames}/{selected.frame_count || '?'})</strong></div>
            <div><span>Camera movement</span><strong>{selected.camera_movement_status}</strong></div>
            <div><span>Calibration validity</span><strong>{selected.calibration_valid == null ? 'NOT CONFIGURED' : selected.calibration_valid ? 'VALID' : 'INVALID'}</strong></div>
            <div><span>Calibration invalidated</span><strong>{selected.calibration_invalidated ? 'YES' : 'NO'}</strong></div>
            <div><span>Speed generation</span><strong>{selected.speed_generation_disabled ? 'DISABLED' : 'ENABLED'}</strong></div>
            <div><span>Challan generation</span><strong>{selected.challan_generation_disabled ? 'DISABLED' : 'ENABLED'}</strong></div>
          </div>

          <video
            className="evidence-video"
            controls
            src={signedAssetUrl(selected.videoUrl)}
            onError={() => setPreviewError(true)}
          />
          {previewError && (
            <div className="alert alert-warning">
              Browser preview is unavailable for this codec. Backend processing and
              the recorded video remain available.
            </div>
          )}

          <h3>Movement detection timestamps</h3>
          {!selected.movement_timestamps?.length ? (
            <p className="muted-copy">
              {selected.status === 'Completed'
                ? 'No movement timestamps were observed.'
                : 'No observed movement timestamps yet.'}
            </p>
          ) : (
            <div className="timestamp-list">
              {selected.movement_timestamps.map((timestamp, index) => (
                <span key={`${timestamp}-${index}`}>{timestamp}s</span>
              ))}
            </div>
          )}

          <label className="field-label">False-positive observations
            <textarea
              className="textarea-input"
              rows={5}
              value={observations}
              onChange={(event) => setObservations(event.target.value)}
              placeholder="Describe any ordinary vehicle, pedestrian, lighting, shadow, or vibration movement that was incorrectly marked as camera movement."
            />
          </label>
          <button className="btn btn-secondary" type="button" onClick={saveObservations}>
            Save observations
          </button>

          {selected.error_message && (
            <div className="alert alert-error">
              {selected.failure_stage ? `${selected.failure_stage}: ` : ''}
              {selected.error_message}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
