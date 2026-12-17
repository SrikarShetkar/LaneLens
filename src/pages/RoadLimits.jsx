import { useEffect, useState } from 'react';
import { AlertCircle, Plus } from 'lucide-react';
import {
  createRoadLimit,
  createRoadSegment,
  fetchRoadSegments,
  fetchRoadLimits,
} from '../services/operationsService';

export default function RoadLimits() {
  const [segments, setSegments] = useState([]);
  const [selectedId, setSelectedId] = useState('');
  const [limits, setLimits] = useState([]);
  const [segmentName, setSegmentName] = useState('');
  const [segmentLocation, setSegmentLocation] = useState('');
  const [category, setCategory] = useState('Car');
  const [limitKmh, setLimitKmh] = useState('');
  const [source, setSource] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  async function loadSegments() {
    const data = await fetchRoadSegments();
    setSegments(data.segments || []);
  }

  async function loadLimits(id) {
    if (!id) {
      setLimits([]);
      return;
    }
    const data = await fetchRoadLimits(id);
    setLimits(data.limits || []);
  }

  useEffect(() => {
    loadSegments().catch((err) => setError(err.message));
  }, []);

  useEffect(() => {
    loadLimits(selectedId).catch((err) => setError(err.message));
  }, [selectedId]);

  async function addSegment(event) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const data = await createRoadSegment({ name: segmentName, location: segmentLocation });
      setSegmentName('');
      setSegmentLocation('');
      setNotice(`Road segment ${data.segment.name} created.`);
      await loadSegments();
      setSelectedId(String(data.segment.id));
    } catch (err) {
      setError(err.message);
    }
  }

  async function addLimit(event) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    try {
      await createRoadLimit(selectedId, {
        vehicleCategory: category,
        limitKmh: Number(limitKmh),
        source,
        effectiveFrom,
      });
      setLimitKmh('');
      setSource('');
      setEffectiveFrom('');
      setNotice('Speed limit record saved.');
      await loadLimits(selectedId);
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="operations-page">
      <header className="page-header"><div><span className="operations-eyebrow">Authorized configuration</span><h1 className="page-title">Road Speed Limits</h1></div></header>
      {error && <div className="alert alert-error" role="alert"><AlertCircle size={18} />{error}</div>}
      {notice && <div className="alert alert-success" role="status">{notice}</div>}

      <div className="operations-grid">
        <form className="card operations-form" onSubmit={addSegment}>
          <h2 className="card-title">New road segment</h2>
          <label className="field-label">Segment name<input className="text-input" value={segmentName} onChange={(e) => setSegmentName(e.target.value)} required /></label>
          <label className="field-label">Location / description<input className="text-input" value={segmentLocation} onChange={(e) => setSegmentLocation(e.target.value)} /></label>
          <button className="btn btn-primary" type="submit"><Plus size={16} />Create segment</button>
        </form>

        <form className="card operations-form" onSubmit={addLimit}>
          <h2 className="card-title">Add effective limit</h2>
          <label className="field-label">Road segment
            <select className="select-input" value={selectedId} onChange={(e) => setSelectedId(e.target.value)} required>
              <option value="">Select segment</option>
              {segments.map((segment) => <option key={segment.id} value={segment.id}>{segment.name}</option>)}
            </select>
          </label>
          <label className="field-label">Vehicle category
            <select className="select-input" value={category} onChange={(e) => setCategory(e.target.value)}>
              <option>Car</option><option>Motorcycle</option><option>Bus</option><option>Truck</option>
            </select>
          </label>
          <label className="field-label">Speed limit (km/h)<input className="text-input" type="number" min="1" value={limitKmh} onChange={(e) => setLimitKmh(e.target.value)} required /></label>
          <label className="field-label">Verified source<input className="text-input" value={source} onChange={(e) => setSource(e.target.value)} required /></label>
          <label className="field-label">Effective date<input className="text-input" type="date" value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} required /></label>
          <button className="btn btn-primary" type="submit" disabled={!selectedId}>Save limit</button>
        </form>
      </div>

      <section className="card">
        <h2 className="card-title">Configured limits</h2>
        {!limits.length ? (
          <div className="empty-state compact"><h3>No speed limits found</h3><p>Violations are blocked until an applicable verified limit is configured.</p></div>
        ) : (
          <div className="table-wrapper">
            <table className="data-table">
              <thead><tr><th>Category</th><th>Limit</th><th>Source</th><th>Effective from</th></tr></thead>
              <tbody>{limits.map((limit) => (
                <tr key={limit.id}><td>{limit.vehicle_category}</td><td className="tabular-nums">{limit.limit_kmh} km/h</td><td>{limit.source}</td><td className="tabular-nums">{limit.effective_from}</td></tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
