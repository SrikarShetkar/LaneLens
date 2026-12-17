import { useEffect, useState } from 'react';
import { AlertCircle, Loader2, Upload } from 'lucide-react';
import {
  fetchCameras,
  fetchProcessingJobs,
  fetchJobDetections,
  startProcessing,
  uploadVideo,
} from '../services/operationsService';

export default function VideoAnalysis() {
  const [cameras, setCameras] = useState([]);
  const [jobs, setJobs] = useState([]);
  const [file, setFile] = useState(null);
  const [cameraId, setCameraId] = useState('');
  const [confidence, setConfidence] = useState(0.25);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [selectedJob, setSelectedJob] = useState(null);
  const [jobDetections, setJobDetections] = useState([]);

  async function loadJobs() {
    const [cameraData, jobData] = await Promise.all([fetchCameras(), fetchProcessingJobs()]);
    setCameras(cameraData.cameras || []);
    setJobs(jobData.jobs || []);
  }

  async function loadJobDetails(jobId) {
    const data = await fetchJobDetections(jobId);
    setSelectedJob(data.job);
    setJobDetections(data.detections || []);
  }

  useEffect(() => {
    loadJobs().catch((err) => setError(err.message));
  }, []);

  useEffect(() => {
    if (!jobs.some((job) => job.status === 'Processing')) return undefined;
    const timer = window.setInterval(() => {
      loadJobs().catch((err) => setError(err.message));
    }, 2000);
    return () => window.clearInterval(timer);
  }, [jobs]);

  async function submitUpload(event) {
    event.preventDefault();
    if (!file) {
      setError('Select a video file first.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await uploadVideo(file, cameraId || null);
      setNotice(`Upload accepted. Processing job ${result.job.job_code} is queued.`);
      setFile(null);
      await loadJobs();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function processJob(jobId) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await startProcessing(jobId, confidence);
      setNotice('Processing started. Refresh the job list to view backend status.');
      await loadJobs();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="operations-page">
      <header className="page-header">
        <div>
          <span className="operations-eyebrow">Evidence pipeline</span>
          <h1 className="page-title">Video Analysis</h1>
        </div>
      </header>

      {error && <div className="alert alert-error" role="alert"><AlertCircle size={18} />{error}</div>}
      {notice && <div className="alert alert-success" role="status">{notice}</div>}

      <form className="card upload-panel" onSubmit={submitUpload}>
        <div className="upload-icon"><Upload size={24} /></div>
        <div>
          <h2 className="card-title">Upload traffic video</h2>
          <p>MP4, MOV, M4V, or WebM. Maximum size: 500 MB.</p>
        </div>
        <label className="field-inline">
          <span>Associated camera</span>
          <select className="select-input" value={cameraId} onChange={(e) => setCameraId(e.target.value)}>
            <option value="">Uncalibrated / not associated</option>
            {cameras.map((camera) => (
              <option key={camera.id} value={camera.id}>{camera.name} ({camera.camera_code})</option>
            ))}
          </select>
        </label>
        <label className="field-inline">
          <span>Detection confidence</span>
          <input
            className="text-input"
            type="number"
            min="0.05"
            max="0.95"
            step="0.05"
            value={confidence}
            onChange={(e) => setConfidence(Number(e.target.value))}
          />
        </label>
        <input
          className="file-input"
          type="file"
          accept="video/mp4,video/webm,video/quicktime,video/x-m4v"
          onChange={(e) => setFile(e.target.files?.[0] || null)}
        />
        <button className="btn btn-primary" type="submit" disabled={busy || !file}>
          {busy ? <Loader2 size={16} className="spinner" /> : <Upload size={16} />}
          Upload video
        </button>
      </form>

      <section className="card">
        <div className="card-header">
          <div><h2 className="card-title">Processing jobs</h2><p className="card-subtitle">No fake progress is displayed</p></div>
          <button className="btn btn-secondary" type="button" onClick={() => loadJobs().catch((err) => setError(err.message))}>Refresh</button>
        </div>
        {!jobs.length ? (
          <div className="empty-state compact"><h3>No processing jobs</h3><p>Upload a video to begin.</p></div>
        ) : (
          <div className="table-wrapper">
            <table className="data-table">
              <thead><tr><th>Job</th><th>Source</th><th>Status</th><th>Progress</th><th>Action</th></tr></thead>
              <tbody>
                {jobs.map((job) => (
                  <tr key={job.id}>
                    <td className="tabular-nums">{job.job_code}</td>
                    <td>{job.source_name}</td>
                    <td><span className="status-badge">{job.status}</span></td>
                    <td className="tabular-nums">{job.progress}%</td>
                    <td>
                      {job.status === 'Queued' ? (
                        <button className="row-action" type="button" onClick={() => processJob(job.id)} disabled={busy}>Start processing</button>
                      ) : <span className="cell-empty">—</span>}
                      <button className="row-action" type="button" onClick={() => loadJobDetails(job.id).catch((err) => setError(err.message))}>View details</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {selectedJob && (
        <section className="card">
          <div className="card-header">
            <div><h2 className="card-title">Evidence for {selectedJob.job_code}</h2><p className="card-subtitle">{jobDetections.length} persisted vehicle detections</p></div>
            {selectedJob.status === 'Completed' && (
              <span className="status-badge status-approved">Processing complete</span>
            )}
          </div>
          <div className="video-evidence-grid">
            <article>
              <h3>Original video</h3>
              <video className="evidence-video" controls src={`/api/processing/jobs/${selectedJob.id}/video?kind=original`} />
            </article>
            {selectedJob.output_path ? (
              <article>
                <h3>Processed video</h3>
                <video className="evidence-video" controls src={`/api/processing/jobs/${selectedJob.id}/video?kind=processed`} />
              </article>
            ) : (
              <article className="muted-evidence"><h3>Processed video</h3><p>Unavailable until processing completes successfully.</p></article>
            )}
          </div>
          {!jobDetections.length ? (
            <div className="empty-state compact"><h3>No vehicle detections</h3><p>The completed job did not contain persisted vehicle detections.</p></div>
          ) : (
            <div className="table-wrapper">
              <table className="data-table">
                <thead><tr><th>Tracking ID</th><th>Vehicle</th><th>Confidence</th><th>Frame</th><th>Speed</th></tr></thead>
                <tbody>{jobDetections.map((item) => (
                  <tr key={item.id}>
                    <td className="tabular-nums">#{item.tracking_id}</td>
                    <td>{item.vehicle_category}</td>
                    <td className="tabular-nums">{(item.confidence * 100).toFixed(1)}%</td>
                    <td className="tabular-nums">{item.frame_number}</td>
                    <td>{item.measured_speed_kmh == null ? 'Calibration required' : `${item.measured_speed_kmh} km/h`}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
