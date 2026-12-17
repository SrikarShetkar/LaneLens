import { NavLink } from 'react-router-dom';

const NAV_ITEMS = [
  { to: '/', label: 'Monitor', end: true },
  { to: '/challans', label: 'Challans' },
  { to: '/settings', label: 'Settings' },
];

export default function Navbar({ pendingReviewCount = 0 }) {
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <NavLink to="/" className="wordmark" aria-label="LaneLens home">
          Lane<span>Lens</span>
        </NavLink>

        <nav className="top-tabs" aria-label="Main navigation">
          {NAV_ITEMS.map(({ to, label, end, showBadge }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) => `top-tab${isActive ? ' active' : ''}`}
            >
              <span>{label}</span>
              {showBadge && pendingReviewCount > 0 && (
                <span
                  className="tab-badge tabular-nums"
                  aria-label={`${pendingReviewCount} pending review cases`}
                >
                  {pendingReviewCount}
                </span>
              )}
            </NavLink>
          ))}
        </nav>

        <div className="topbar-right">
          <span className="sim-dot" aria-hidden="true" />
          <span>Live detection</span>
        </div>
      </div>
    </header>
  );
}
