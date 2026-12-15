/**
 * Dashboard page — the authenticated shell. Owns the active view / search /
 * logout state and delegates rendering of the active view to the role's
 * declarative config. All operational data is loaded live by the views
 * themselves (see StatsContext + LiveModule).
 */
import { useCallback, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../controllers/AuthContext';
import { StatsProvider } from '../../controllers/StatsContext';
import { NotificationsProvider, useNotifications } from '../../controllers/NotificationsContext';
import { roleConfigFor } from '../../config/roleViews';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { Modal } from '../components/Modal';

export function DashboardPage() {
  return (
    <StatsProvider>
      <NotificationsProvider>
        <DashboardShell />
      </NotificationsProvider>
    </StatsProvider>
  );
}

function DashboardShell() {
  const { user, logout } = useAuth();
  const { badges, markViewSeen } = useNotifications();
  const navigate = useNavigate();

  const config = useMemo(() => roleConfigFor(user!), [user]);
  const [activeId, setActiveId] = useState('overview');
  const [filter, setFilter] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const [confirmLogout, setConfirmLogout] = useState(false);

  const activeView = useMemo(() => config.views.find((v) => v.id === activeId), [config, activeId]);

  const selectView = (id: string) => {
    setMenuOpen(false);
    markViewSeen(id);
    setActiveId(id);
    setFilter('');
  };

  return (
    <div className="dashboard">
      <Sidebar
        open={menuOpen}
        onClose={closeMenu}
        config={config}
        activeId={activeId}
        onSelect={selectView}
        onLogout={() => { setMenuOpen(false); setConfirmLogout(true); }}
        badges={badges}
      />

      <main className="main-panel">
        <Topbar menuOpen={menuOpen} onToggleMenu={() => setMenuOpen(!menuOpen)} onLogout={() => setConfirmLogout(true)} config={config} filter={filter} onFilter={setFilter} onNavigate={selectView} />
        <section className="view-section active-view">{activeView?.render({ filter, navigate: selectView })}</section>
      </main>

      <Modal
        title="Confirm Logout"
        open={confirmLogout}
        onClose={() => setConfirmLogout(false)}
        onSubmit={() => {
          logout();
          navigate('/login');
        }}
        submitText="Log Out"
      >
        <p style={{ margin: 0, color: 'var(--muted)' }}>
          Are you sure you want to log out? You will need to sign in again to access your dashboard.
        </p>
      </Modal>
    </div>
  );
}
