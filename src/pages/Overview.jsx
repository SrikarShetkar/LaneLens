import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Camera, Gauge, Scale, ShieldAlert, Upload, Video } from 'lucide-react';
import { fetchDashboard, fetchLiveDetections } from '../services/operationsService';

export default function Overview() {
  const [dashboard, setDashboard] = useState(null);
  const [liveDetections, setLiveDetections] = useState([]);
  const [error, setError] = useState(null);

  useEffect(() => {
    Promise.all([fetchDashboard(), fetchLiveDetections(200)])
      .then(([data, live]) => {
        setDashboard(data);
        setLiveDetections(live.detections || []);
      })
      .catch((err) => setError(err.message));
  }, []);

  const metrics = dashboard ? [
    { label: 'Vehicles detected', value: dashboard.totalProcessedVehicles, Icon: Gauge },
    { label: 'Active cameras', value: dashboard.activeCameraCount, Icon: Camera },
    { label: 'Verified overspeeding', value: dashboard.verifiedOverspeeding, Icon: ShieldAlert },
    { label: 'Pending reviews', value: dashboard.pendingReviews, Icon: Scale },
  ] : [];

  const chartCounts = useMemo(() => {
    const groups = new Map();
    for (const detection of liveDetections) {
      const date = new Date(detection.timestamp);
      if (Number.isNaN(date.getTime())) continue;
      const key = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      groups.set(key, (groups.get(key) || 0) + 1);
    }
    return [...groups.entries()].slice(-12);
  }, [liveDetections]);

  const maxCount = Math.max(1, ...chartCounts.map(([, count]) => count));

  return (
    <div className="operations-page">
      <header className="page-header">
        <div><span className="operations-eyebrow">LaneLens operations</span><h1 className="page-title">Dashboard</h1></div>
        <div className="header-actions">
          <Link className="btn btn-primary" to="/live-cameras"><Camera size={16} />Open live cameras</Link>
          <Link className="btn btn-secondary" to="/video-analysis"><Upload size={16} />Analyze video</Link>
        </div>
      </header>

      {error && <div className="alert alert-error" role="alert">{error}</div>}

      <section className="metric-grid four-metrics" aria-label="Database-backed monitoring summary">
        {metrics.map(({ label, value, Icon }) => (
          <article className="metric-card" key={label}>
            <span className="metric-icon"><Icon size={18} /></span>
            <span className="metric-value tabular-nums">{value}</span>
            <span className="metric-label">{label}</span>
          </article>
        ))}
      </section>

      <div className="operations-grid">
        <section className="card operations-card">
          <div className="card-header">
            <div><h2 className="card-title">Detection activity</h2><p className="card-subtitle">Persisted browser/webcam detections</p></div>
            <Video size={18} />
          </div>
          {!chartCounts.length ? (
            <div className="empty-state compact"><h3>No detection activity</h3><p>Start a camera and allow frame processing to create real records.</p></div>
          ) : (
            <div className="activity-chart" aria-label="Detection activity chart">
              {chartCounts.map(([label, count]) => (
                <div className="activity-bar-column" key={label}>
                  <span className="activity-bar-value tabular-nums">{count}</span>
                  <div className="activity-bar-track"><div style={{ height: `${(count / maxCount) * 100}%` }} /></div>
                  <span className="activity-bar-label">{label}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="card operations-card">
          <div className="card-header"><div><h2 className="card-title">Recent vehicle detection activity</h2><p className="card-subtitle">Latest database records</p></div></div>
          {!dashboard?.recentActivity?.length ? (
            <div className="empty-state compact"><h3>No recent activity</h3><p>Camera or video processing activity will appear here.</p></div>
          ) : (
            <ul className="activity-list">
              {dashboard.recentActivity.map((item) => (
                <li key={item.activity_id}>
                  <span><strong>{item.label}</strong><small className="tabular-nums">{item.timestamp}</small></span>
                  <span className="activity-detail">{item.detail}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
