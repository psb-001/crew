import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckSquare,
  ChevronDown,
  FileCode2,
  FileDiff,
  FolderPlus,
  FolderTree,
  GitBranch,
  GitPullRequest,
  Hash,
  Home,
  MessageCircle,
  MessageSquare,
  Moon,
  PanelLeft,
  PanelRight,
  ScrollText,
  Search,
  Settings,
  Sun,
  Terminal as TerminalIcon,
  Users,
  X,
} from 'lucide-react';
import type { OpenTab, RailSection } from '../lib/store-types';
import { useCrewStore } from '../lib/store';
import { Sidebar } from './Sidebar';
import { CrewLogo } from './CrewLogo';
import { RightDock } from './RightDock';
import { StatusBar } from './StatusBar';
import { CommandPalette } from './CommandPalette';
import { NewProjectModal } from './NewProjectModal';

// Feature components built by Workers 6 & 7
import { RoomView } from '../features/room/RoomView';
import { ThreadDrawer } from '../features/room/ThreadDrawer';
import { CodeEditorTab } from '../features/editor/CodeEditorTab';
import { DiffViewer } from '../features/editor/DiffViewer';
import { TerminalDrawer } from '../features/terminal/TerminalDrawer';
import { GitHubPage } from '../features/github/GitHubPage';
import { TasksPage } from '../features/tasks/TasksPage';
import { DecisionsPage } from '../features/decisions/DecisionsPage';
import { TeamsPage } from '../features/teams/TeamsPage';
import { PeopleDrawer } from '../features/teams/PeopleDrawer';
import { RulesPage } from '../features/teams/RulesPage';

class PaneErrorBoundary extends React.Component<
  { resetKey: string; children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { resetKey: string; children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="empty-state" style={{ flex: 1 }}>
          <div className="empty-state-icon">
            <AlertTriangle size={20} style={{ color: 'var(--crimson)' }} />
          </div>
          <h3 className="empty-state-title">Something went wrong in this view</h3>
          <p className="empty-state-desc">{this.state.error.message}</p>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => this.setState({ error: null })}
          >
            Reload View
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function getTabIcon(tab: OpenTab): React.ReactNode {
  switch (tab.kind) {
    case 'conversation':
      return <MessageSquare size={12} />;
    case 'file':
      return <FileCode2 size={12} />;
    case 'diff':
      return <FileDiff size={12} />;
    case 'github':
      return <GitPullRequest size={12} />;
    case 'tasks':
      return <CheckSquare size={12} />;
    case 'decisions':
      return <BookOpen size={12} />;
    case 'teams':
      return <Users size={12} />;
    case 'rules':
      return <ScrollText size={12} />;
  }
}

export const WorkbenchShell: React.FC = () => {
  const {
    bootstrap,
    prefs,
    projects,
    activeProject,
    rooms,
    activeRoomId,
    roomSnapshot,
    activeCheckoutPath,
    gitStatus,
    railSection,
    sidebarOpen,
    dockOpen,
    terminalOpen,
    tabs,
    activeTabId,
    peopleDrawerOpen,
    activeThreadRequestId,
    updatePrefs,
    setView,
    setRailSection,
    setSidebarOpen,
    setDockOpen,
    setTerminalOpen,
    setCommandPaletteMode,
    setPeopleDrawerOpen,
    setActiveThreadRequestId,
    setNewProjectOpen,
    openProject,
    activateTab,
    closeTab,
  } = useCrewStore();

  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [draggingHandle, setDraggingHandle] = useState<null | 'sidebar' | 'dock' | 'terminal'>(null);

  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const isMac = bootstrap?.platform === 'darwin';

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  const activeRoom = useMemo(
    () => rooms.find((r) => r.id === activeRoomId) ?? roomSnapshot?.room ?? null,
    [rooms, activeRoomId, roomSnapshot],
  );

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null,
    [tabs, activeTabId],
  );

  const changedFileCount = gitStatus?.files.length ?? 0;
  const participantCount = roomSnapshot?.members.length ?? 0;
  const branchLabel = activeRoom?.branch || gitStatus?.branch || activeProject?.defaultBranch;

  // Pointer-driven resize handlers for Sidebar, Right Dock, and Terminal Drawer
  const startSidebarResize = (e: React.PointerEvent) => {
    e.preventDefault();
    setDraggingHandle('sidebar');
    const startX = e.clientX;
    const startWidth = prefs.sidebarWidth;
    let latest = startWidth;

    const onMove = (ev: PointerEvent) => {
      latest = Math.round(Math.max(190, Math.min(440, startWidth + (ev.clientX - startX))));
      document.documentElement.style.setProperty('--sidebar-w', `${latest}px`);
    };
    const onUp = () => {
      setDraggingHandle(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (latest !== prefs.sidebarWidth) {
        void updatePrefs({ sidebarWidth: latest });
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const startDockResize = (e: React.PointerEvent) => {
    e.preventDefault();
    setDraggingHandle('dock');
    const startX = e.clientX;
    const startWidth = prefs.dockWidth;
    let latest = startWidth;

    const onMove = (ev: PointerEvent) => {
      latest = Math.round(Math.max(320, Math.min(520, startWidth - (ev.clientX - startX))));
      document.documentElement.style.setProperty('--dock-w', `${latest}px`);
    };
    const onUp = () => {
      setDraggingHandle(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (latest !== prefs.dockWidth) {
        void updatePrefs({ dockWidth: latest });
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const startTerminalResize = (e: React.PointerEvent) => {
    e.preventDefault();
    setDraggingHandle('terminal');
    const startY = e.clientY;
    const startHeight = prefs.terminalHeight;
    let latest = startHeight;

    const onMove = (ev: PointerEvent) => {
      const maxH = Math.round(window.innerHeight * 0.65);
      latest = Math.round(Math.max(110, Math.min(maxH, startHeight - (ev.clientY - startY))));
      document.documentElement.style.setProperty('--terminal-h', `${latest}px`);
    };
    const onUp = () => {
      setDraggingHandle(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (latest !== prefs.terminalHeight) {
        void updatePrefs({ terminalHeight: latest });
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const railItems: Array<{
    id: RailSection;
    label: string;
    shortcut?: string;
    icon: React.ReactNode;
    badge?: number;
  }> = [
    { id: 'explorer', label: 'Explorer', shortcut: '⌘⇧E', icon: <FolderTree size={17} /> },
    {
      id: 'git',
      label: 'Source Control',
      shortcut: '⌘⇧G',
      icon: <GitBranch size={17} />,
      badge: changedFileCount > 0 ? changedFileCount : undefined,
    },
    { id: 'github', label: 'GitHub', shortcut: '⌘⇧H', icon: <GitPullRequest size={17} /> },
    { id: 'tasks', label: 'Tasks', shortcut: '⌘⇧T', icon: <CheckSquare size={17} /> },
    { id: 'decisions', label: 'Decisions', icon: <BookOpen size={17} /> },
    { id: 'teams', label: 'Teams & Agents', icon: <Users size={17} /> },
    { id: 'rules', label: 'Rules & Connectors', icon: <ScrollText size={17} /> },
  ];

  const handleRailClick = (id: RailSection) => {
    if ((id === 'explorer' || id === 'git') && railSection === id) {
      setSidebarOpen(!sidebarOpen);
      return;
    }
    setRailSection(id);
  };

  const focusConversationTab = () => {
    const conv = tabs.find((t) => t.kind === 'conversation');
    if (conv) activateTab(conv.id);
  };

  const renderCenterView = () => {
    if (!activeTab) {
      return (
        <div className="empty-state" style={{ flex: 1 }}>
          <div className="empty-state-icon">
            <MessageSquare size={20} />
          </div>
          <h3 className="empty-state-title">Select a session or file</h3>
          <p className="empty-state-desc">
            Choose a session from the sidebar or press <kbd className="kbd">⌘K</kbd> to jump anywhere.
          </p>
        </div>
      );
    }

    switch (activeTab.kind) {
      case 'conversation':
        return <RoomView />;
      case 'file':
        return (
          <CodeEditorTab
            relativePath={activeTab.relativePath || ''}
            checkoutPath={activeTab.checkoutPath || activeCheckoutPath || ''}
          />
        );
      case 'diff':
        return (
          <DiffViewer
            relativePath={activeTab.relativePath || ''}
            checkoutPath={activeTab.checkoutPath || activeCheckoutPath || ''}
            staged={activeTab.diffStaged}
            commit={activeTab.diffCommit}
          />
        );
      case 'github':
        return <GitHubPage />;
      case 'tasks':
        return <TasksPage />;
      case 'decisions':
        return <DecisionsPage />;
      case 'teams':
        return <TeamsPage />;
      case 'rules':
        return <RulesPage />;
    }
  };

  return (
    <div className="wb-root">
      {/* 38px macOS Draggable Top Header */}
      <header className={`wb-header ${isMac ? 'is-mac' : ''}`}>
        <div className="wb-header-left">
          <button
            type="button"
            className={`btn btn-ghost btn-icon btn-sm ${sidebarOpen ? 'is-active' : ''}`}
            title="Toggle Sidebar (⌘B)"
            aria-label="Toggle Sidebar"
            onClick={() => setSidebarOpen(!sidebarOpen)}
          >
            <PanelLeft size={15} />
          </button>

          {/* Project Switcher Chip */}
          <div style={{ position: 'relative' }} ref={projectMenuRef}>
            <button
              type="button"
              className="wb-project-chip"
              aria-expanded={projectMenuOpen}
              aria-haspopup="menu"
              onClick={() => setProjectMenuOpen((v) => !v)}
            >
              <CrewLogo size={16} variant="mark" title="" />
              <span className="truncate">{activeProject?.name ?? 'Project'}</span>
              <ChevronDown size={13} style={{ color: 'var(--ink-faint)', flexShrink: 0 }} />
            </button>

            {projectMenuOpen && (
              <div className="dropdown-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="dropdown-item"
                  onClick={() => {
                    setProjectMenuOpen(false);
                    setView('home');
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                    <Home size={13} />
                    All Projects (Home)
                  </span>
                </button>

                {projects.length > 0 && (
                  <>
                    <div className="dropdown-divider" />
                    <div className="section-label" style={{ padding: '4px 8px' }}>
                      Switch Project
                    </div>
                    {projects.map((p) => {
                      const isCurrent = p.id === activeProject?.id;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          role="menuitem"
                          className="dropdown-item"
                          onClick={() => {
                            setProjectMenuOpen(false);
                            if (!isCurrent) void openProject(p.id);
                          }}
                        >
                          <span className="truncate">{p.name}</span>
                          {isCurrent && <Check size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />}
                        </button>
                      );
                    })}
                  </>
                )}

                <div className="dropdown-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="dropdown-item"
                  onClick={() => {
                    setProjectMenuOpen(false);
                    setNewProjectOpen(true);
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                    <FolderPlus size={13} />
                    New Project…
                  </span>
                </button>
              </div>
            )}
          </div>

          {/* Active Session + Branch Pill */}
          {activeRoom && (
            <button
              type="button"
              className="wb-session-pill"
              title="Return to active room"
              onClick={focusConversationTab}
            >
              {activeRoom.kind === 'channel' ? (
                <Hash size={11} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
              ) : activeRoom.kind === 'dm' ? (
                <MessageCircle size={11} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
              ) : (
                <MessageSquare size={11} style={{ color: 'var(--accent)', flexShrink: 0 }} />
              )}
              <span className="truncate">{activeRoom.name}</span>
              {branchLabel && (
                <span className="wb-branch-pill truncate">
                  <GitBranch size={10} style={{ flexShrink: 0 }} />
                  <span className="truncate">{branchLabel}</span>
                </span>
              )}
            </button>
          )}
        </div>

        {/* Jump ⌘K Trigger */}
        <div className="wb-header-center">
          <button
            type="button"
            className="wb-jump-trigger"
            onClick={() => setCommandPaletteMode('commands')}
            aria-label="Open command palette"
          >
            <span className="wb-jump-label truncate">
              <Search size={12} style={{ flexShrink: 0 }} />
              <span className="wb-jump-text truncate">Jump to file, session, command…</span>
            </span>
            <kbd className="kbd">⌘K</kbd>
          </button>
        </div>

        {/* Right Header Controls */}
        <div className="wb-header-right">
          <button
            type="button"
            className={`btn btn-ghost btn-sm ${peopleDrawerOpen ? 'is-active' : ''}`}
            style={{ height: 26, padding: '0 8px' }}
            title="People & Invitations"
            onClick={() => setPeopleDrawerOpen(!peopleDrawerOpen)}
          >
            <Users size={13} />
            {participantCount > 0 && <span>{participantCount}</span>}
          </button>

          <button
            type="button"
            className={`btn btn-ghost btn-icon btn-sm ${terminalOpen ? 'is-active' : ''}`}
            title="Toggle Terminal (⌘J)"
            aria-label="Toggle Terminal"
            onClick={() => setTerminalOpen(!terminalOpen)}
          >
            <TerminalIcon size={14} />
          </button>

          <button
            type="button"
            className={`btn btn-ghost btn-icon btn-sm ${dockOpen ? 'is-active' : ''}`}
            title="Toggle Right Context Dock"
            aria-label="Toggle Right Dock"
            onClick={() => setDockOpen(!dockOpen)}
          >
            <PanelRight size={15} />
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            title={`Switch to ${prefs.theme === 'dark' ? 'light' : 'dark'} theme`}
            aria-label="Toggle Theme"
            onClick={() => updatePrefs({ theme: prefs.theme === 'dark' ? 'light' : 'dark' })}
          >
            {prefs.theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          </button>
        </div>
      </header>

      {/* Main Workbench Body */}
      <div className="wb-body">
        {/* 50px Left Icon Rail */}
        <nav className="wb-rail" aria-label="Workspace sections">
          <div className="wb-rail-group">
            {railItems.map((item) => {
              const isActive =
                railSection === item.id &&
                (item.id === 'explorer' || item.id === 'git' ? sidebarOpen : true);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`wb-rail-btn ${isActive ? 'is-active' : ''}`}
                  title={item.shortcut ? `${item.label} (${item.shortcut})` : item.label}
                  aria-label={item.label}
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => handleRailClick(item.id)}
                >
                  {item.icon}
                  {item.badge !== undefined && (
                    <span className="wb-rail-badge">
                      {item.badge > 99 ? '99+' : item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="wb-rail-group">
            <button
              type="button"
              className="wb-rail-btn"
              title="Settings (⌘,)"
              aria-label="Settings"
              onClick={() => setView('settings')}
            >
              <Settings size={17} />
            </button>
          </div>
        </nav>

        {/* Resizable Sidebar */}
        {sidebarOpen && (
          <aside className="wb-sidebar" aria-label="Sidebar">
            <Sidebar />
            <div
              className={`wb-resize-x is-right ${draggingHandle === 'sidebar' ? 'is-dragging' : ''}`}
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize sidebar"
              onPointerDown={startSidebarResize}
            />
          </aside>
        )}

        {/* Protected Center + Right Dock + Bottom Terminal */}
        <div className="wb-main-col">
          <div className="wb-workspace-row">
            {/* Center Pane */}
            <main className="wb-center">
              {/* 34px Tab Strip */}
              <div className="wb-tabbar" role="tablist" aria-label="Open tabs">
                {tabs.map((tab) => {
                  const isActive = tab.id === activeTab?.id;
                  const liveTitle =
                    tab.kind === 'conversation' && activeRoom
                      ? activeRoom.kind === 'channel'
                        ? `# ${activeRoom.name}`
                        : activeRoom.name
                      : tab.title;

                  return (
                    <div
                      key={tab.id}
                      role="tab"
                      aria-selected={isActive}
                      tabIndex={isActive ? 0 : -1}
                      className={`wb-tab ${isActive ? 'is-active' : ''}`}
                      title={tab.relativePath || liveTitle}
                      onClick={() => activateTab(tab.id)}
                      onMouseDown={(e) => {
                        if (e.button === 1 && tab.closable) {
                          e.preventDefault();
                          closeTab(tab.id);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          activateTab(tab.id);
                        }
                      }}
                    >
                      <span style={{ display: 'inline-flex', color: isActive ? 'var(--accent)' : 'var(--ink-faint)', flexShrink: 0 }}>
                        {getTabIcon(tab)}
                      </span>
                      <span className="wb-tab-title">{liveTitle}</span>
                      {tab.dirty && <span className="wb-tab-dirty" title="Unsaved changes" />}
                      {tab.closable && (
                        <button
                          type="button"
                          className="wb-tab-close"
                          aria-label={`Close ${liveTitle}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            closeTab(tab.id);
                          }}
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Active Center View */}
              <div className="wb-center-content">
                <PaneErrorBoundary resetKey={activeTab?.id ?? 'empty'}>
                  {renderCenterView()}
                </PaneErrorBoundary>
              </div>
            </main>

            {/* Right Dock (Overlays cleanly below 1060px) */}
            {dockOpen && (
              <>
                <div
                  className="wb-dock-backdrop"
                  onClick={() => setDockOpen(false)}
                  aria-hidden="true"
                />
                <aside className="wb-dock" aria-label="Context and Runs Dock">
                  <div
                    className={`wb-resize-x is-left ${draggingHandle === 'dock' ? 'is-dragging' : ''}`}
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Resize right dock"
                    onPointerDown={startDockResize}
                  />
                  <PaneErrorBoundary resetKey="right-dock">
                    <RightDock />
                  </PaneErrorBoundary>
                </aside>
              </>
            )}
          </div>

          {/* Resizable Bottom Terminal Drawer */}
          {terminalOpen && (
            <section className="wb-terminal" aria-label="Terminal">
              <div
                className={`wb-resize-y ${draggingHandle === 'terminal' ? 'is-dragging' : ''}`}
                role="separator"
                aria-orientation="horizontal"
                aria-label="Resize terminal drawer"
                onPointerDown={startTerminalResize}
              />
              <PaneErrorBoundary resetKey="terminal-drawer">
                <TerminalDrawer onClose={() => setTerminalOpen(false)} />
              </PaneErrorBoundary>
            </section>
          )}
        </div>
      </div>

      {/* 26px Status Bar */}
      <StatusBar />

      {/* Overlays & Drawers */}
      {peopleDrawerOpen && (
        <PaneErrorBoundary resetKey="people-drawer">
          <PeopleDrawer onClose={() => setPeopleDrawerOpen(false)} />
        </PaneErrorBoundary>
      )}

      {activeThreadRequestId && (
        <PaneErrorBoundary resetKey={`thread:${activeThreadRequestId}`}>
          <ThreadDrawer
            requestId={activeThreadRequestId}
            onClose={() => setActiveThreadRequestId(null)}
          />
        </PaneErrorBoundary>
      )}

      <CommandPalette />
      <NewProjectModal />
    </div>
  );
};
