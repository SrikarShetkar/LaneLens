import { LogOut, ShieldCheck } from 'lucide-react';
import { NavLink } from 'react-router-dom';

const NAV_ITEMS = [
  { to: '/', label: 'MONITOR', end: true },
  { to: '/violations', label: 'VIOLATIONS' },
  { to: '/settings', label: 'SETTINGS' },
];

export default function Navbar({ user, onSignOut }) {
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <NavLink to="/" className="wordmark" aria-label="LaneLens home">
          Lane<span>Lens</span>
        </NavLink>

        <nav className="top-tabs" aria-label="Main navigation">
          {NAV_ITEMS.map(({ to, label, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) => `top-tab${isActive ? ' active' : ''}`}
            >
              {label}
            </NavLink>
          ))}
        </nav>

        <div className="topbar-right">
          {user && (
            <>
              <span className="role-chip" title={`Signed in as ${user.username}`}>
                <ShieldCheck size={14} />
                {user.role}
              </span>
              <button className="icon-button" type="button" onClick={onSignOut} aria-label="Sign out">
                <LogOut size={16} />
              </button>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
