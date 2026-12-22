import { useState } from 'react';
import { AlertCircle, Loader2, LockKeyhole, ShieldCheck } from 'lucide-react';
import { login } from '../services/operationsService';

export default function LoginScreen({ authStatus, onAuthenticated }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const payload = await login({ username, password });
      localStorage.setItem('lanelens_token', payload.token);
      localStorage.setItem('lanelens_user', JSON.stringify(payload.user));
      onAuthenticated(payload.user);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-screen">
      <form className="login-card" onSubmit={submit}>
        <div className="login-icon"><ShieldCheck size={28} /></div>
        <span className="operations-eyebrow">Authorized access</span>
        <h1>LaneLens sign in</h1>
        <p>Reviewers and administrators must sign in before using the platform.</p>
        {authStatus && authStatus.adminConfigured === false && (
          <div className="alert alert-warning" role="alert">
            <AlertCircle size={18} />
            <span>
              No administrator is configured. Set <strong>ADMIN_USERNAME</strong> and{' '}
              <strong>ADMIN_PASSWORD</strong> in the backend <code>.env</code>, restart
              the backend, then sign in.
            </span>
          </div>
        )}
        {error && <div className="alert alert-error" role="alert">{error}</div>}
        <label className="field-label">
          Username
          <input
            className="text-input"
            autoComplete="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            required
          />
        </label>
        <label className="field-label">
          Password
          <input
            className="text-input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
        </label>
        <button className="btn btn-primary" type="submit" disabled={busy}>
          {busy ? <Loader2 size={16} className="spinner" /> : <LockKeyhole size={16} />}
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        <small className="muted-copy">
          Credentials are supplied through server environment variables. No default password is built into the app.
        </small>
      </form>
    </div>
  );
}
