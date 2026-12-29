import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AlertCircle, RefreshCw } from 'lucide-react';
import FixedCamera from './pages/FixedCamera';
import CameraSetup from './pages/CameraSetup';
import Navbar from './components/Navbar';
import LoginScreen from './components/LoginScreen';
import LiveMonitoring from './pages/LiveMonitoring';
import Violations from './pages/Violations';
import Settings from './pages/Settings';
import { fetchAuthStatus, fetchCurrentUser, logout } from './services/operationsService';
import './App.css';

const BrowserMonitoring = lazy(() => import('./pages/BrowserMonitoring.jsx'));
const FRONTEND_PREVIEW = import.meta.env.VITE_VERCEL_FRONTEND === 'true' && !import.meta.env.VITE_API_BASE;

export default function App() {
  const [user, setUser] = useState(null);
  const [authRequired, setAuthRequired] = useState(null);
  const [authStatusState, setAuthStatusState] = useState(null);
  const [bootError, setBootError] = useState(null);
  const [checking, setChecking] = useState(true);

  const initialize = useCallback(async () => {
    setChecking(true);
    setBootError(null);
    try {
      const status = await fetchAuthStatus();
      setAuthStatusState(status);
      setAuthRequired(Boolean(status.authRequired));
      if (!status.authRequired) {
        setUser({ username: 'local-development', role: 'admin' });
        return;
      }
      if (!localStorage.getItem('lanelens_token')) {
        setUser(null);
        return;
      }
      try {
        const payload = await fetchCurrentUser();
        setUser(payload.user);
      } catch {
        localStorage.removeItem('lanelens_token');
        localStorage.removeItem('lanelens_user');
        setUser(null);
      }
    } catch (error) {
      setBootError(error.message);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    if (FRONTEND_PREVIEW) return;
    initialize();
    const expire = () => setUser(null);
    window.addEventListener('lanelens:expired', expire);
    return () => window.removeEventListener('lanelens:expired', expire);
  }, [initialize]);

  function signOut() {
    logout().catch(() => {});
    localStorage.removeItem('lanelens_token');
    localStorage.removeItem('lanelens_user');
    setUser(null);
  }

  if (FRONTEND_PREVIEW) {
    return <Suspense fallback={<div className="boot-screen"><div className="boot-card">Loading LaneLens…</div></div>}><BrowserMonitoring/></Suspense>;
  }
  if (checking) {
    return (
      <div className="boot-screen">
        <div className="boot-card">
          <span className="operations-eyebrow">LaneLens</span>
          <h1>Loading workspace…</h1>
        </div>
      </div>
    );
  }

  if (bootError) {
    return (
      <div className="boot-screen">
        <div className="boot-card">
          <AlertCircle size={28} />
          <h1>Backend unavailable</h1>
          <p>{bootError}</p>
          <button className="btn btn-primary" type="button" onClick={initialize}>
            <RefreshCw size={16} />Retry
          </button>
        </div>
      </div>
    );
  }

  if (authRequired && !user) {
    return (
      <LoginScreen
        authStatus={authStatusState}
        onAuthenticated={setUser}
      />
    );
  }

  return (
    <BrowserRouter>
      <div className="app-shell">
        <Navbar user={user} onSignOut={signOut} />
        <main className="main-content">
          <Routes>
            <Route path="/" element={<LiveMonitoring user={user} />} />
            <Route path="/violations" element={<Violations user={user} />} />
            <Route path="/settings" element={<Settings user={user} />} />
            <Route path="/challans" element={<Navigate to="/violations" replace />} />
            <Route path="/video-validation" element={<Navigate to="/calibration" replace />} />
            {user.role === 'admin' && <Route path="/camera-setup" element={<CameraSetup />} />}
            {['operator','admin'].includes(user.role) && <Route path="/calibration" element={<FixedCamera />} />}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  );
}
