import React, { useMemo } from 'react';
import {
  Activity,
  Cpu,
  GitBranch,
  Globe,
  Terminal as TerminalIcon,
} from 'lucide-react';
import { useCrewStore } from '../lib/store';

export const StatusBar: React.FC = () => {
  const {
    bootstrap,
    connectionState,
    gitStatus,
    roomSnapshot,
    activeProject,
    hostStatus,
    terminals,
    terminalOpen,
    setTerminalOpen,
    setRailSection,
    setDockOpen,
    setDockTab,
    startHostForActiveRoom,
    setView,
  } = useCrewStore();

  const connBadge = useMemo(() => {
    switch (connectionState) {
      case 'admitted':
        return { dot: 'is-emerald', label: 'Connected' };
      case 'joining':
        return { dot: 'is-amber is-pulse', label: 'Joining…' };
      case 'replaying':
        return { dot: 'is-amber is-pulse', label: 'Syncing…' };
      case 'reconnecting':
        return { dot: 'is-amber is-pulse', label: 'Reconnecting…' };
      default:
        return { dot: 'is-crimson', label: 'Offline' };
    }
  }, [connectionState]);

  const branchName =
    gitStatus?.branch || roomSnapshot?.room.branch || activeProject?.defaultBranch || '';
  const changedCount = gitStatus?.files.length ?? 0;

  const lease = roomSnapshot?.hostLease;
  const leaseActive = Boolean(lease?.status === 'active' || hostStatus?.running);
  const leaseGen = lease?.generation ?? hostStatus?.generation;

  const activeRuns = useMemo(
    () =>
      (roomSnapshot?.assignments ?? []).filter(
        (a) => a.status === 'running' || a.status === 'queued' || a.status === 'waiting',
      ).length,
    [roomSnapshot?.assignments],
  );

  const aliveTerminals = useMemo(
    () => terminals.filter((t) => t.alive).length,
    [terminals],
  );

  return (
    <footer className="wb-statusbar" role="status" aria-label="Workspace status">
      <div className="wb-status-group">
        <span className="wb-status-item" title={`Realtime connection: ${connectionState}`}>
          <span className={`status-dot ${connBadge.dot}`} />
          <span>{connBadge.label}</span>
        </span>

        {bootstrap?.serverMode === 'remote' && (
          <button
            type="button"
            className="wb-status-item"
            title={`Connected to remote Team Server (${bootstrap.serviceUrl}) — click to configure`}
            onClick={() => setView('settings')}
            style={{ color: 'var(--sky)' }}
          >
            <Globe size={11} />
            <span>Team Server</span>
          </button>
        )}

        {branchName && (
          <button
            type="button"
            className="wb-status-item mono"
            title="Open Source Control"
            onClick={() => setRailSection('git')}
          >
            <GitBranch size={11} />
            <span className="truncate" style={{ maxWidth: 160 }}>
              {branchName}
            </span>
            {gitStatus && (gitStatus.ahead > 0 || gitStatus.behind > 0) && (
              <span style={{ color: 'var(--ink-faint)' }}>
                {gitStatus.ahead > 0 ? `↑${gitStatus.ahead}` : ''}
                {gitStatus.behind > 0 ? `↓${gitStatus.behind}` : ''}
              </span>
            )}
          </button>
        )}

        {gitStatus && (
          <button
            type="button"
            className="wb-status-item"
            title="View changed files in Source Control"
            onClick={() => setRailSection('git')}
          >
            <span
              style={{
                color: changedCount > 0 ? 'var(--amber)' : 'var(--ink-faint)',
                fontWeight: changedCount > 0 ? 600 : 400,
              }}
            >
              {changedCount === 0
                ? 'Clean'
                : `${changedCount} change${changedCount === 1 ? '' : 's'}`}
            </span>
          </button>
        )}
      </div>

      <div className="wb-status-group">
        <button
          type="button"
          className="wb-status-item"
          title={leaseActive ? 'Room host lease active (click to reconnect)' : 'Start room host'}
          onClick={() => void startHostForActiveRoom()}
        >
          <Cpu size={11} style={{ color: leaseActive ? 'var(--emerald)' : 'var(--amber)' }} />
          <span>{leaseActive ? `Host Gen #${leaseGen ?? 1}` : 'Host offline'}</span>
        </button>

        <button
          type="button"
          className="wb-status-item"
          title="View agent runs in right dock"
          onClick={() => {
            setDockTab('runs');
            setDockOpen(true);
          }}
        >
          <Activity
            size={11}
            style={{ color: activeRuns > 0 ? 'var(--accent)' : 'var(--ink-faint)' }}
          />
          <span style={{ color: activeRuns > 0 ? 'var(--ink)' : undefined }}>
            {activeRuns} {activeRuns === 1 ? 'run' : 'runs'}
          </span>
        </button>

        <button
          type="button"
          className={`wb-status-item ${terminalOpen ? 'is-active' : ''}`}
          title="Toggle terminal drawer (⌘J / Ctrl+`)"
          onClick={() => setTerminalOpen(!terminalOpen)}
        >
          <TerminalIcon size={11} />
          <span>Terminal</span>
          {aliveTerminals > 0 && (
            <span style={{ color: 'var(--ink-faint)' }}>({aliveTerminals})</span>
          )}
        </button>
      </div>
    </footer>
  );
};
