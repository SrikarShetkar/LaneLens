import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, KeyRound, MessageSquare, Smartphone, Trash2 } from 'lucide-react';
import {
  createOwnerRegistration,
  deleteOwnerRegistration,
  fetchOwnerRegistrations,
  resendOwnerOtp,
  verifyOwnerOtp,
} from '../services/operationsService';
import { formatDateTime, statusBadgeClass } from '../utils/format';

const CONSENT_TEXT = 'I confirm that I am authorized to register this vehicle and that the mobile number belongs to me.';

const EMPTY_FORM = {
  registrationNumber: '',
  vehicleType: 'Car',
  ownerName: '',
  mobileNumber: '',
  emailAddress: '',
  consentConfirmed: false,
};

export default function OwnerOtpPanel() {
  const [owners, setOwners] = useState([]);
  const [form, setForm] = useState(EMPTY_FORM);
  const [otpById, setOtpById] = useState({});
  const [ownerTokens, setOwnerTokens] = useState({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [rowBusyId, setRowBusyId] = useState(null);
  const [feedback, setFeedback] = useState(null);

  const load = useCallback(async () => {
    try {
      const data = await fetchOwnerRegistrations();
      setOwners(data.registrations || []);
    } catch (err) {
      setFeedback({ type: 'error', text: `Could not load owner registrations: ${err.message}` });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function handleCreate(event) {
    event.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      const data = await createOwnerRegistration({
        registrationNumber: form.registrationNumber.trim().toUpperCase(),
        vehicleType: form.vehicleType,
        ownerName: form.ownerName.trim(),
        mobileNumber: form.mobileNumber.trim(),
        emailAddress: form.emailAddress.trim() || undefined,
        consentConfirmed: form.consentConfirmed,
        consentText: CONSENT_TEXT,
      });
      const verification = data.verification || {};
      if (verification.status === 'BLOCKED') {
        setFeedback({
          type: 'warning',
          text: `Registration saved, but OTP delivery is BLOCKED: ${verification.reason || 'SMS provider is not configured or unavailable.'}`,
        });
      } else {
        setFeedback({
          type: 'success',
          text: `Registration saved. OTP delivery status: ${verification.status || 'UNKNOWN'}${verification.provider ? ` (${verification.provider})` : ''}. ${data.notice || ''}`.trim(),
        });
      }
      setForm(EMPTY_FORM);
      await load();
    } catch (err) {
      const status = err.payload?.status;
      setFeedback({
        type: 'error',
        text: `${status ? `${status} — ` : ''}${err.payload?.error || err.message}`,
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleVerify(id) {
    const otp = String(otpById[id] || '').trim();
    if (!otp) {
      setFeedback({ type: 'error', text: 'Enter the six-digit OTP to verify this registration.' });
      return;
    }
    setRowBusyId(id);
    setFeedback(null);
    try {
      const data = await verifyOwnerOtp(id, otp);
      if (data.ownerToken) {
        setOwnerTokens((prev) => ({ ...prev, [id]: data.ownerToken }));
      }
      setOtpById((prev) => ({ ...prev, [id]: '' }));
      setFeedback({ type: 'success', text: data.message || 'Mobile number verified. Owner-managed registration is active.' });
      await load();
    } catch (err) {
      setFeedback({ type: 'error', text: err.payload?.error || err.message });
    } finally {
      setRowBusyId(null);
    }
  }

  async function handleResend(id) {
    setRowBusyId(id);
    setFeedback(null);
    try {
      const data = await resendOwnerOtp(id);
      if (data.status === 'BLOCKED') {
        setFeedback({ type: 'warning', text: `OTP resend status: BLOCKED (${data.provider || 'SMS provider unavailable'}).` });
      } else {
        setFeedback({ type: 'success', text: `OTP resend status: ${data.status} (${data.provider || 'provider'}).` });
      }
      await load();
    } catch (err) {
      const status = err.payload?.status;
      setFeedback({
        type: 'error',
        text: `${status ? `${status} — ` : ''}${err.payload?.error || err.message}`,
      });
      await load();
    } finally {
      setRowBusyId(null);
    }
  }

  async function handleRemove(id) {
    setRowBusyId(id);
    setFeedback(null);
    try {
      const data = await deleteOwnerRegistration(id, ownerTokens[id] || null);
      setOwnerTokens((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setFeedback({ type: 'success', text: data.message || 'Owner registration removed.' });
      await load();
    } catch (err) {
      setFeedback({
        type: 'error',
        text: `${err.payload?.error || err.message} (Removal requires admin/reviewer role or verifying the OTP for this owner.)`,
      });
    } finally {
      setRowBusyId(null);
    }
  }

  return (
    <section className="card owner-otp-panel" aria-labelledby="owner-otp-heading">
      <div className="card-header">
        <div>
          <h2 className="card-title" id="owner-otp-heading">Owner OTP management</h2>
          <p className="card-subtitle">
            Consent-based owner-managed contact fallback. Mobile numbers are encrypted with AES-256-GCM and shown masked only. This is not government RTO verification.
          </p>
        </div>
        <Smartphone size={20} />
      </div>

      {feedback && (
        <div
          className={`alert ${feedback.type === 'success' ? 'alert-success' : feedback.type === 'warning' ? 'alert-warning' : 'alert-error'}`}
          role={feedback.type === 'error' ? 'alert' : 'status'}
        >
          {feedback.type === 'success' ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
          <span>{feedback.text}</span>
        </div>
      )}

      <form className="owner-create-form" onSubmit={handleCreate}>
        <label className="field-label">
          Registration number
          <input
            className="text-input"
            value={form.registrationNumber}
            onChange={(event) => setForm({ ...form, registrationNumber: event.target.value.toUpperCase() })}
            placeholder="MH12AB1234 or BH plate"
            required
          />
        </label>
        <label className="field-label">
          Vehicle type
          <select className="select-input" value={form.vehicleType} onChange={(event) => setForm({ ...form, vehicleType: event.target.value })}>
            <option>Car</option>
            <option>Motorcycle</option>
            <option>Bus</option>
            <option>Truck</option>
            <option>Other</option>
          </select>
        </label>
        <label className="field-label">
          Owner name
          <input
            className="text-input"
            value={form.ownerName}
            onChange={(event) => setForm({ ...form, ownerName: event.target.value })}
            required
          />
        </label>
        <label className="field-label">
          Mobile number (10 digits)
          <input
            className="text-input"
            inputMode="numeric"
            value={form.mobileNumber}
            onChange={(event) => setForm({ ...form, mobileNumber: event.target.value.replace(/\D/g, '').slice(0, 10) })}
            placeholder="9876543210"
            required
          />
        </label>
        <label className="field-label owner-email-field">
          Email (optional)
          <input
            className="text-input"
            type="email"
            value={form.emailAddress}
            onChange={(event) => setForm({ ...form, emailAddress: event.target.value })}
          />
        </label>
        <label className="stationary-check consent-check">
          <input
            type="checkbox"
            checked={form.consentConfirmed}
            onChange={(event) => setForm({ ...form, consentConfirmed: event.target.checked })}
            required
          />
          <span>{CONSENT_TEXT}</span>
        </label>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          <MessageSquare size={16} />{busy ? 'Saving…' : 'Register and send OTP'}
        </button>
      </form>

      <div className="table-wrapper owner-table-wrap">
        <table className="data-table owner-table">
          <thead>
            <tr>
              <th>Registration</th>
              <th>Owner / vehicle</th>
              <th>Mobile (masked)</th>
              <th>Status / OTP delivery</th>
              <th>OTP verification & actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={5} className="cell-empty">Loading registrations…</td></tr>
            ) : owners.length === 0 ? (
              <tr><td colSpan={5} className="cell-empty">No owner registrations yet.</td></tr>
            ) : owners.map((owner) => (
              <tr key={owner.id}>
                <td className="cell-strong">{owner.registrationNumber}</td>
                <td>
                  <div>{owner.ownerName}</div>
                  <small className="cell-sub">{owner.vehicleType}{owner.consentConfirmed ? ' · consent recorded' : ' · no consent'}</small>
                </td>
                <td>{owner.mobileMasked}</td>
                <td>
                  <div className="plate-cell">
                    <span className={`status-badge ${statusBadgeClass(owner.verificationStatus)}`}>{owner.verificationStatus || 'PENDING'}</span>
                    <small className="muted-copy">
                      OTP delivery: {owner.otpDeliveryStatus || '—'}
                      {owner.otpDeliveryProvider ? ` (${owner.otpDeliveryProvider})` : ''}
                    </small>
                    {owner.verificationStatus === 'VERIFIED' && <small className="muted-copy">Verified {formatDateTime(owner.verifiedAt)}</small>}
                  </div>
                </td>
                <td>
                  <div className="owner-row-actions">
                    {owner.verificationStatus !== 'VERIFIED' && (
                      <>
                        <input
                          className="text-input otp-inline-input"
                          inputMode="numeric"
                          maxLength={6}
                          placeholder="6-digit OTP"
                          aria-label={`OTP for ${owner.registrationNumber}`}
                          value={otpById[owner.id] || ''}
                          onChange={(event) => setOtpById((prev) => ({ ...prev, [owner.id]: event.target.value.replace(/\D/g, '').slice(0, 6) }))}
                        />
                        <button
                          type="button"
                          className="btn btn-primary btn-small"
                          onClick={() => handleVerify(owner.id)}
                          disabled={rowBusyId === owner.id}
                        >
                          <KeyRound size={13} />Verify OTP
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          onClick={() => handleResend(owner.id)}
                          disabled={rowBusyId === owner.id}
                        >
                          Resend
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="btn btn-danger btn-small"
                      onClick={() => handleRemove(owner.id)}
                      disabled={rowBusyId === owner.id}
                    >
                      <Trash2 size={13} />Remove
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted-copy">
        OTP codes are hashed, expire after 10 minutes and have attempt limits. Verifying an owner automatically matches their plate on non-rejected violations as <code>MATCHED VERIFIED</code>.
      </p>
    </section>
  );
}
