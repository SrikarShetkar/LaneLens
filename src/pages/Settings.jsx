import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Database,
  Gauge,
  HardDrive,
  MessageSquare,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import {
  fetchBackendHealth,
  fetchIntegrations,
  fetchProcessingHealth,
  fetchSettings,
  fetchStorageHealth,
  updateSettings,
} from '../services/operationsService';
import { Link } from 'react-router-dom';
import OwnerOtpPanel from '../components/OwnerOtpPanel';
import FineRulesPanel from '../components/FineRulesPanel';
import { statusBadgeClass } from '../utils/format';

function ServiceCard({ icon, title, statusText, ok, detail }) {
  return (
    <div className="service-card-item">
      <div className="service-card-top">
        <span className="service-card-icon">{icon}</span>
        <strong>{title}</strong>
        <span className={`status-badge ${ok === true ? 'status-normal' : ok === false ? 'status-rejected' : 'status-pending-review'}`}>
          {statusText}
        </span>
      </div>
      {detail && <p className="service-card-detail">{detail}</p>}
    </div>
  );
}

export default function Settings({ user }) {
  const [settings, setSettings] = useState(null);
  const [limitInput, setLimitInput] = useState('60');
  const [fineInput, setFineInput] = useState('500');
  const [limitFeedback, setLimitFeedback] = useState(null);
  const [fineFeedback, setFineFeedback] = useState(null);
  const [limitBusy, setLimitBusy] = useState(false);
  const [fineBusy, setFineBusy] = useState(false);

  const [integrations, setIntegrations] = useState(null);
  const [backend, setBackend] = useState(null);
  const [cv, setCv] = useState(null);
  const [storage, setStorage] = useState(null);
  const [serviceLoading, setServiceLoading] = useState(false);
  const [serviceError, setServiceError] = useState(null);

  useEffect(() => {
    fetchSettings()
      .then((data) => setSettings(data.settings))
      .catch((err) => setLimitFeedback({ type: 'error', text: err.message }));
  }, []);

  useEffect(() => {
    if (settings?.defaultSpeedLimitKmh != null) {
      setLimitInput(String(settings.defaultSpeedLimitKmh));
    }
  }, [settings?.defaultSpeedLimitKmh]);

  useEffect(() => {
    if (settings?.defaultFineAmount != null) {
      setFineInput(String(settings.defaultFineAmount));
    }
  }, [settings?.defaultFineAmount]);

  const loadServices = useCallback(async () => {
    setServiceLoading(true);
    const [intResult, backendResult, cvResult, storageResult] = await Promise.allSettled([
      fetchIntegrations(),
      fetchBackendHealth(),
      fetchProcessingHealth(),
      fetchStorageHealth(),
    ]);
    setIntegrations(intResult.status === 'fulfilled' ? intResult.value : { error: intResult.reason?.message });
    setBackend(backendResult.status === 'fulfilled' ? { ok: true, data: backendResult.value } : { ok: false, error: backendResult.reason?.message });
    setCv(cvResult.status === 'fulfilled' ? { ok: true, data: cvResult.value } : { ok: false, error: cvResult.reason?.message });
    setStorage(storageResult.status === 'fulfilled' ? { ok: true, data: storageResult.value } : { ok: false, error: storageResult.reason?.message });
    setServiceError(null);
    setServiceLoading(false);
  }, []);

  useEffect(() => {
    loadServices();
  }, [loadServices]);

  async function handleSaveLimit(event) {
    event.preventDefault();
    setLimitFeedback(null);
    const value = Number(limitInput);
    if (!Number.isFinite(value) || value <= 0) {
      setLimitFeedback({ type: 'error', text: 'Default speed limit must be a positive number (km/h).' });
      return;
    }
    setLimitBusy(true);
    try {
      const data = await updateSettings({ defaultSpeedLimitKmh: value });
      setSettings(data.settings);
      setLimitFeedback({ type: 'success', text: `Default speed limit updated to ${data.settings.defaultSpeedLimitKmh} km/h.` });
    } catch (err) {
      setLimitFeedback({
        type: 'error',
        text: `${err.status ? `HTTP ${err.status} — ` : ''}${err.payload?.error || err.message}`,
      });
    } finally {
      setLimitBusy(false);
    }
  }

  async function handleSaveFine(event) {
    event.preventDefault();
    setFineFeedback(null);
    const value = Number(fineInput);
    if (fineInput === '' || !Number.isFinite(value) || value < 0) {
      setFineFeedback({ type: 'error', text: 'Default fine amount must be zero or a positive number.' });
      return;
    }
    setFineBusy(true);
    try {
      const data = await updateSettings({ defaultFineAmount: value });
      setSettings(data.settings);
      setFineFeedback({ type: 'success', text: `Default fine updated to INR ${data.settings.defaultFineAmount}.` });
    } catch (err) {
      setFineFeedback({
        type: 'error',
        text: `${err.status ? `HTTP ${err.status} — ` : ''}${err.payload?.error || err.message}`,
      });
    } finally {
      setFineBusy(false);
    }
  }

  const sms = integrations?.sms;
  const smsConfigured = Boolean(sms && sms.enabled === true);
  const ocr = cv?.data?.ocr;
  const cvReady = Boolean(cv?.ok && cv.data?.modelLoaded !== false && cv.data?.status !== 'unavailable');
  const ocrReady = Boolean(ocr && !['NOT CONFIGURED', 'UNAVAILABLE', 'BLOCKED', 'NOT VERIFIED'].includes(String(ocr.status || '').toUpperCase()));
  const storageOk = Boolean(storage?.ok && storage.data?.evidenceStorageAvailable !== false);
  const piEncryptionOk = integrations?.piEncryption === 'CONFIGURED';

  return (
    <div className="operations-page settings-page stack-lg">
      <div className="page-header">
        <div className="page-header-main">
          <span className="operations-eyebrow">LaneLens</span>
          <h1 className="page-title">SETTINGS</h1>
          <p className="card-subtitle">
            Default speed limit, internal fine policy, service health, verified owner contacts and SMS status. No camera calibration forms or technical IDs required.
          </p>
        </div>
        <span className="role-chip"><ShieldCheck size={14} />{user?.role || 'user'}</span>
      </div>

       {user?.role === 'admin' && <div className="header-actions">
        <Link className="btn btn-secondary" to="/camera-setup">Cameras and road limits</Link>
        <Link className="btn btn-secondary" to="/calibration">Fixed camera calibration</Link>
      </div>}
      <div className="settings-top-grid">
        <section className="card" aria-labelledby="default-limit-heading">
          <div className="card-header">
            <div>
              <h2 className="card-title" id="default-limit-heading">Default speed limit</h2>
              <p className="card-subtitle">Applied when no road-specific limit is configured. Defaults to 60 km/h.</p>
            </div>
            <Gauge size={20} />
          </div>
          <div className="big-setting-value" data-testid="current-speed-limit">
            {settings ? `${settings.defaultSpeedLimitKmh} km/h` : '…'}
          </div>
          <form className="inline-setting-form" onSubmit={handleSaveLimit}>
            <label className="field-label">
              Speed limit (km/h)
              <input
                className="text-input"
                type="number"
                min="1"
                max="300"
                step="any"
                disabled={user?.role !== 'admin'} value={limitInput}
                onChange={(event) => setLimitInput(event.target.value)}
                aria-label="Default speed limit in km/h"
                required
              />
            </label>
            <button type="submit" className="btn btn-primary" disabled={user?.role !== 'admin' || limitBusy}>
              {limitBusy ? 'Saving…' : 'Save speed limit'}
            </button>
          </form>
          {limitFeedback && (
            <div className={`alert ${limitFeedback.type === 'success' ? 'alert-success' : 'alert-error'}`} role={limitFeedback.type === 'error' ? 'alert' : 'status'}>
              {limitFeedback.type === 'success' ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
              <span>{limitFeedback.text}</span>
            </div>
          )}
          <p className="muted-copy">
            Source: {settings?.defaultLimitSource || 'Configured speed limit'} · No source citation or effective date is required to update this default.
          </p>
        </section>

        <section className="card" aria-labelledby="default-fine-heading">
          <div className="card-header">
            <div>
              <h2 className="card-title" id="default-fine-heading">Default internal fine</h2>
              <p className="card-subtitle">Fallback amount (INR) used for internal records when no fine rule matches.</p>
            </div>
            <Database size={20} />
          </div>
          <div className="big-setting-value">
            {settings ? `INR ${settings.defaultFineAmount}` : '…'}
          </div>
          <form className="inline-setting-form" onSubmit={handleSaveFine}>
            <label className="field-label">
              Default fine amount (INR)
              <input
                className="text-input"
                type="number"
                min="0"
                step="1"
                disabled={user?.role !== 'admin'} value={fineInput}
                onChange={(event) => setFineInput(event.target.value)}
                aria-label="Default fine amount in INR"
                required
              />
            </label>
            <button type="submit" className="btn btn-primary" disabled={user?.role !== 'admin' || fineBusy}>
              {fineBusy ? 'Saving…' : 'Save default fine'}
            </button>
          </form>
          {fineFeedback && (
            <div className={`alert ${fineFeedback.type === 'success' ? 'alert-success' : 'alert-error'}`} role={fineFeedback.type === 'error' ? 'alert' : 'status'}>
              {fineFeedback.type === 'success' ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
              <span>{fineFeedback.text}</span>
            </div>
          )}
          <p className="muted-copy">
            Matching fine rules (Fine rules below) take precedence over this default. Internal records are not official government fines.
          </p>
        </section>
      </div>

      <section className="card service-status-panel" aria-labelledby="service-status-heading">
        <div className="card-header">
          <div>
            <h2 className="card-title" id="service-status-heading">Service & integration status</h2>
            <p className="card-subtitle">Live health checks against backend, computer vision, OCR, persistent storage and SMS.</p>
          </div>
          <button type="button" className="btn btn-secondary btn-small" onClick={loadServices} disabled={serviceLoading}>
            <RefreshCw size={14} />{serviceLoading ? 'Checking…' : 'Refresh status'}
          </button>
        </div>
        {serviceError && <div className="alert alert-error"><AlertCircle size={16} />{serviceError}</div>}
        <div className="service-cards-grid">
          <ServiceCard
            icon={<Database size={18} />}
            title="Backend API"
            statusText={backend?.ok ? 'ONLINE' : 'OFFLINE'}
            ok={backend ? backend.ok : null}
            detail={backend?.ok ? `Mode: ${backend.data?.mode || 'Internal violation record workflow'}` : (backend?.error || 'Checking…')}
          />
          <ServiceCard
            icon={<Gauge size={18} />}
            title="Computer vision (YOLO)"
            statusText={cvReady ? 'READY' : 'NOT READY'}
            ok={cv ? cvReady : null}
            detail={cv?.ok ? `Model loaded: ${cv.data?.modelLoaded ? 'yes' : 'no'}${cv.data?.model ? ` · ${cv.data.model}` : ''}` : (cv?.error || 'CV service unreachable')}
          />
          <ServiceCard
            icon={<Gauge size={18} />}
            title="Number plate OCR"
            statusText={ocrReady ? String(ocr?.status || 'READY') : 'NOT READY'}
            ok={cv ? ocrReady : null}
            detail={ocr ? `${ocr.engine ? `Engine: ${ocr.engine}. ` : ''}${ocr.reason || ocr.detail || (ocrReady ? 'Plate OCR engine available.' : '')}` : 'OCR status unavailable.'}
          />
          <ServiceCard
            icon={<HardDrive size={18} />}
            title="Evidence storage"
            statusText={storageOk ? 'AVAILABLE' : 'UNAVAILABLE'}
            ok={storage ? storageOk : null}
            detail={storage?.ok ? `Evidence directory writable. Persistent disk configured: ${storage.data?.persistentStorageConfigured ? 'yes' : 'not explicitly set (ephemeral default)'}` : (storage?.error || 'Checking…')}
          />
          <ServiceCard
            icon={<MessageSquare size={18} />}
            title="SMS delivery"
            statusText={smsConfigured ? 'CONFIGURED' : String(sms?.status || 'BLOCKED')}
            ok={sms ? smsConfigured : null}
            detail={`Provider: ${sms?.provider || 'unknown'}. ${sms?.reason || (smsConfigured ? 'Real SMS provider configured.' : 'Configure SMS_PROVIDER=webhook or twilio with credentials for real SMS delivery.')}`}
          />
          <ServiceCard
            icon={<ShieldCheck size={18} />}
            title="Personal data encryption"
            statusText={piEncryptionOk ? 'CONFIGURED' : String(integrations?.piEncryption || 'BLOCKED')}
            ok={integrations ? piEncryptionOk : null}
            detail={piEncryptionOk ? 'Owner mobile and email fields are encrypted at rest (AES-256-GCM). Only masked numbers are displayed.' : 'PII_ENCRYPTION_KEY is missing or invalid.'}
          />
        </div>

        <div className="integration-policy-summary">
          <p>
            <strong>Government / RTO data lookup:</strong>{' '}
            <span className="status-badge status-rejected">{integrations?.government?.status || 'NOT CONFIGURED'}</span>{' '}
            {integrations?.government?.reason || 'Government integration is explicitly not configured. No Aadhaar lookup, scraping or RTO credential storage exists.'}
          </p>
          <p>
            <strong>Record label enforced by backend:</strong> {integrations?.notificationPolicy?.internalRecordLabel || 'INTERNAL VIOLATION RECORD — NOT AN OFFICIAL GOVERNMENT CHALLAN'}
          </p>
        </div>
      </section>

      <OwnerOtpPanel />
      <FineRulesPanel user={user} />
    </div>
  );
}
