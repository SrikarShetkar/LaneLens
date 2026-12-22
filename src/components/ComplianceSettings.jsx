import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  BadgeCheck,
  Building2,
  CheckCircle2,
  KeyRound,
  MessageSquare,
  ShieldAlert,
  Smartphone,
} from 'lucide-react';
import {
  createFineRule,
  createOwnerRegistration,
  deleteOwnerRegistration,
  fetchFineRules,
  fetchIntegrations,
  fetchOwnerRegistrations,
  resendOwnerOtp,
  updateOwnerRegistration,
  verifyOwnerOtp,
} from '../services/operationsService';

function stateLabel(value) {
  const text = String(value || '').toUpperCase();
  if (['CONFIGURED', 'AVAILABLE', 'VERIFIED', 'WORKING'].includes(text)) return 'WORKING';
  if (['BLOCKED', 'NOT CONFIGURED', 'GOVERNMENT INTEGRATION NOT CONFIGURED'].includes(text)) return 'BLOCKED';
  if (['FAILED', 'INVALID'].includes(text)) return 'FAILED';
  return 'NOT TESTED';
}

function stateClass(value) {
  const label = stateLabel(value);
  if (label === 'WORKING') return 'status-normal';
  if (label === 'BLOCKED' || label === 'FAILED') return 'status-rejected';
  return 'status-pending-review';
}

const emptyOwnerForm = {
  registrationNumber: '',
  vehicleType: 'Car',
  ownerName: '',
  mobileNumber: '',
  emailAddress: '',
  consentConfirmed: false,
};

export default function ComplianceSettings() {
  const [integrations, setIntegrations] = useState(null);
  const [owners, setOwners] = useState([]);
  const [rules, setRules] = useState([]);
  const [ownerForm, setOwnerForm] = useState(emptyOwnerForm);
  const [otp, setOtp] = useState('');
  const [pendingOwner, setPendingOwner] = useState(null);
  const [ownerToken, setOwnerToken] = useState('');
  const [ruleForm, setRuleForm] = useState({
    ruleCode: '',
    vehicleCategory: 'Car',
    description: '',
    amount: '',
    legalSource: '',
    effectiveFrom: new Date().toISOString().slice(0, 10),
  });
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [integrationData, ownerData, ruleData] = await Promise.all([
      fetchIntegrations(),
      fetchOwnerRegistrations(),
      fetchFineRules(),
    ]);
    setIntegrations(integrationData);
    setOwners(ownerData.registrations || []);
    setRules(ruleData.rules || []);
  }, []);

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, [load]);

  async function registerOwner(event) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const data = await createOwnerRegistration({
        ...ownerForm,
        consentText:
          'I confirm that I am authorized to register this vehicle and that the mobile number belongs to me.',
      });
      setPendingOwner(data.registration);
      setOwnerToken('');
      setOwnerForm(emptyOwnerForm);
      setNotice(
        data.verification.status === 'BLOCKED'
          ? `Registration saved but OTP delivery is BLOCKED: ${data.verification.reason}`
          : `OTP delivery status: ${data.verification.status} (${data.verification.provider}).`
      );
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function confirmOtp(event) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const data = await verifyOwnerOtp(pendingOwner.id, otp);
      setOwnerToken(data.ownerToken);
      setOtp('');
      setPendingOwner(null);
      setNotice(data.message);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function sendOtpAgain() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const data = await resendOwnerOtp(pendingOwner.id);
      setNotice(`New OTP delivery status: ${data.status}.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function removeOwner(id) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await deleteOwnerRegistration(id, ownerToken || null);
      setNotice('Owner registration removed.');
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveRule(event) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await createFineRule({
        ...ruleForm,
        amount: ruleForm.amount === '' ? null : Number(ruleForm.amount),
      });
      setRuleForm({
        ...ruleForm,
        ruleCode: '',
        description: '',
        legalSource: '',
        amount: '',
      });
      setNotice('Fine rule saved. It will not be applied until its effective date.');
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="compliance-settings">
      {error && <div className="alert alert-error" role="alert"><AlertCircle size={18} />{error}</div>}
      {notice && <div className="alert alert-success" role="status"><CheckCircle2 size={18} />{notice}</div>}

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Integration status</h2>
            <p className="card-subtitle">
              External services remain disabled until authorized credentials are supplied.
            </p>
          </div>
          <button className="btn btn-secondary" type="button" onClick={() => load().catch((err) => setError(err.message))}>
            Refresh
          </button>
        </div>
        <div className="guided-status-grid">
          {[
            ['Government data', integrations?.government?.status, integrations?.government?.reason],
            ['SMS provider', integrations?.sms?.status, integrations?.sms?.reason],
            ['Plate OCR', integrations?.ocr?.status, integrations?.ocr?.reason],
            ['Personal data encryption', integrations?.piEncryption, 'PII_ENCRYPTION_KEY is required.'],
          ].map(([label, value, reason]) => (
            <div className="guided-status-item" key={label}>
              <span>{label}</span>
              <strong className={stateClass(value)}>{stateLabel(value)}</strong>
              {stateLabel(value) !== 'WORKING' && reason && <small>{reason}</small>}
            </div>
          ))}
        </div>
        <p className="muted-copy">
          No Aadhaar lookup, scraping, CAPTCHA bypass or government credential storage is implemented.
        </p>
      </section>

      <section className="card" aria-labelledby="owner-registration-title">
        <div className="card-header">
          <div>
            <h2 className="card-title" id="owner-registration-title">Vehicle-owner registration</h2>
            <p className="card-subtitle">
              Authorized owner-managed fallback only. This is not official government ownership verification.
            </p>
          </div>
          <span className="status-badge status-pending-review">FALLBACK</span>
        </div>

        <form className="compact-form" onSubmit={registerOwner}>
          <label className="field-label">Registration number
            <input
              className="text-input"
              value={ownerForm.registrationNumber}
              onChange={(event) => setOwnerForm({ ...ownerForm, registrationNumber: event.target.value.toUpperCase() })}
              placeholder="MH12AB1234"
              required
            />
          </label>
          <label className="field-label">Vehicle type
            <select
              className="select-input"
              value={ownerForm.vehicleType}
              onChange={(event) => setOwnerForm({ ...ownerForm, vehicleType: event.target.value })}
            >
              <option>Car</option>
              <option>Motorcycle</option>
              <option>Bus</option>
              <option>Truck</option>
              <option>Other</option>
            </select>
          </label>
          <label className="field-label">Owner name
            <input
              className="text-input"
              value={ownerForm.ownerName}
              onChange={(event) => setOwnerForm({ ...ownerForm, ownerName: event.target.value })}
              required
            />
          </label>
          <label className="field-label">Mobile number
            <input
              className="text-input"
              inputMode="numeric"
              value={ownerForm.mobileNumber}
              onChange={(event) => setOwnerForm({ ...ownerForm, mobileNumber: event.target.value.replace(/\D/g, '') })}
              placeholder="10-digit Indian mobile number"
              required
            />
          </label>
          <label className="field-label">Email (optional)
            <input
              className="text-input"
              type="email"
              value={ownerForm.emailAddress}
              onChange={(event) => setOwnerForm({ ...ownerForm, emailAddress: event.target.value })}
            />
          </label>
          <label className="stationary-check">
            <input
              type="checkbox"
              checked={ownerForm.consentConfirmed}
              onChange={(event) => setOwnerForm({ ...ownerForm, consentConfirmed: event.target.checked })}
              required
            />
            I confirm that I am authorized to register this vehicle and the mobile number belongs to me.
          </label>
          <button className="btn btn-primary" type="submit" disabled={busy}>
            <Smartphone size={16} />Register and send OTP
          </button>
        </form>

        {pendingOwner && (
          <form className="compact-form otp-form" onSubmit={confirmOtp}>
            <h3 className="card-title">Verify {pendingOwner.registrationNumber}</h3>
            <label className="field-label">Six-digit OTP
              <input
                className="text-input"
                inputMode="numeric"
                value={otp}
                onChange={(event) => setOtp(event.target.value.replace(/\D/g, ''))}
                maxLength={6}
                required
              />
            </label>
            <div className="decision-actions">
              <button className="btn btn-primary" type="submit" disabled={busy}><KeyRound size={16} />Verify OTP</button>
              <button className="btn btn-secondary" type="button" onClick={sendOtpAgain} disabled={busy}>Resend OTP</button>
            </div>
          </form>
        )}

        {owners.length > 0 && (
          <div className="table-wrapper">
            <table className="data-table">
              <thead><tr><th>Registration</th><th>Owner</th><th>Mobile</th><th>Status</th><th /></tr></thead>
              <tbody>
                {owners.map((owner) => (
                  <tr key={owner.id}>
                    <td>{owner.registrationNumber}</td>
                    <td>{owner.ownerName}</td>
                    <td>{owner.mobileMasked}</td>
                    <td><span className={`status-badge ${stateClass(owner.verificationStatus)}`}>{stateLabel(owner.verificationStatus)}</span></td>
                    <td>
                      <button className="btn btn-danger btn-small" type="button" onClick={() => removeOwner(owner.id)} disabled={busy}>
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Offence and fine rules</h2>
            <p className="card-subtitle">
              No fine is invented. Add only legally verified rules from an authorized source.
            </p>
          </div>
          <BadgeCheck size={20} />
        </div>
        <form className="compact-form" onSubmit={saveRule}>
          <label className="field-label">Rule code
            <input className="text-input" value={ruleForm.ruleCode} onChange={(event) => setRuleForm({ ...ruleForm, ruleCode: event.target.value.toUpperCase() })} required />
          </label>
          <label className="field-label">Vehicle category
            <select className="select-input" value={ruleForm.vehicleCategory} onChange={(event) => setRuleForm({ ...ruleForm, vehicleCategory: event.target.value })}>
              <option>Car</option>
              <option>Motorcycle</option>
              <option>Bus</option>
              <option>Truck</option>
              <option>ANY</option>
            </select>
          </label>
          <label className="field-label">Description
            <input className="text-input" value={ruleForm.description} onChange={(event) => setRuleForm({ ...ruleForm, description: event.target.value })} required />
          </label>
          <label className="field-label">Amount (optional when unknown)
            <input className="text-input" type="number" min="0" step="1" value={ruleForm.amount} onChange={(event) => setRuleForm({ ...ruleForm, amount: event.target.value })} />
          </label>
          <label className="field-label">Legal source
            <input className="text-input" value={ruleForm.legalSource} onChange={(event) => setRuleForm({ ...ruleForm, legalSource: event.target.value })} required />
          </label>
          <label className="field-label">Effective from
            <input className="text-input" type="date" value={ruleForm.effectiveFrom} onChange={(event) => setRuleForm({ ...ruleForm, effectiveFrom: event.target.value })} required />
          </label>
          <button className="btn btn-secondary" type="submit" disabled={busy}>
            <Building2 size={16} />Save fine rule
          </button>
        </form>
        {rules.length > 0 && (
          <div className="table-wrapper">
            <table className="data-table">
              <thead><tr><th>Rule</th><th>Category</th><th>Amount</th><th>Source</th><th>Effective</th></tr></thead>
              <tbody>
                {rules.map((rule) => (
                  <tr key={rule.id}>
                    <td>{rule.rule_code}</td>
                    <td>{rule.vehicle_category}</td>
                    <td>{rule.amount == null ? 'NOT SET' : `${rule.amount} ${rule.currency}`}</td>
                    <td>{rule.legal_source}</td>
                    <td>{rule.effective_from}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">External access boundaries</h2>
            <p className="card-subtitle">These limits are enforced in the backend, not only in the interface.</p>
          </div>
          <ShieldAlert size={20} />
        </div>
        <ul className="policy-list">
          <li>Government integration stays disabled until an authorized endpoint and credentials are configured.</li>
          <li>Notifications are sent only to verified, authorized owner contacts.</li>
          <li>Evidence is delivered through authenticated, expiring access links.</li>
          <li>Aadhaar numbers, documents, biometric data and Aadhaar-linked phone lookup are not implemented.</li>
        </ul>
      </section>
    </div>
  );
}
