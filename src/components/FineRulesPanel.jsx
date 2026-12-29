import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, BadgeCheck, CheckCircle2, Sparkles } from 'lucide-react';
import { createFineRule, fetchFineRules } from '../services/operationsService';
import { formatDateTime } from '../utils/format';

const PRESET_SOURCE = 'Internal policy preset (not a statutory notification)';

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

export default function FineRulesPanel({ user }) {
  const [rules, setRules] = useState([]);
  const [form, setForm] = useState({
    ruleCode: '',
    vehicleCategory: 'Car',
    description: '',
    amount: '',
    legalSource: '',
    effectiveFrom: todayIso(),
  });
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);

  const load = useCallback(async () => {
    try {
      const data = await fetchFineRules();
      setRules(data.rules || []);
    } catch (err) {
      setFeedback({ type: 'error', text: `Could not load fine rules: ${err.message}` });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  function fillPreset() {
    setForm({
      ruleCode: 'INT-OVERSPEED-CAR',
      vehicleCategory: 'Car',
      description: 'Internal policy preset for car overspeed (illustrative amount only)',
      amount: '1000',
      legalSource: PRESET_SOURCE,
      effectiveFrom: todayIso(),
    });
    setFeedback({
      type: 'warning',
      text: 'Filled an internal policy preset. Its source is explicitly labelled as an internal policy preset — it is NOT a verified statutory notification.',
    });
  }

  async function handleCreate(event) {
    event.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      await createFineRule({
        ruleCode: form.ruleCode.trim(),
        vehicleCategory: form.vehicleCategory,
        description: form.description.trim(),
        amount: form.amount === '' ? null : Number(form.amount),
        legalSource: form.legalSource.trim(),
        effectiveFrom: form.effectiveFrom,
      });
      setForm({ ruleCode: '', vehicleCategory: form.vehicleCategory, description: '', amount: '', legalSource: '', effectiveFrom: todayIso() });
      setFeedback({ type: 'success', text: 'Fine rule saved. Active rules matching vehicle category and capture date are applied on approval.' });
      await load();
    } catch (err) {
      const detail = err.payload?.details ? ` (${err.payload.details})` : '';
      setFeedback({ type: 'error', text: `${err.payload?.error || err.message}${detail}` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card fine-rules-panel" aria-labelledby="fine-rules-heading">
      <div className="card-header">
        <div>
          <h2 className="card-title" id="fine-rules-heading">Fine rules</h2>
          <p className="card-subtitle">
            LaneLens never invents statutory fines. Record verified legal rules with an authorized source, or use an explicitly labelled internal policy preset for internal review workflows.
          </p>
        </div>
        <BadgeCheck size={20} />
      </div>

      {feedback && (
        <div className={`alert ${feedback.type === 'success' ? 'alert-success' : feedback.type === 'warning' ? 'alert-warning' : 'alert-error'}`} role={feedback.type === 'error' ? 'alert' : 'status'}>
          {feedback.type === 'success' ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
          <span>{feedback.text}</span>
        </div>
      )}

      <form className="fine-rule-form" onSubmit={handleCreate}>
        <label className="field-label">
          Rule code
          <input className="text-input" value={form.ruleCode} onChange={(event) => setForm({ ...form, ruleCode: event.target.value.toUpperCase() })} required />
        </label>
        <label className="field-label">
          Vehicle category
          <select className="select-input" value={form.vehicleCategory} onChange={(event) => setForm({ ...form, vehicleCategory: event.target.value })}>
            <option>Car</option>
            <option>Motorcycle</option>
            <option>Bus</option>
            <option>Truck</option>
            <option value="ANY">ANY (all categories)</option>
          </select>
        </label>
        <label className="field-label fine-desc-field">
          Description
          <input className="text-input" value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} required />
        </label>
        <label className="field-label">
          Amount (INR, optional)
          <input className="text-input" type="number" min="0" step="1" value={form.amount} onChange={(event) => setForm({ ...form, amount: event.target.value })} />
        </label>
        <label className="field-label fine-source-field">
          Legal source / authority reference
          <input
            className="text-input"
            value={form.legalSource}
            onChange={(event) => setForm({ ...form, legalSource: event.target.value })}
            placeholder="e.g. Section 183 MV Act notification, or Internal policy preset"
            required
          />
        </label>
        <label className="field-label">
          Effective from
          <input className="text-input" type="date" value={form.effectiveFrom} onChange={(event) => setForm({ ...form, effectiveFrom: event.target.value })} required />
        </label>
        <div className="decision-actions fine-form-actions">
          <button type="submit" className="btn btn-primary" disabled={busy || user?.role !== 'admin'}>
            {busy ? 'Saving…' : 'Save fine rule'}
          </button>
          <button type="button" className="btn btn-secondary" onClick={fillPreset} disabled={busy}>
            <Sparkles size={15} />Fill internal policy preset
          </button>
        </div>
      </form>
      {user?.role !== 'admin' && (
        <p className="muted-copy">Only administrators can save fine rules.</p>
      )}

      <div className="table-wrapper">
        <table className="data-table">
          <thead>
            <tr>
              <th>Rule code</th>
              <th>Category</th>
              <th>Amount</th>
              <th>Source</th>
              <th>Effective from</th>
            </tr>
          </thead>
          <tbody>
            {rules.length === 0 ? (
              <tr><td colSpan={5} className="cell-empty">No fine rules configured. The default fine amount in Settings is used when no rule applies.</td></tr>
            ) : rules.map((rule) => (
              <tr key={rule.id}>
                <td>
                  <div className="cell-strong">{rule.rule_code}</div>
                  <small className="cell-sub">{rule.description}</small>
                </td>
                <td>{rule.vehicle_category}</td>
                <td>{rule.amount == null ? 'NOT SET' : `${rule.currency || 'INR'} ${rule.amount}`}</td>
                <td>
                  <small>{rule.legal_source}</small>
                  {String(rule.legal_source || '').includes('not a statutory notification') && (
                    <small className="cell-sub">Internal policy preset — not statutory</small>
                  )}
                </td>
                <td>{rule.effective_from || formatDateTime(rule.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
