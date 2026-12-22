import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  BellRing,
  CheckCircle2,
  Printer,
  Search,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import {
  fetchNotifications,
  fetchViolations,
  reviewViolation,
  sendViolationNotification,
  signedAssetUrl,
} from '../services/operationsService';

function derivedStatus(row) {
  if (row.processing_status === 'REJECTED') return 'FAILED';
  if (row.processing_status === 'ACCEPTED') return 'WORKING';
  if (row.status === 'Approved') return 'WORKING';
  return 'NEEDS REVIEW';
}

function statusReason(row, notification) {
  if (row.processing_status === 'REJECTED') {
    return row.review_notes || 'Rejected during authorized review.';
  }
  if (row.liability_status === 'NEEDS REVIEW') {
    return 'No legally sourced fine rule is configured; penalty requires authorized review.';
  }
  if (row.owner_match_status === 'UNMATCHED') {
    return 'No verified owner registration matches this plate; notification is blocked.';
  }
  if (notification?.status === 'BLOCKED') {
    return notification.lastError || 'Notification provider is not configured.';
  }
  if (notification?.status === 'FAILED') {
    return notification.lastError || 'Notification provider did not confirm delivery.';
  }
  return null;
}

export default function Violations() {
  const [rows, setRows] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, pages: 1, total: 0 });
  const [notifications, setNotifications] = useState([]);
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [registration, setRegistration] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (next = {}) => {
    setError(null);
    try {
      const [data, notificationData] = await Promise.all([
        fetchViolations({
          page: next.page ?? pagination.page,
          status,
          search,
        }),
        fetchNotifications().catch(() => ({ notifications: [] })),
      ]);
      setRows(data.violations || []);
      setPagination(data.pagination);
      setNotifications(notificationData.notifications || []);
      if (next.page === 1 && data.violations?.length) {
        setSelectedId(data.violations[0].id);
      }
    } catch (err) {
      setError(err.message);
    }
  }, [pagination.page, status, search]);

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
    setBusy(true);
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
    } finally {
      setBusy(false);
    }
  }

  async function notify() {
    if (!selectedId) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const data = await sendViolationNotification(selectedId);
      setNotice(data.message);
      await load({ page: pagination.page });
    } catch (err) {
      setError(err.message);
      await load({ page: pagination.page }).catch(() => {});
    } finally {
      setBusy(false);
    }
  }

  const selected = rows.find((row) => row.id === selectedId);
  const selectedNotification = notifications.find((item) => item.violationCode === selected?.violation_code);

  return (
    <div className="operations-page violations-page">
      <header className="page-header">
        <div>
          <span className="operations-eyebrow">Evidence and review</span>
          <h1 className="page-title">VIOLATIONS</h1>
          <p className="card-subtitle">
            A detection alone is never a violation. Every record here passed the calibrated
            speed gate and configured limit check.
          </p>
        </div>
      </header>

      {error && <div className="alert alert-error" role="alert"><AlertCircle size={18} />{error}</div>}
      {notice && <div className="alert alert-success" role="status"><CheckCircle2 size={18} />{notice}</div>}

      <section className="card">
        <div className="operations-toolbar">
          <label className="search-field">
            <Search size={16} />
            <input
              aria-label="Search violations"
              placeholder="Registration or violation ID"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => event.key === 'Enter' && load({ page: 1 })}
            />
          </label>
          <select className="select-input" value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">All statuses</option>
            <option value="Pending Review">Pending Review</option>
            <option value="Plate Verification Required">Plate Verification Required</option>
            <option value="NEEDS REVIEW">NEEDS REVIEW</option>
            <option value="Approved">Approved</option>
            <option value="Rejected">Rejected</option>
          </select>
          <button className="btn btn-secondary" type="button" onClick={() => load({ page: 1 })}>Search</button>
        </div>

        {!rows.length ? (
          <div className="empty-state">
            <h3>Nothing pending</h3>
            <p>Records appear only after a calibrated overspeed measurement and configured limit.</p>
          </div>
        ) : (
          <div className="review-layout">
            <div className="table-wrapper">
              <table className="data-table">
                <thead>
                  <tr><th>Violation</th><th>Registration</th><th>Speed</th><th>Status</th><th>State</th></tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr
                      key={row.id}
                      className={row.id === selectedId ? 'selected-row' : ''}
                      onClick={() => setSelectedId(row.id)}
                    >
                      <td>{row.violation_code}</td>
                      <td>{row.registration_number || 'PLATE NEEDS REVIEW'}</td>
                      <td>{row.measured_speed_kmh == null ? '—' : `${row.measured_speed_kmh} km/h`}</td>
                      <td><span className="status-badge">{row.status}</span></td>
                      <td><span className={`status-badge ${derivedStatus(row) === 'FAILED' ? 'status-rejected' : derivedStatus(row) === 'WORKING' ? 'status-normal' : 'status-pending-review'}`}>{derivedStatus(row)}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {selected && (
              <aside className="violation-detail">
                <h2 className="card-title">{selected.violation_code}</h2>
                <div className="status-pair">
                  <span className={`status-badge ${derivedStatus(selected) === 'FAILED' ? 'status-rejected' : derivedStatus(selected) === 'WORKING' ? 'status-normal' : 'status-pending-review'}`}>
                    {derivedStatus(selected)}
                  </span>
                  <span className="status-badge">{selected.status}</span>
                </div>
                {statusReason(selected, selectedNotification) && (
                  <p className="alert alert-warning">
                    <ShieldAlert size={16} />{statusReason(selected, selectedNotification)}
                  </p>
                )}

                <dl className="violation-metadata">
                  <div><dt>Vehicle</dt><dd>{selected.vehicle_category}</dd></div>
                  <div><dt>Camera</dt><dd>{selected.camera_name || selected.camera_code || '—'}</dd></div>
                  <div><dt>Location</dt><dd>{selected.location || '—'}</dd></div>
                  <div><dt>Captured</dt><dd>{selected.captured_at}</dd></div>
                  <div><dt>Measured speed</dt><dd>{selected.measured_speed_kmh == null ? 'Unavailable' : `${selected.measured_speed_kmh} km/h`}</dd></div>
                  <div><dt>Applicable limit</dt><dd>{selected.applicable_limit_kmh == null ? 'NOT CONFIGURED' : `${selected.applicable_limit_kmh} km/h`}</dd></div>
                  <div><dt>Excess</dt><dd>{selected.excess_speed_kmh == null ? '—' : `${selected.excess_speed_kmh} km/h`}</dd></div>
                  <div><dt>Limit source</dt><dd>{selected.applicable_limit_source || '—'}</dd></div>
                  <div><dt>Calibration</dt><dd>{selected.calibration_version || selected.calibration_id || '—'}</dd></div>
                  <div><dt>Speed confidence</dt><dd>{selected.speed_confidence == null ? 'Unavailable' : `${Math.round(selected.speed_confidence * 100)}%`}</dd></div>
                  <div><dt>OCR status</dt><dd>{selected.ocr_status || 'NOT CAPTURED'}</dd></div>
                  <div><dt>OCR confidence</dt><dd>{selected.plate_confidence == null ? 'Unavailable' : `${Math.round(selected.plate_confidence * 100)}%`}</dd></div>
                  <div><dt>Owner match</dt><dd>{selected.owner_match_status || 'UNMATCHED'}</dd></div>
                  <div><dt>Fine rule</dt><dd>{selected.fine_rule_id ? `Rule ${selected.fine_rule_id}` : 'NEEDS REVIEW'}</dd></div>
                  <div><dt>Fine amount</dt><dd>{selected.fine_amount == null ? 'NOT CONFIGURED' : `${selected.fine_amount} ${selected.currency || 'INR'}`}</dd></div>
                  <div><dt>Notification</dt><dd>{selectedNotification?.status || 'NOT SENT'}</dd></div>
                </dl>

                <div className="evidence-grid">
                  {selected.evidenceLinks?.vehicle && <img src={signedAssetUrl(selected.evidenceLinks.vehicle)} alt="Vehicle evidence" />}
                  {selected.evidenceLinks?.frame && <img src={signedAssetUrl(selected.evidenceLinks.frame)} alt="Evidence frame" />}
                  {selected.evidenceLinks?.plate && <img src={signedAssetUrl(selected.evidenceLinks.plate)} alt="Plate crop evidence" />}
                </div>

                {selected.status !== 'Approved' && selected.status !== 'Rejected' && (
                  <>
                    <label className="field-label">
                      Verified registration number
                      <input
                        className="text-input"
                        value={registration}
                        onChange={(event) => setRegistration(event.target.value.toUpperCase())}
                        placeholder="MH12AB1234"
                      />
                      <small>Only correct this after comparing the plate crop with the original evidence.</small>
                    </label>
                    <label className="field-label">
                      Review note / rejection reason
                      <textarea className="textarea-input" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
                    </label>
                    <div className="decision-actions">
                      <button className="btn btn-primary" type="button" onClick={() => decide('Approved')} disabled={busy}>
                        <CheckCircle2 size={16} />Accept
                      </button>
                      <button className="btn btn-danger" type="button" onClick={() => decide('Rejected')} disabled={busy}>
                        <XCircle size={16} />Reject
                      </button>
                      <button className="btn btn-secondary" type="button" onClick={() => decide('Plate Verification Required')} disabled={busy}>
                        Plate verification required
                      </button>
                    </div>
                  </>
                )}

                {selected.status === 'Approved' && selected.challan_code && (
                  <div className="challan-card print-area">
                    <span>
                      {selected.record_type === 'OFFICIAL CHALLAN'
                        ? 'OFFICIAL CHALLAN'
                        : 'INTERNAL VIOLATION RECORD — NOT AN OFFICIAL CHALLAN'}
                    </span>
                    <h3>{selected.challan_code}</h3>
                    <p>Registration: {selected.registration_number || 'PENDING REVIEW'}</p>
                    <p>Measured speed: {selected.measured_speed_kmh} km/h</p>
                    <p>Applicable limit: {selected.applicable_limit_kmh} km/h</p>
                    <p>Fine: {selected.fine_amount == null ? 'AUTHORIZED REVIEW REQUIRED' : `${selected.fine_amount} ${selected.currency || 'INR'}`}</p>
                    <div className="decision-actions">
                      <button
                        className="btn btn-secondary no-print"
                        type="button"
                        onClick={() => window.print()}
                      >
                        <Printer size={16} />Print record
                      </button>
                      <button
                        className="btn btn-primary no-print"
                        type="button"
                        onClick={notify}
                        disabled={busy || selected.owner_match_status !== 'MATCHED VERIFIED'}
                      >
                        <BellRing size={16} />Notify verified owner
                      </button>
                    </div>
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
