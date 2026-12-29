import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Bell,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileText,
  Printer,
  RefreshCw,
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
import { formatDateTime, formatSpeed, statusBadgeClass } from '../utils/format';

const RECORD_LABEL_FALLBACK = 'INTERNAL VIOLATION RECORD — NOT AN OFFICIAL GOVERNMENT CHALLAN';

const FILTER_TABS = [
  { key: 'open', label: 'Pending review' },
  { key: 'Approved', label: 'Approved / Challans' },
  { key: 'Rejected', label: 'Rejected' },
  { key: '', label: 'All' },
];

function isVerifiedMatch(violation) {
  return (violation?.ownerMatchStatus || violation?.owner_match_status) === 'MATCHED VERIFIED';
}

export default function Violations({ user }) {
  const canReview = Boolean(user?.role && ['admin', 'reviewer'].includes(user.role));

  const [statusFilter, setStatusFilter] = useState('open');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [violations, setViolations] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, pages: 1, total: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [selectedId, setSelectedId] = useState(null);

  const [plateInput, setPlateInput] = useState('');
  const [fineInput, setFineInput] = useState('');
  const [reasonInput, setReasonInput] = useState('');
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState(null);
  const [reviewMessage, setReviewMessage] = useState(null);

  const [notifications, setNotifications] = useState([]);
  const [notifyBusy, setNotifyBusy] = useState(false);
  const [notifyFeedback, setNotifyFeedback] = useState(null);

  const videoRef = useRef(null);
  const retryTimersRef = useRef([]);
  const selectedRef = useRef(null);

  const loadNotifications = useCallback(async () => {
    try {
      const data = await fetchNotifications();
      setNotifications(data.notifications || []);
    } catch {
      // Notification history is supplementary; surface main errors elsewhere.
    }
  }, []);

  const loadViolations = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchViolations({ page, limit: 100, status: statusFilter, search });
      const rows = data.violations || [];
      setViolations(rows);
      setPagination(data.pagination || { page: 1, pages: 1, total: rows.length });
      setError(null);
      setSelectedId((current) => (
        current && rows.some((row) => row.id === current) ? current : (rows[0]?.id ?? null)
      ));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [page, statusFilter, search]);

  useEffect(() => {
    loadViolations();
  }, [loadViolations]);

  useEffect(() => {
    loadNotifications();
  }, [loadNotifications]);

  useEffect(() => {
    const timers = retryTimersRef.current;
    return () => {
      timers.forEach((timer) => clearTimeout(timer));
      timers.length = 0;
    };
  }, []);

  const selected = violations.find((row) => row.id === selectedId) || null;
  selectedRef.current = selected;

  useEffect(() => {
    const current = selectedRef.current;
    setPlateInput(current?.registration_number || '');
    setFineInput('');
    setReasonInput('');
    setReviewError(null);
    setReviewMessage(null);
    setNotifyFeedback(null);
  }, [selectedId]);

  async function handleDecision(decision) {
    if (!selected) return;
    setReviewError(null);
    setReviewMessage(null);

    const reg = plateInput.trim().toUpperCase();
    const reason = reasonInput.trim();

    if (decision === 'Approved' && !reg) {
      setReviewError('Enter a valid Indian registration number before approval.');
      return;
    }
    if (decision === 'Rejected' && !reason) {
      setReviewError('A rejection reason is required.');
      return;
    }
    if (fineInput !== '' && (!Number.isFinite(Number(fineInput)) || Number(fineInput) < 0)) {
      setReviewError('Fine amount must be a number greater than or equal to zero.');
      return;
    }

    const body = { decision };
    if (reg) body.registrationNumber = reg;
    if (reason) body.reason = reason;
    if (decision === 'Approved' && fineInput !== '') body.fineAmount = Number(fineInput);

    setReviewBusy(true);
    try {
      const data = await reviewViolation(selected.id, body);
      setReviewMessage(data.message || `Violation updated: ${decision}.`);
      setSelectedId(selected.id);
      setPage(1);
      if (decision === 'Approved' && statusFilter === 'open') {
        setStatusFilter('Approved');
      } else if (decision === 'Rejected' && statusFilter === 'open') {
        setStatusFilter('Rejected');
      } else {
        await loadViolations();
      }
      await loadNotifications();
      retryTimersRef.current.forEach((timer) => clearTimeout(timer));
      retryTimersRef.current = [
        setTimeout(loadNotifications, 1500),
        setTimeout(loadNotifications, 3500),
      ];
    } catch (err) {
      const payloadStatus = err.payload?.status;
      setReviewError(`${payloadStatus ? `${payloadStatus}: ` : ''}${err.payload?.error || err.message}`);
    } finally {
      setReviewBusy(false);
    }
  }

  async function handleNotifyOwner() {
    if (!selected) return;
    setNotifyBusy(true);
    setNotifyFeedback(null);
    try {
      const data = await sendViolationNotification(selected.id);
      const delivery = data.delivery || {};
      const sentLabel = delivery.sent
        ? 'sent: yes (provider confirmed)'
        : (delivery.testProviderAccepted ? 'sent: no — test provider only, no real SMS sent' : 'sent: no');
      setNotifyFeedback({
        type: delivery.sent ? 'success' : 'warning',
        text: `${data.message || 'Notification request processed.'} Status: ${delivery.status || data.status || 'unknown'}; ${sentLabel}; attempts: ${delivery.attempts ?? 0}.`,
      });
    } catch (err) {
      const status = err.payload?.status;
      const base = err.payload?.error || err.message;
      const lastError = err.payload?.delivery?.lastError;
      setNotifyFeedback({
        type: status === 'DUPLICATE_BLOCKED' ? 'warning' : 'error',
        text: `${status ? `${status} — ` : ''}${base}${lastError ? ` (${lastError})` : ''}`,
      });
    } finally {
      setNotifyBusy(false);
      loadNotifications();
    }
  }

  function jumpToEvidenceStart() {
    if (!videoRef.current || !selected) return;
    const start = Number(selected.evidence_video_start_seconds);
    if (Number.isFinite(start) && start >= 0) {
      videoRef.current.currentTime = start;
    }
    videoRef.current.play().catch(() => {});
  }

  const evidence = selected?.evidenceLinks || {};
  const vehicleUrl = evidence.vehicle ? signedAssetUrl(evidence.vehicle) : '';
  const frameUrl = evidence.frame ? signedAssetUrl(evidence.frame) : (vehicleUrl || '');
  const plateUrl = evidence.plate ? signedAssetUrl(evidence.plate) : '';
  const videoUrl = evidence.video ? signedAssetUrl(evidence.video) : '';
  const ownerVerified = isVerifiedMatch(selected);
  const ownerMatch = selected?.ownerMatchStatus || selected?.owner_match_status || 'UNMATCHED';
  const isFinalized = selected?.status === 'Approved' || selected?.status === 'Rejected';
  const challan = selected?.challan || null;
  const violationNotifications = notifications.filter((n) => Number(n.violationId) === Number(selected?.id));
  const measuredSpeed = selected?.measuredSpeedKmh ?? selected?.measured_speed_kmh;
  const limitSpeed = selected?.applicableLimitKmh ?? selected?.applicable_limit_kmh;
  const excessSpeed = selected?.excess_speed_kmh != null
    ? Number(selected.excess_speed_kmh)
    : (measuredSpeed != null && limitSpeed != null ? Number(measuredSpeed) - Number(limitSpeed) : null);

  return (
    <div className="operations-page violations-page stack-lg">
      <div className="page-header">
        <div className="page-header-main">
          <span className="operations-eyebrow">LaneLens</span>
          <h1 className="page-title">VIOLATIONS</h1>
          <p className="card-subtitle">
            Review speed violation candidates, verify plates and owner matches, and manage internal violation records.
          </p>
        </div>
        <div className="header-actions">
          <span className="status-badge status-pending-review">Internal workflow only</span>
        </div>
      </div>

      <div className="alert alert-info policy-banner">
        <ShieldAlert size={18} />
        <span>
          <strong>INTERNAL VIOLATION RECORD — NOT AN OFFICIAL GOVERNMENT CHALLAN.</strong>{' '}
          Accepting a candidate creates one persistent internal record. It is never a government challan or official traffic fine notice.
        </span>
      </div>

      <section className="card">
        <div className="operations-toolbar violations-toolbar no-print">
          <div className="filter-tabs" role="tablist" aria-label="Violation status filter">
            {FILTER_TABS.map((tab) => (
              <button
                key={tab.key || 'all'}
                type="button"
                role="tab"
                aria-selected={statusFilter === tab.key}
                className={`filter-tab${statusFilter === tab.key ? ' active' : ''}`}
                onClick={() => { setStatusFilter(tab.key); setPage(1); }}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <form
            className="search-field"
            onSubmit={(event) => { event.preventDefault(); setPage(1); setSearch(searchInput.trim()); }}
          >
            <Search size={15} />
            <input
              type="search"
              aria-label="Search violations"
              placeholder="Search plate or violation code"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
            />
            <button type="submit" className="btn btn-secondary btn-small">Search</button>
          </form>
          <button type="button" className="btn btn-secondary btn-small" onClick={() => { loadViolations(); loadNotifications(); }} disabled={loading}>
            <RefreshCw size={14} />Refresh
          </button>
        </div>
        {error && <div className="alert alert-error" role="alert"><AlertCircle size={18} />{error}</div>}
      </section>

      <div className="violations-layout">
        <section className="card violations-list-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Records ({pagination.total})</h2>
              <p className="card-subtitle">Page {pagination.page} of {pagination.pages}</p>
            </div>
          </div>
          <div className="table-wrapper">
            <table className="data-table violations-table">
              <thead>
                <tr>
                  <th>Plate</th>
                  <th>Speed / Limit</th>
                  <th>Status</th>
                  <th>Date</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={4} className="cell-empty">Loading violations…</td></tr>
                ) : violations.length === 0 ? (
                  <tr><td colSpan={4} className="cell-empty">No violations in this filter.</td></tr>
                ) : violations.map((v) => (
                  <tr
                    key={v.id}
                    className={v.id === selectedId ? 'selected-row clickable-row' : 'clickable-row'}
                    onClick={() => setSelectedId(v.id)}
                  >
                    <td>
                      <div className="cell-strong">{v.registration_number || 'UNREADABLE'}</div>
                      <div className="cell-sub">{v.violation_code || `VID-${v.id}`}</div>
                    </td>
                    <td>
                      <span className={Number(v.measured_speed_kmh) > Number(v.applicable_limit_kmh) ? 'over' : ''}>
                        {v.measured_speed_kmh != null ? `${Number(v.measured_speed_kmh).toFixed(1)}` : '—'}
                      </span>
                      <span className="num-unit"> / {v.applicable_limit_kmh ?? '—'} km/h</span>
                    </td>
                    <td><span className={`status-badge ${statusBadgeClass(v.status)}`}>{v.status}</span></td>
                    <td><small>{formatDateTime(v.captured_at)}</small></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {pagination.pages > 1 && (
            <div className="pagination no-print">
              <button type="button" className="btn btn-secondary btn-small" disabled={page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                <ChevronLeft size={14} />Prev
              </button>
              <span>Page {pagination.page} / {pagination.pages}</span>
              <button type="button" className="btn btn-secondary btn-small" disabled={page >= pagination.pages || loading} onClick={() => setPage((p) => p + 1)}>
                Next<ChevronRight size={14} />
              </button>
            </div>
          )}
        </section>

        <section className="card violations-detail-panel" aria-label="Violation details">
          {!selected ? (
            <div className="empty-state">
              <FileText size={28} />
              <h3>Select a violation</h3>
              <p>Choose a record from the list to review evidence and owner match details.</p>
            </div>
          ) : (
            <div className="violation-detail-content">
              <div className="card-header">
                <div>
                  <h2 className="card-title">{selected.registration_number || 'Plate unreadable'} · {selected.violation_code || `VID-${selected.id}`}</h2>
                  <p className="card-subtitle">{selected.vehicle_category || 'Vehicle'} · captured {formatDateTime(selected.captured_at)}</p>
                </div>
                <span className={`status-badge ${statusBadgeClass(selected.status)}`}>{selected.status}</span>
              </div>

              {reviewError && <div className="alert alert-error no-print" role="alert"><AlertCircle size={18} />{reviewError}</div>}
              {reviewMessage && <div className="alert alert-success no-print" role="status"><CheckCircle2 size={18} />{reviewMessage}</div>}

              <h3 className="section-mini-title">Evidence images</h3>
              <div className="evidence-grid evidence-grid-detailed no-print-bg">
                <figure className="evidence-figure">
                  {vehicleUrl
                    ? <a href={vehicleUrl} target="_blank" rel="noreferrer"><img src={vehicleUrl} alt="Detected vehicle crop" /></a>
                    : <div className="muted-evidence evidence-missing">Vehicle image unavailable</div>}
                  <figcaption>Vehicle crop</figcaption>
                </figure>
                <figure className="evidence-figure">
                  {frameUrl
                    ? <a href={frameUrl} target="_blank" rel="noreferrer"><img src={frameUrl} alt="Full evidence frame" /></a>
                    : <div className="muted-evidence evidence-missing">Full frame unavailable</div>}
                  <figcaption>Full frame</figcaption>
                </figure>
                <figure className="evidence-figure">
                  {plateUrl
                    ? <a href={plateUrl} target="_blank" rel="noreferrer"><img src={plateUrl} alt="Number plate crop" /></a>
                    : <div className="muted-evidence evidence-missing">Plate crop unavailable</div>}
                  <figcaption>Number plate crop</figcaption>
                </figure>
              </div>

              <div className="evidence-video-block no-print">
                <div className="card-header compact">
                  <h3 className="card-title">Video evidence</h3>
                  {selected.evidence_video_start_seconds != null && (
                    <span className="muted-copy">Event timestamp: {Number(selected.evidence_video_start_seconds).toFixed(2)} s into video</span>
                  )}
                </div>
                {videoUrl ? (
                  <>
                    <video
                      ref={videoRef}
                      key={videoUrl}
                      controls
                      preload="metadata"
                      src={videoUrl}
                      className="evidence-video"
                    />
                    <div className="evidence-video-actions">
                      {selected.evidence_video_start_seconds != null && (
                        <button type="button" className="btn btn-secondary btn-small" onClick={jumpToEvidenceStart}>
                          Jump to event ({Number(selected.evidence_video_start_seconds).toFixed(1)} s)
                        </button>
                      )}
                      <a className="link-secondary" href={videoUrl} target="_blank" rel="noreferrer">Open video in new tab</a>
                    </div>
                  </>
                ) : (
                  <p className="muted-copy">Video evidence is unavailable for this violation.</p>
                )}
              </div>

              <h3 className="section-mini-title">Violation & owner match details</h3>
              <dl className="violation-metadata detail-meta-wide">
                <div>
                  <dt>Measured speed</dt>
                  <dd>{formatSpeed(measuredSpeed)}</dd>
                </div>
                <div>
                  <dt>Speed limit</dt>
                  <dd>{formatSpeed(limitSpeed, 0)}</dd>
                </div>
                <div>
                  <dt>Excess speed</dt>
                  <dd>{excessSpeed != null && Number.isFinite(excessSpeed) ? `+${excessSpeed.toFixed(1)} km/h` : '—'}</dd>
                </div>
                <div>
                  <dt>Date / time</dt>
                  <dd>{formatDateTime(selected.captured_at)}</dd>
                </div>
                <div className="span-2">
                  <dt>Violation reason</dt>
                  <dd>{selected.violation_reason || '—'}</dd>
                </div>
                <div className="span-2">
                  <dt>Limit source</dt>
                  <dd>{selected.applicable_limit_source || '—'}</dd>
                </div>
                <div>
                  <dt>Plate OCR status</dt>
                  <dd>{selected.ocr_status || '—'}{selected.plate_confidence != null ? ` (${Math.round(Number(selected.plate_confidence) * 100)}%)` : ''}</dd>
                </div>
                <div>
                  <dt>Review status</dt>
                  <dd>{selected.status}{selected.processing_status ? ` · ${selected.processing_status}` : ''}</dd>
                </div>
                <div>
                  <dt>Owner match</dt>
                  <dd><span className={`status-badge ${statusBadgeClass(ownerMatch)}`}>{ownerMatch}</span></dd>
                </div>
                <div>
                  <dt>Owner name (verified only)</dt>
                  <dd>{ownerVerified ? (selected.ownerName || selected.owner_name || '—') : 'Not shown — owner not verified'}</dd>
                </div>
                <div>
                  <dt>Owner mobile (masked, verified only)</dt>
                  <dd>{ownerVerified ? (selected.ownerMobileMasked || selected.owner_mobile_masked || '—') : 'Not shown — owner not verified'}</dd>
                </div>
                <div>
                  <dt>Challan / reference</dt>
                  <dd>{selected.challan_code || '—'}</dd>
                </div>
              </dl>

              {selected.review_notes && (
                <div className="saved-notes no-print">
                  <strong>Review notes</strong>
                  <p>{selected.review_notes}</p>
                </div>
              )}

              {!isFinalized && (
                <div className="review-block no-print">
                  <h3 className="card-title">Review decision</h3>
                  {!canReview && (
                    <p className="muted-copy">Reviewer or admin role is required to accept, reject or correct plates on violations.</p>
                  )}
                  <div className="review-form-grid">
                    <label className="field-label">
                      Registration number (Indian plate)
                      <input
                        className="text-input"
                        value={plateInput}
                        onChange={(event) => setPlateInput(event.target.value.toUpperCase())}
                        placeholder="MH12AB1234"
                        disabled={!canReview || reviewBusy}
                      />
                    </label>
                    <label className="field-label">
                      Fine amount override (INR, optional)
                      <input
                        className="text-input"
                        type="number"
                        min="0"
                        step="1"
                        value={fineInput}
                        onChange={(event) => setFineInput(event.target.value)}
                        placeholder="Uses fine rule / default fine when blank"
                        disabled={!canReview || reviewBusy}
                      />
                    </label>
                  </div>
                  <label className="field-label reason-field">
                    Review reason / notes (required for rejection)
                    <textarea
                      className="textarea-input"
                      rows={3}
                      value={reasonInput}
                      onChange={(event) => setReasonInput(event.target.value)}
                      placeholder="Evidence verified, plate confirmed… or reason for rejection"
                      disabled={!canReview || reviewBusy}
                    />
                  </label>
                  <div className="decision-actions">
                    <button type="button" className="btn btn-success" onClick={() => handleDecision('Approved')} disabled={!canReview || reviewBusy}>
                      <CheckCircle2 size={16} />Accept & create record
                    </button>
                    <button type="button" className="btn btn-danger" onClick={() => handleDecision('Rejected')} disabled={!canReview || reviewBusy}>
                      <XCircle size={16} />Reject
                    </button>
                    <button type="button" className="btn btn-secondary" onClick={() => handleDecision('Plate Verification Required')} disabled={!canReview || reviewBusy}>
                      Plate verification required
                    </button>
                  </div>
                </div>
              )}

              {isFinalized && (
                <p className="muted-copy finalized-note no-print">
                  Decision finalized as <strong>{selected.status}</strong>. Finalized violations cannot be changed.
                </p>
              )}

              {selected.status === 'Approved' && (
                <>
                  <article className="challan-card print-area" aria-label="Internal violation record">
                    <div className="challan-header">
                      <div>
                        <span className="challan-eyebrow">LaneLens Internal Enforcement Record</span>
                        <h3 className="challan-id">{challan?.reference || selected.challan_code || `IRV-${selected.id}`}</h3>
                      </div>
                      <span className="status-badge status-approved">{challan?.status || 'RECORDED'}</span>
                    </div>
                    <p className="record-label-banner">
                      {challan?.recordLabel || challan?.record_label || selected.recordLabel || RECORD_LABEL_FALLBACK}
                    </p>
                    <dl className="challan-grid">
                      <div className="challan-field">
                        <dt>Registration</dt>
                        <dd>{challan?.registration_number || selected.registration_number}</dd>
                      </div>
                      <div className="challan-field">
                        <dt>Vehicle category</dt>
                        <dd>{challan?.vehicle_category || selected.vehicle_category || '—'}</dd>
                      </div>
                      <div className="challan-field">
                        <dt>Fine amount</dt>
                        <dd>{`INR ${Number(challan?.fine_amount ?? selected.fine_amount ?? 0).toLocaleString('en-IN')}`} {challan?.currency && challan.currency !== 'INR' ? challan.currency : ''}</dd>
                      </div>
                      <div className="challan-field">
                        <dt>Measured speed</dt>
                        <dd>{formatSpeed(challan?.measured_speed_kmh ?? measuredSpeed)}</dd>
                      </div>
                      <div className="challan-field">
                        <dt>Speed limit</dt>
                        <dd>{formatSpeed(challan?.limit_kmh ?? limitSpeed, 0)}</dd>
                      </div>
                      <div className="challan-field">
                        <dt>Issued on</dt>
                        <dd>{formatDateTime(challan?.issued_at || selected.reviewed_at)}</dd>
                      </div>
                      <div className="challan-field span-2">
                        <dt>Reason</dt>
                        <dd>{challan?.violation_reason || selected.violation_reason || 'Overspeed'}</dd>
                      </div>
                      <div className="challan-field">
                        <dt>Record type</dt>
                        <dd>{challan?.record_type || challan?.recordType || 'INTERNAL VIOLATION RECORD'}</dd>
                      </div>
                    </dl>
                    {(challan?.owner_name || challan?.owner_mobile_masked) && (
                      <p className="challan-note">
                        Verified owner: {challan.owner_name || '—'} · {challan.owner_mobile_masked || '—'}
                      </p>
                    )}
                    <p className="challan-note">
                      Stored in the internal LaneLens database only. Not issued by, affiliated with or verifiable through any government transport authority.
                    </p>
                    <div className="decision-actions challan-actions no-print">
                      <button type="button" className="btn btn-primary btn-small" onClick={() => window.print()}>
                        <Printer size={14} />Print record
                      </button>
                    </div>
                  </article>

                  <div className="review-block notify-block no-print">
                    <h3 className="card-title">Notify owner</h3>
                    <p className="muted-copy">
                      SMS is sent only to a verified, consenting owner match (<code>MATCHED VERIFIED</code>) using a real configured
                      provider (<code>webhook</code> or <code>twilio</code>). Unconfigured, test or console providers never send a real SMS and are reported honestly.
                      Confirmed notifications cannot be sent twice.
                    </p>
                    <dl className="notify-status-line">
                      <div><dt>Owner match</dt><dd>{ownerMatch}</dd></div>
                      <div><dt>Owner contact</dt><dd>{ownerVerified ? (selected.ownerMobileMasked || selected.owner_mobile_masked || '—') : 'Not available'}</dd></div>
                    </dl>

                    <button type="button" className="btn btn-primary" onClick={handleNotifyOwner} disabled={notifyBusy}>
                      <Bell size={16} />{notifyBusy ? 'Contacting SMS provider…' : 'Notify owner'}
                    </button>

                    {notifyFeedback && (
                      <div className={`alert notify-feedback ${notifyFeedback.type === 'success' ? 'alert-success' : notifyFeedback.type === 'warning' ? 'alert-warning' : 'alert-error'}`} role={notifyFeedback.type === 'error' ? 'alert' : 'status'}>
                        <AlertCircle size={18} />
                        <span>{notifyFeedback.text}</span>
                      </div>
                    )}

                    <div className="notification-history">
                      <div className="card-header compact">
                        <h4 className="card-title">Delivery history for this violation</h4>
                        <button type="button" className="btn btn-secondary btn-small" onClick={loadNotifications}>Refresh status</button>
                      </div>
                      {violationNotifications.length === 0 ? (
                        <p className="muted-copy">No notification attempts recorded yet for this violation.</p>
                      ) : (
                        <div className="table-wrapper">
                          <table className="data-table">
                            <thead>
                              <tr>
                                <th>Status</th>
                                <th>Recipient</th>
                                <th>Provider</th>
                                <th>Attempts</th>
                                <th>Sent at</th>
                                <th>Last error</th>
                              </tr>
                            </thead>
                            <tbody>
                              {violationNotifications.map((n) => {
                                const testOnly = n.status === 'LOCAL_TEST_ONLY' || n.status === 'TEST_PROVIDER';
                                return (
                                  <tr key={n.id}>
                                    <td>
                                      <span className={`status-badge ${statusBadgeClass(n.status)}`}>{n.status}</span>
                                      {testOnly && <small className="cell-sub">Test only — no real SMS</small>}
                                    </td>
                                    <td>{n.recipientMasked || '—'}</td>
                                    <td>{n.provider || '—'}</td>
                                    <td>{n.attempts ?? 0}</td>
                                    <td>{formatDateTime(n.sentAt)}</td>
                                    <td><small>{n.lastError || '—'}</small></td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
