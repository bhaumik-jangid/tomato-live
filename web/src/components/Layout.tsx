import type { ReactNode } from 'react';
import { Link, NavLink, useNavigate } from 'react-router';
import { roleHomePath, useAuth } from '../hooks/useAuth';

export function Layout({ children }: { children: ReactNode }) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  const handleLogout = () => {
    logout();
    void navigate('/login');
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="row" style={{ gap: '1.25rem' }}>
            <Link to={user ? roleHomePath(user.role) : '/login'} className="brand">
              <span className="brand-dot" aria-hidden="true" />
              <span>Tomato Live</span>
            </Link>
            {user?.role === 'customer' && (
              <nav className="nav-links" aria-label="Customer navigation">
                <NavLink
                  to="/customer"
                  end
                  className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}
                >
                  Restaurants &amp; Order
                </NavLink>
                <NavLink
                  to="/customer/orders"
                  className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}
                >
                  My Orders
                </NavLink>
              </nav>
            )}
          </div>
          {user && (
            <div className="topbar-right">
              <span className="muted">
                {user.name} ({user.role})
              </span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={handleLogout}>
                Sign out
              </button>
            </div>
          )}
        </div>
      </header>
      <main className="page">{children}</main>
    </div>
  );
}
