import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Github,
  Globe,
  LogOut,
  MessageSquare,
  Moon,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sun,
  Ticket,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { API_ROUTES } from '../../shared/api-contract';
import { isCliProvider, type Invitation, type Project } from '../../shared/contracts';
import { useCrewStore } from '../lib/store';
import { CrewLogo } from './CrewLogo';

function formatRelativeTime(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function getServerHost(serviceUrl?: string): string {
  const trimmed = serviceUrl?.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).host || trimmed;
  } catch {
    return trimmed;
  }
}

export const HomeView: React.FC = () => {
  const {
    bootstrap,
    session,
    knownAccounts,
    prefs,
    cliProbe,
    providers,
    projects,
    invitations,
    updatePrefs,
    switchAccount,
    logout,
    refreshHome,
    openProject,
    setView,
    setNewProjectOpen,
    notify,
    apiFetch,
  } = useCrewStore();

  const [query, setQuery] = useState('');
  const [joinOpen, setJoinOpen] = useState(false);
  const [joinCode, setJoinCode] = useState('');
  const [joinPreview, setJoinPreview] = useState<Invitation | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joinBusy, setJoinBusy] = useState(false);

  const [menuProjectId, setMenuProjectId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [busyInviteId, setBusyInviteId] = useState<string | null>(null);

  const menuRef = useRef<HTMLDivElement | null>(null);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);

  const isMac = useMemo(() => {
    if (bootstrap?.platform) {
      return bootstrap.platform === 'darwin';
    }
    if (typeof navigator !== 'undefined') {
      const platform = navigator.platform || '';
      const ua = navigator.userAgent || '';
      return /mac/i.test(platform) || /mac os x|macintosh/i.test(ua);
    }
    return false;
  }, [bootstrap?.platform]);

  const isRemoteMode = bootstrap?.serverMode === 'remote';

  const remoteServerHost = useMemo(
    () => (isRemoteMode ? getServerHost(bootstrap?.serviceUrl) : ''),
    [isRemoteMode, bootstrap?.serviceUrl],
  );

  const accountMenuItems = useMemo(() => {
    if (isRemoteMode) {
      return session?.account ? [session.account] : [];
    }
    return knownAccounts;
  }, [isRemoteMode, session?.account, knownAccounts]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current && !menuRef.current.contains(target)) {
        setMenuProjectId(null);
        setConfirmDeleteId(null);
      }
      if (accountMenuRef.current && !accountMenuRef.current.contains(target)) {
        setAccountMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  const pendingInvitations = useMemo(
    () => invitations.filter((inv) => inv.status === 'pending'),
    [invitations],
  );

  const filteredProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sorted = [...projects].sort((a, b) => b.updatedAt - a.updatedAt);
    if (!q) return sorted;
    return sorted.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.rootPath.toLowerCase().includes(q) ||
        (p.defaultBranch ?? '').toLowerCase().includes(q) ||
        (p.githubRepo ?? '').toLowerCase().includes(q),
    );
  }, [projects, query]);

  const configuredApiKeyCount = useMemo(
    () => providers.filter((p) => !isCliProvider(p.provider) && p.configured).length,
    [providers],
  );

  const cliState = useMemo(() => {
    if (cliProbe === null && configuredApiKeyCount === 0) {
      return {
        tone: 'neutral' as const,
        summary: 'Scanning local CLIs…',
      };
    }

    const readyClis: string[] = [];
    const loginNeededClis: string[] = [];
    const cliEntries = [
      { label: 'codex', probe: cliProbe?.codex },
      { label: 'agy', probe: cliProbe?.agy },
      { label: 'claude', probe: cliProbe?.claude },
      { label: 'opencode', probe: cliProbe?.opencode },
    ] as const;

    for (const { label, probe } of cliEntries) {
      if (!probe?.installed) continue;
      if (probe.authenticated === false) {
        loginNeededClis.push(`${label} (login)`);
      } else {
        readyClis.push(label);
      }
    }

    const bits: string[] = [];
    if (configuredApiKeyCount > 0 && readyClis.length > 0) {
      bits.push(
        `${readyClis.length} local CLI${readyClis.length === 1 ? '' : 's'} + ${configuredApiKeyCount} key${configuredApiKeyCount === 1 ? '' : 's'}`,
      );
    } else if (readyClis.length > 0) {
      bits.push(`${readyClis.length} local CLI${readyClis.length === 1 ? '' : 's'} ready`);
    } else if (configuredApiKeyCount > 0) {
      bits.push(`${configuredApiKeyCount} provider${configuredApiKeyCount === 1 ? '' : 's'}`);
    } else if (loginNeededClis.length > 0) {
      bits.push('CLI login needed');
    } else {
      bits.push('No AI providers');
    }
    if (cliProbe?.git.installed) bits.push('git');
    if (cliProbe?.gh.installed) bits.push(cliProbe.gh.authenticated ? 'gh ✓' : 'gh');
    bits.push(...readyClis, ...loginNeededClis);

    const hasReadyProvider = configuredApiKeyCount > 0 || readyClis.length > 0;
    return {
      tone: hasReadyProvider ? ('emerald' as const) : ('amber' as const),
      summary: bits.join(' · '),
    };
  }, [configuredApiKeyCount, cliProbe]);

  const handleLookupInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = joinCode.trim();
    if (!code) return;
    setJoinError(null);
    setJoinBusy(true);
    try {
      const res = await apiFetch<{ invitation: Invitation }>(API_ROUTES.invitationByCode(code));
      setJoinPreview(res.invitation);
    } catch (err) {
      setJoinPreview(null);
      setJoinError((err as Error).message || 'Invitation code not found.');
    } finally {
      setJoinBusy(false);
    }
  };

  const handleAcceptInviteCode = async (code: string, invitationId?: string) => {
    setJoinError(null);
    if (invitationId) setBusyInviteId(invitationId);
    else setJoinBusy(true);
    try {
      const res = await apiFetch<{
        invitation: Invitation;
        project: Project;
        alreadyJoined: boolean;
      }>(API_ROUTES.invitationAccept(code), { method: 'POST' });
      await refreshHome();
      setJoinOpen(false);
      setJoinCode('');
      setJoinPreview(null);
      notify(
        'success',
        res.alreadyJoined
          ? `Already a member of "${res.project.name}"`
          : `Joined "${res.project.name}"`,
      );
      if (res.project?.id) {
        await openProject(res.project.id);
      }
    } catch (err) {
      const msg = (err as Error).message || 'Could not accept invitation.';
      if (invitationId) notify('error', msg);
      else setJoinError(msg);
    } finally {
      setBusyInviteId(null);
      setJoinBusy(false);
    }
  };

  const handleDeclineInvite = async (inv: Invitation) => {
    setBusyInviteId(inv.id);
    try {
      await apiFetch(API_ROUTES.invitationRevoke(inv.id), { method: 'POST' });
      await refreshHome();
      notify('info', `Declined invitation to "${inv.projectName}".`);
    } catch (err) {
      notify('error', `Could not decline invitation: ${(err as Error).message}`);
    } finally {
      setBusyInviteId(null);
    }
  };

  const handleDeleteProject = async (project: Project) => {
    setDeletingId(project.id);
    try {
      await apiFetch(API_ROUTES.projectById(project.id), { method: 'DELETE' });
      setMenuProjectId(null);
      setConfirmDeleteId(null);
      await refreshHome();
      notify('info', `Removed "${project.name}" from Crew (local files untouched).`);
    } catch (err) {
      notify('error', `Could not remove project: ${(err as Error).message}`);
    } finally {
      setDeletingId(null);
    }
  };

  const handleRepairProject = async (project: Project) => {
    try {
      const inspected = await window.crew.inspectDirectory(project.rootPath);
      if (!inspected.exists || !inspected.isDirectory) {
        notify('error', `Directory not found at ${project.rootPath}`);
        return;
      }
      const rootToUse = inspected.path;
      const grant = await window.crew.grantProjectRoot(project.id, rootToUse);
      if (!grant.ok) {
        notify('error', grant.error || 'Could not grant folder access.');
        return;
      }
      await apiFetch(API_ROUTES.projectRepair(project.id), {
        method: 'POST',
        body: JSON.stringify({
          rootPath: rootToUse,
          gitRoot: inspected.gitRoot,
          defaultBranch: inspected.currentBranch || project.defaultBranch || 'main',
          setupState: 'checkout_ready',
        }),
      });
      await refreshHome();
      notify('success', `Repaired "${project.name}".`);
    } catch (err) {
      notify('error', `Repair failed: ${(err as Error).message}`);
    }
  };

  return (
    <div className="home-screen">
      {/* Top 38px macOS draggable titlebar */}
      <header className={`wb-header ${isMac ? 'is-mac' : ''}`}>
        <div
          className="wb-header-left"
          style={{ gap: 8, padding: 4, margin: -4 }}
        >
          <span
            style={{
              fontWeight: 600,
              fontSize: 12,
              color: 'var(--ink-secondary)',
              flexShrink: 0,
            }}
          >
            Crew Workspace
          </span>
          {isRemoteMode && (
            <button
              type="button"
              className="badge badge-sky"
              style={{
                height: 22,
                padding: '0 8px',
                gap: 5,
                cursor: 'pointer',
                minWidth: 0,
                maxWidth: 280,
                overflow: 'hidden',
                flexShrink: 1,
                background: 'var(--sky-soft)',
                borderColor: 'var(--sky-border)',
                color: 'var(--sky)',
              }}
              title={
                bootstrap?.serviceUrl
                  ? `Connected to Team Server (${bootstrap.serviceUrl}) — click to manage in Settings`
                  : 'Connected to Team Server — click to manage in Settings'
              }
              aria-label={
                remoteServerHost
                  ? `Team Server ${remoteServerHost} — manage in Settings`
                  : 'Team Server — manage in Settings'
              }
              onClick={() => setView('settings')}
            >
              <Globe size={11} style={{ flexShrink: 0 }} aria-hidden="true" />
              <span style={{ flexShrink: 0 }}>Team Server</span>
              {remoteServerHost && (
                <>
                  <span style={{ opacity: 0.55, flexShrink: 0 }} aria-hidden="true">
                    ·
                  </span>
                  <span
                    className="mono truncate"
                    style={{ fontSize: 10.5, fontWeight: 400, minWidth: 0 }}
                  >
                    {remoteServerHost}
                  </span>
                </>
              )}
            </button>
          )}
        </div>
        <div className="wb-header-right">
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            title="Refresh projects & invitations"
            aria-label="Refresh home"
            onClick={() => void refreshHome()}
          >
            <RefreshCw size={13} />
          </button>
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

      <main className="home-scroll">
        <div className="home-container">
          <section className="home-hero">
            <div className="home-hero-top">
              <CrewLogo size={38} variant="mark" title="Crew" />
              <div>
                <h1 className="home-title">
                  {session?.account ? `Welcome, ${session.account.displayName}` : 'Your Projects'}
                </h1>
                <p className="home-subtitle">
                  Open a local repository to collaborate with teammates and AI agents in isolated branches.
                </p>
              </div>
            </div>
          </section>

          {/* Toolbar: Search, Join with code, New Project */}
          <section className="home-toolbar" aria-label="Project actions">
            <div className="input-icon-wrap home-search">
              <Search size={14} className="input-icon" />
              <input
                type="search"
                className="input"
                placeholder="Search projects by name, path, or branch…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Search projects"
              />
            </div>

            <button
              type="button"
              className={`btn btn-secondary ${joinOpen ? 'is-active' : ''}`}
              onClick={() => {
                setJoinOpen((v) => !v);
                setJoinError(null);
              }}
            >
              <Ticket size={14} />
              <span>Join with code</span>
            </button>

            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setNewProjectOpen(true)}
            >
              <Plus size={15} />
              <span>New Project</span>
            </button>
          </section>

          {/* Inline Join with Code panel */}
          {joinOpen && (
            <section className="card-elevated" style={{ padding: 14 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: 10,
                }}
              >
                <span style={{ fontWeight: 600, fontSize: 13 }}>Join a project with an invite code</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon btn-xs"
                  onClick={() => {
                    setJoinOpen(false);
                    setJoinPreview(null);
                    setJoinError(null);
                  }}
                  aria-label="Close join panel"
                >
                  <X size={13} />
                </button>
              </div>

              <form onSubmit={handleLookupInvite} style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  className="input mono"
                  placeholder="Paste invite code…"
                  value={joinCode}
                  onChange={(e) => {
                    setJoinCode(e.target.value);
                    setJoinPreview(null);
                    setJoinError(null);
                  }}
                  autoFocus
                />
                <button type="submit" className="btn btn-secondary" disabled={joinBusy || !joinCode.trim()}>
                  Lookup
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={joinBusy || !joinCode.trim()}
                  onClick={() => void handleAcceptInviteCode(joinCode.trim())}
                >
                  Join
                </button>
              </form>

              {joinError && (
                <div className="field-error" style={{ marginTop: 8 }}>
                  {joinError}
                </div>
              )}

              {joinPreview && (
                <div
                  className="banner banner-emerald"
                  style={{ marginTop: 10, alignItems: 'center', justifyContent: 'space-between' }}
                >
                  <div>
                    <div style={{ fontWeight: 600 }}>{joinPreview.projectName}</div>
                    <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                      Invited by {joinPreview.invitedByName} as <strong>{joinPreview.offeredRole}</strong>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={joinBusy}
                    onClick={() => void handleAcceptInviteCode(joinPreview.code)}
                  >
                    <Check size={13} />
                    Accept &amp; Open
                  </button>
                </div>
              )}
            </section>
          )}

          {/* Real Pending Invitations */}
          {pendingInvitations.length > 0 && (
            <section className="home-section" aria-label="Pending invitations">
              <div className="home-section-head">
                <span className="section-label">Pending Invitations · {pendingInvitations.length}</span>
              </div>
              <div className="home-list">
                {pendingInvitations.map((inv) => (
                  <div
                    key={inv.id}
                    className="home-project-row"
                    style={{ cursor: 'default' }}
                  >
                    <div className="home-project-main">
                      <div className="home-project-title-row">
                        <span className="home-project-name truncate">{inv.projectName}</span>
                        <span className="badge badge-accent">{inv.offeredRole}</span>
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                        Invited by {inv.invitedByName} · expires {new Date(inv.expiresAt).toLocaleDateString()}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={busyInviteId === inv.id}
                        onClick={() => void handleDeclineInvite(inv)}
                      >
                        Decline
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busyInviteId === inv.id}
                        onClick={() => void handleAcceptInviteCode(inv.code, inv.id)}
                      >
                        <Check size={13} />
                        Accept
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Real Projects List */}
          <section className="home-section" aria-label="Projects">
            <div className="home-section-head">
              <span className="section-label">Projects · {filteredProjects.length}</span>
            </div>

            {projects.length === 0 ? (
              <div className="card">
                <div className="empty-state">
                  <div className="empty-state-icon">
                    <FolderGit2 size={20} />
                  </div>
                  <h2 className="empty-state-title">No projects yet</h2>
                  <p className="empty-state-desc">
                    Connect a local folder or Git repository to start collaborating with agents, reviewing diffs, and running terminal commands safely.
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ marginTop: 6 }}
                    onClick={() => setNewProjectOpen(true)}
                  >
                    <Plus size={15} />
                    <span>Create your first project</span>
                  </button>
                </div>
              </div>
            ) : filteredProjects.length === 0 ? (
              <div className="card">
                <div className="empty-state" style={{ padding: '28px 20px' }}>
                  <p className="empty-state-title">No matching projects</p>
                  <p className="empty-state-desc">
                    Nothing matched &ldquo;{query}&rdquo;.
                  </p>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setQuery('')}
                  >
                    Clear search
                  </button>
                </div>
              </div>
            ) : (
              <div className="home-list">
                {filteredProjects.map((project, index) => {
                  const hasError = project.setupState === 'error';
                  const menuOpen = menuProjectId === project.id;
                  const confirmingDelete = confirmDeleteId === project.id;
                  const openMenuUp = filteredProjects.length > 1 && index === filteredProjects.length - 1;

                  return (
                    <div
                      key={project.id}
                      className={`home-project-row ${menuOpen ? 'is-menu-open' : ''}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => void openProject(project.id)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          void openProject(project.id);
                        }
                      }}
                    >
                      <div className="home-project-main">
                        <div className="home-project-title-row">
                          <span className="home-project-name truncate">{project.name}</span>
                          {project.defaultBranch && (
                            <span className="badge badge-muted mono">
                              <GitBranch size={10} />
                              {project.defaultBranch}
                            </span>
                          )}
                          {project.githubRepo && (
                            <span className="badge badge-muted">
                              <Github size={10} />
                              {project.githubRepo}
                            </span>
                          )}
                          {hasError && (
                            <span className="badge badge-amber" title={project.setupError}>
                              <AlertTriangle size={10} />
                              Needs repair
                            </span>
                          )}
                        </div>
                        <div className="home-project-path truncate" title={project.rootPath}>
                          {project.rootPath}
                        </div>
                      </div>

                      <div
                        className="home-project-meta"
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === 'Escape' && menuOpen) {
                            setMenuProjectId(null);
                            setConfirmDeleteId(null);
                          }
                        }}
                      >
                        {typeof project.memberCount === 'number' && (
                          <span title="Members" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <Users size={12} />
                            {project.memberCount}
                          </span>
                        )}
                        {typeof project.sessionCount === 'number' && (
                          <span title="Sessions" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <MessageSquare size={12} />
                            {project.sessionCount}
                          </span>
                        )}
                        <span className="home-project-time">{formatRelativeTime(project.updatedAt)}</span>

                        {hasError && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            onClick={() => void handleRepairProject(project)}
                          >
                            Repair
                          </button>
                        )}

                        <div style={{ position: 'relative' }} ref={menuOpen ? menuRef : undefined}>
                          <button
                            type="button"
                            className="btn btn-ghost btn-icon btn-sm"
                            aria-label={`Actions for ${project.name}`}
                            aria-expanded={menuOpen}
                            onClick={() => {
                              setMenuProjectId(menuOpen ? null : project.id);
                              setConfirmDeleteId(null);
                            }}
                          >
                            <MoreHorizontal size={15} />
                          </button>

                          {menuOpen && (
                            <div className={`dropdown-menu align-right ${openMenuUp ? 'align-up' : ''}`}>
                              <button
                                type="button"
                                className="dropdown-item"
                                onClick={() => {
                                  setMenuProjectId(null);
                                  void openProject(project.id);
                                }}
                              >
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                                  <FolderOpen size={13} />
                                  Open Workspace
                                </span>
                              </button>
                              <button
                                type="button"
                                className="dropdown-item"
                                onClick={() => {
                                  setMenuProjectId(null);
                                  void window.crew?.revealInFinder(project.rootPath);
                                }}
                              >
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                                  <FolderGit2 size={13} />
                                  Reveal in Finder
                                </span>
                              </button>
                              <button
                                type="button"
                                className="dropdown-item"
                                onClick={() => {
                                  setMenuProjectId(null);
                                  void navigator.clipboard?.writeText(project.rootPath);
                                  notify('info', 'Copied folder path.');
                                }}
                              >
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                                  <Copy size={13} />
                                  Copy Path
                                </span>
                              </button>
                              <div className="dropdown-divider" />
                              {confirmingDelete ? (
                                <button
                                  type="button"
                                  className="dropdown-item is-danger"
                                  disabled={deletingId === project.id}
                                  onClick={() => void handleDeleteProject(project)}
                                >
                                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                                    <Trash2 size={13} />
                                    {deletingId === project.id ? 'Removing…' : 'Confirm Remove'}
                                  </span>
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="dropdown-item is-danger"
                                  onClick={() => setConfirmDeleteId(project.id)}
                                >
                                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                                    <Trash2 size={13} />
                                    Remove Project…
                                  </span>
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </main>

      {/* Footer: Account Switcher, CLI/Provider Status Pill, Settings */}
      <footer className="home-footer">
        <div
          className="home-footer-account"
          ref={accountMenuRef}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && accountMenuOpen) {
              setAccountMenuOpen(false);
            }
          }}
        >
          {session?.account && (
            <button
              type="button"
              className="btn btn-ghost btn-sm home-footer-account-btn"
              style={{ gap: 8, paddingLeft: 4 }}
              aria-expanded={accountMenuOpen}
              aria-haspopup="menu"
              onClick={() => setAccountMenuOpen((v) => !v)}
            >
              <span
                className="avatar avatar-sm"
                style={{ background: session.account.avatarColor || 'var(--accent-solid)' }}
              >
                {getInitials(session.account.displayName)}
              </span>
              <span className="truncate" style={{ fontWeight: 500, color: 'var(--ink)', minWidth: 0 }}>
                {session.account.displayName}
              </span>
              <span className="mono truncate" style={{ fontSize: 11, color: 'var(--ink-faint)', minWidth: 0 }}>
                @{session.account.handle}
              </span>
              <ChevronDown size={13} style={{ flexShrink: 0 }} />
            </button>
          )}

          {accountMenuOpen && (
            <div className="dropdown-menu align-up" role="menu">
              <div className="section-label" style={{ padding: '4px 8px 6px' }}>
                {isRemoteMode ? 'Account' : 'Switch Account'}
              </div>
              {accountMenuItems.map((acc) => {
                const isCurrent = acc.id === session?.account.id;
                return (
                  <button
                    key={acc.id}
                    type="button"
                    role="menuitem"
                    className="dropdown-item"
                    onClick={() => {
                      setAccountMenuOpen(false);
                      if (!isCurrent && !isRemoteMode) void switchAccount(acc.id);
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <span
                        className="avatar avatar-sm"
                        style={{ background: acc.avatarColor || 'var(--accent-solid)' }}
                      >
                        {getInitials(acc.displayName)}
                      </span>
                      <span className="truncate">{acc.displayName}</span>
                    </span>
                    {isCurrent && <Check size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />}
                  </button>
                );
              })}
              <div className="dropdown-divider" />
              <button
                type="button"
                role="menuitem"
                className="dropdown-item is-danger"
                onClick={() => {
                  setAccountMenuOpen(false);
                  void logout();
                }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                  <LogOut size={13} />
                  {isRemoteMode ? 'Sign out' : 'Sign out / Add account'}
                </span>
              </button>
            </div>
          )}
        </div>

        <div className="home-footer-status">
          <button
            type="button"
            className={`badge home-footer-pill ${
              cliState.tone === 'emerald'
                ? 'badge-emerald'
                : cliState.tone === 'amber'
                  ? 'badge-amber'
                  : 'badge-muted'
            }`}
            title={`${cliState.summary} — Configure AI providers and inspect CLI tools in Settings`}
            onClick={() => setView('settings')}
          >
            <span
              className={`status-dot ${
                cliState.tone === 'emerald'
                  ? 'is-emerald'
                  : cliState.tone === 'amber'
                    ? 'is-amber'
                    : 'is-pulse'
              }`}
            />
            <span className="home-footer-pill-text">{cliState.summary}</span>
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-sm home-footer-settings-btn"
            onClick={() => setView('settings')}
          >
            <Settings size={13} />
            <span>Settings</span>
            <kbd className="kbd">{isMac ? '⌘,' : 'Ctrl+,'}</kbd>
          </button>
        </div>
      </footer>
    </div>
  );
};
