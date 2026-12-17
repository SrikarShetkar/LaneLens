import { useEffect, useState } from 'react';
import { AlertCircle, Camera, Plus } from 'lucide-react';
import { createCamera, fetchCameras, fetchRoadSegments } from '../services/operationsService';

export default function CameraConfiguration() {
  const [cameras, setCameras] = useState([]);
  const [segments, setSegments] = useState([]);
  const [cameraCode, setCameraCode] = useState('');
  const [name, setName] = useState('');
  const [sourceType, setSourceType] = useState('Upload');
  const [sourceUri, setSourceUri] = useState('');
  const [roadSegmentId, setRoadSegmentId] = useState('');
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  async function load() {
    const [cameraData, segmentData] = await Promise.all([fetchCameras(), fetchRoadSegments()]);
    setCameras(cameraData.cameras || []);
    setSegments(segmentData.segments || []);
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, []);

  async function submit(event) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    try {
      await createCamera({
        cameraCode,
        name,
        sourceType,
        sourceUri,
        roadSegmentId: roadSegmentId ? Number(roadSegmentId) : null,
      });
      setCameraCode('');
      setName('');
      setSourceUri('');
      setRoadSegmentId('');
      setNotice('Camera configuration saved.');
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="operations-page">
      <header className="page-header"><div><span className="operations-eyebrow">Authorized setup</span><h1 className="page-title">Camera Configuration</h1></div></header>
      {error && <div className="alert alert-error" role="alert"><AlertCircle size={18} />{error}</div>}
      {notice && <div className="alert alert-success" role="status">{notice}</div>}

      <div className="operations-grid">
        <form className="card operations-form" onSubmit={submit}>
          <h2 className="card-title">Add camera source</h2>
          <label className="field-label">Camera code<input className="text-input" value={cameraCode} onChange={(e) => setCameraCode(e.target.value)} required /></label>
          <label className="field-label">Display name<input className="text-input" value={name} onChange={(e) => setName(e.target.value)} required /></label>
          <label className="field-label">Source type
            <select className="select-input" value={sourceType} onChange={(e) => setSourceType(e.target.value)}>
              <option>Upload</option><option>Webcam</option><option>RTSP</option><option>IP</option>
            </select>
          </label>
          <label className="field-label">Source URI <small>RTSP/IP only if authorized</small><input className="text-input" value={sourceUri} onChange={(e) => setSourceUri(e.target.value)} /></label>
          <label className="field-label">Road segment
            <select className="select-input" value={roadSegmentId} onChange={(e) => setRoadSegmentId(e.target.value)}>
              <option value="">Not associated</option>
              {segments.map((segment) => <option key={segment.id} value={segment.id}>{segment.name}</option>)}
            </select>
          </label>
          <button className="btn btn-primary" type="submit"><Plus size={16} />Save camera</button>
        </form>

        <section className="card">
          <div className="card-header"><div><h2 className="card-title">Configured sources</h2><p className="card-subtitle">A source is not live until status is Active</p></div><Camera size={18} /></div>
          {!cameras.length ? (
            <div className="empty-state compact"><h3>No camera sources</h3><p>Add an upload, webcam, RTSP, or IP source.</p></div>
          ) : (
            <ul className="camera-list">
              {cameras.map((camera) => (
                <li key={camera.id}>
                  <span><strong>{camera.name}</strong><small>{camera.camera_code} · {camera.source_type}</small></span>
                  <span className={`status-badge ${camera.calibrated ? 'status-approved' : 'status-not-configured'}`}>{camera.calibrated ? 'Calibrated' : 'Not calibrated'}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
