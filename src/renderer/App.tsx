import React from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Info,
  Loader2,
  Moon,
  Sun,
  X,
} from 'lucide-react';
import { CrewStoreProvider, useCrewStore } from './lib/store';
import { AuthFlow } from './components/AuthFlow';
import { HomeView } from './components/HomeView';
import { NewProjectModal } from './components/NewProjectModal';
import { WorkbenchShell } from './components/WorkbenchShell';
import { SettingsView } from './features/settings/SettingsView';

const ToastStack: React.FC = () => {
  const { toasts, dismissToast } = useCrewStore();
  if (toasts.length === 0) return null;

  return (
    <div className="toast-stack" role="region" aria-label="Notifications" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast toast-${toast.kind}`}>
          <span style={{ display: 'inline-flex', marginTop: 1, flexShrink: 0 }}>
            {toast.kind === 'success' ? (
              <CheckCircle2 size={15} style={{ color: 'var(--emerald)' }} />
            ) : toast.kind === 'warning' ? (
              <AlertTriangle size={15} style={{ color: 'var(--amber)' }} />
            ) : toast.kind === 'error' ? (
              <AlertCircle size={15} style={{ color: 'var(--crimson)' }} />
            ) : (
              <Info size={15} style={{ color: 'var(--accent)' }} />
            )}
          </span>
          <span style={{ flex: 1, lineHeight: 1.4 }}>{toast.message}</span>
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-xs"
            aria-label="Dismiss notification"
            onClick={() => dismissToast(toast.id)}
          >
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  );
};

const AppShell: React.FC = () => {
  const { bootstrap, view, activeProject, prefs, setView, updatePrefs } = useCrewStore();

  if (!bootstrap) {
    return (
      <div
        className="wb-root"
        style={{ alignItems: 'center', justifyContent: 'center', gap: 10 }}
      >
        <Loader2 size={20} className="spin" style={{ color: 'var(--accent)' }} />
        <span style={{ fontSize: 13, color: 'var(--ink-muted)' }}>Starting Crew…</span>
      </div>
    );
  }

  const isMac = bootstrap.platform === 'darwin';

  return (
    <>
      {view === 'auth' && <AuthFlow />}

      {view === 'home' && (
        <>
          <HomeView />
          <NewProjectModal />
        </>
      )}

      {view === 'workbench' && <WorkbenchShell />}

      {view === 'settings' && (
        <div className="settings-shell">
          <header className={`wb-header ${isMac ? 'is-mac' : ''}`}>
            <div className="wb-header-left">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ height: 26 }}
                onClick={() => setView(activeProject ? 'workbench' : 'home')}
              >
                <ArrowLeft size={14} />
                <span>Back to {activeProject ? activeProject.name : 'Projects'}</span>
              </button>
            </div>
            <div className="wb-header-center">
              <span style={{ fontWeight: 600, fontSize: 12, color: 'var(--ink-secondary)' }}>
                Settings
              </span>
            </div>
            <div className="wb-header-right">
              <button
                type="button"
                className="btn btn-ghost btn-icon btn-sm"
                title={`Switch to ${prefs.theme === 'dark' ? 'light' : 'dark'} theme`}
                aria-label="Toggle theme"
                onClick={() => updatePrefs({ theme: prefs.theme === 'dark' ? 'light' : 'dark' })}
              >
                {prefs.theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
              </button>
            </div>
          </header>
          <div className="settings-shell-body">
            <SettingsView />
          </div>
        </div>
      )}

      <ToastStack />
    </>
  );
};

export const App: React.FC = () => {
  return (
    <CrewStoreProvider>
      <AppShell />
    </CrewStoreProvider>
  );
};

export default App;
