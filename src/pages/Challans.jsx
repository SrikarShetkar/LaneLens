import { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Printer,
  Search,
  XCircle,
} from 'lucide-react';
import { fetchViolations, reviewViolation } from '../services/operationsService';

export default function Challans() {
  const [rows, setRows] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, pages: 1, total: 0 });
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [registration, setRegistration] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  async function load(next = {}) {
    setError(null);
    try {
      const data = await fetchViolations({
        page: next.page ?? pagination.page,
        status,
        search,
      });
      setRows(data.violations || []);
      setPagination(data.pagination);
      if (next.page === 1 && data.violations?.length) {
        setSelectedId(data.violations[0].id);
      }
    } catch (err) {
      setError(err.message);
    }
  }

  useEffect(() => {
    load({ page: 1 });
  }, [status]);

  useEffect(() => {
    const selected = rows.find((row) => row.id === selectedId);
    setRegistration(selected?.registration_number || '');
    setReason(selected?.review_notes || '');
  }, [selectedId, rows]);

  async function decide(decision) {
    if (!selectedId) return;
    setError(null);
    setNotice(null);
    try {
      const data = await reviewViolation(selectedId, {
        decision,
        registrationNumber: registration,
        reason,
      });
      setNotice(data.message);
      await load({ page: pagination.page });
    } catch (err) {
      setError(err.message);
    }
  }

  const selected = rows.find((row) => row.id === selectedId);

  return (
    <div className="operations-page">
      <header className="page-header">
        <div><span className="operations-eyebrow">Evidence and review</span><h1 className="page-title">Challans</h1></div>
      </header>
      {error && <div className="alert alert-error" role="alert"><AlertCircle size={18} />{error}</div>}
      {notice && <div className="alert alert-success" role="status">{notice}</div>}

      <section className="card">
        <div className="operations-toolbar">
          <label className="search-field">
            <Search size={16} />
            <input
              aria-label="Search challans"
              placeholder="Registration or challan ID"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => event.key === 'Enter' && load({ page: 1 })}
            />
          </label>
          <select className="select-input" value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">All statuses</option>
            <option value="Pending Review">Pending Review</option>
            <option value="Plate Verification Required">Plate Verification Required</option>
            <option value="Approved">Approved</option>
            <option value="Rejected">Rejected</option>
          </select>
          <button className="btn btn-secondary" type="button" onClick={() => load({ page: 1 })}>Search</button>
        </div>

        {!rows.length ? (
          <div className="empty-state">
            <h3>No violation records</h3>
            <p>Records appear only after a calibrated overspeed measurement and configured limit.</p>
          </div>
        ) : (
          <div className="review-layout">
            <div className="table-wrapper">
              <table className="data-table">
                <thead><tr><th>Violation</th><th>Registration</th><th>Speed</th><th>Limit</th><th>Status</th></tr></thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id} className={row.id === selectedId ? 'selected-row' : ''} onClick={() => setSelectedId(row.id)}>
                      <td>{row.violation_code}</td>
                      <td>{row.registration_number || 'PLATE VERIFICATION REQUIRED'}</td>
                      <td>{row.measured_speed_kmh == null ? '—' : `${row.measured_speed_kmh} km/h`}</td>
                      <td>{row.applicable_limit_kmh == null ? 'NOT CONFIGURED' : `${row.applicable_limit_kmh} km/h`}</td>
                      <td><span className="status-badge">{row.status}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {selected && (
              <aside className="violation-detail">
                <h2 className="card-title">{selected.violation_code}</h2>
                <dl className="violation-metadata">
                  <div><dt>Vehicle</dt><dd>{selected.vehicle_category}</dd></div>
                  <div><dt>Camera</dt><dd>{selected.camera_name || selected.camera_code || '—'}</dd></div>
                  <div><dt>Location</dt><dd>{selected.location || '—'}</dd></div>
                  <div><dt>Captured</dt><dd>{selected.captured_at}</dd></div>
                  <div><dt>Measured speed</dt><dd>{selected.measured_speed_kmh == null ? 'Unavailable' : `${selected.measured_speed_kmh} km/h`}</dd></div>
                  <div><dt>Applicable limit</dt><dd>{selected.applicable_limit_kmh == null ? 'Not configured' : `${selected.applicable_limit_kmh} km/h`}</dd></div>
                  <div><dt>Excess</dt><dd>{selected.excess_speed_kmh == null ? '—' : `${selected.excess_speed_kmh} km/h`}</dd></div>
                  <div><dt>Limit source</dt><dd>{selected.applicable_limit_source || '—'}</dd></div>
                  <div><dt>Limit effective from</dt><dd>{selected.applicable_limit_effective_from || '—'}</dd></div>
                  <div><dt>Calibration reference</dt><dd>{selected.calibration_id || '—'}</dd></div>
                  <div><dt>Speed confidence</dt><dd>{selected.speed_confidence == null ? 'Unavailable' : `${Math.round(selected.speed_confidence * 100)}%`}</dd></div>
                  <div><dt>OCR confidence</dt><dd>{selected.plate_confidence == null ? 'Unavailable' : `${Math.round(selected.plate_confidence * 100)}%`}</dd></div>
                </dl>

                <div className="evidence-grid">
                  {selected.vehicle_image_path && <img src={`/api/evidence/${selected.id}/vehicle`} alt="Vehicle evidence" />}
                  {selected.evidence_frame_path && <img src={`/api/evidence/${selected.id}/frame`} alt="Evidence frame" />}
                  {selected.plate_crop_path && <img src={`/api/evidence/${selected.id}/plate`} alt="Plate evidence" />}
                </div>

                {selected.status !== 'Approved' && selected.status !== 'Rejected' && (
                  <>
                    <label className="field-label">Verified registration number
                      <input className="text-input" value={registration} onChange={(event) => setRegistration(event.target.value)} />
                    </label>
                    <label className="field-label">Review note / rejection reason
                      <textarea className="textarea-input" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
                    </label>
                    <div className="decision-actions">
                      <button className="btn btn-primary" type="button" onClick={() => decide('Approved')}>
                        <CheckCircle2 size={16} />Accept
                      </button>
                      <button className="btn btn-danger" type="button" onClick={() => decide('Rejected')}>
                        <XCircle size={16} />Reject
                      </button>
                      <button className="btn btn-secondary" type="button" onClick={() => decide('Plate Verification Required')}>
                        Plate verification required
                      </button>
                    </div>
                  </>
                )}

                {selected.status === 'Approved' && selected.challan_code && (
                  <div className="challan-card print-area">
                    <span>DEMO CHALLAN — NOT A LEGALLY ISSUED TRAFFIC NOTICE</span>
                    <h3>{selected.challan_code}</h3>
                    <p>Registration: {selected.registration_number}</p>
                    <p>Measured speed: {selected.measured_speed_kmh} km/h</p>
                    <p>Applicable limit: {selected.applicable_limit_kmh} km/h</p>
                    <button className="btn btn-secondary no-print" type="button" onClick={() => window.print()}>
                      <Printer size={16} />Print demo challan
                    </button>
                  </div>
                )}
              </aside>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
