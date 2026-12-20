import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Github,
  Loader2,
  RefreshCw,
  Ticket,
  X,
} from 'lucide-react';
import { API_ROUTES } from '../../shared/api-contract';
import type { Invitation, Project, Room } from '../../shared/contracts';
import type { DirectoryInspection } from '../../shared/ipc';
import { useCrewStore } from '../lib/store';

type SetupPhaseStatus = 'idle' | 'running' | 'done' | 'error';

interface SetupProgress {
  register: SetupPhaseStatus;
  grant: SetupPhaseStatus;
  checkout: SetupPhaseStatus;
  host: SetupPhaseStatus;
}

const INITIAL_PROGRESS: SetupProgress = {
  register: 'idle',
  grant: 'idle',
  checkout: 'idle',
  host: 'idle',
};

function truncatePill(value: string, max = 16): string {
  const s = value.trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export const NewProjectModal: React.FC = () => {
  const {
    newProjectOpen,
    setNewProjectOpen,
    session,
    refreshHome,
    openProject,
    notify,
    apiFetch,
  } = useCrewStore();

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [name, setName] = useState('');
  const [folderPath, setFolderPath] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [inspection, setInspection] = useState<DirectoryInspection | null>(null);

  const [setupBusy, setSetupBusy] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [progress, setProgress] = useState<SetupProgress>(INITIAL_PROGRESS);

  // Retained across retries so Retry repairs the existing project instead of duplicating
  const [createdProject, setCreatedProject] = useState<Project | null>(null);
  const [createdMainRoom, setCreatedMainRoom] = useState<Room | null>(null);

  // Optional invite code generation
  const [inviteRole, setInviteRole] = useState<'member' | 'observer'>('member');
  const [inviteTargetHandle, setInviteTargetHandle] = useState('');
  const [generatingInvite, setGeneratingInvite] = useState(false);
  const [generatedInvite, setGeneratedInvite] = useState<Invitation | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  useEffect(() => {
    if (!newProjectOpen) {
      setStep(1);
      setName('');
      setFolderPath('');
      setInspection(null);
      setSetupBusy(false);
      setSetupError(null);
      setProgress(INITIAL_PROGRESS);
      setCreatedProject(null);
      setCreatedMainRoom(null);
      setInviteRole('member');
      setInviteTargetHandle('');
      setGeneratedInvite(null);
      setCopiedCode(false);
    }
  }, [newProjectOpen]);

  if (!newProjectOpen) return null;

  const inspectPath = async (targetPath: string) => {
    const clean = targetPath.trim();
    if (!clean || !window.crew?.inspectDirectory) return;
    setInspecting(true);
    setSetupError(null);
    try {
      const info = await window.crew.inspectDirectory(clean);
      setInspection(info);
      // Suggest a project name if user hasn't typed one
      if (!name.trim() && info.path) {
        const base = info.path.split(/[\\/]/).filter(Boolean).pop();
        if (base) setName(base.slice(0, 60));
      }
    } catch (err) {
      setInspection({
        path: clean,
        exists: false,
        isDirectory: false,
        isGitRepo: false,
        isNestedInsideRepo: false,
        gitAvailable: false,
        error: (err as Error).message,
      });
    } finally {
      setInspecting(false);
    }
  };

  const handlePickDirectory = async () => {
    if (!window.crew?.pickDirectory) return;
    const res = await window.crew.pickDirectory();
    if (!res.canceled && res.path) {
      setFolderPath(res.path);
      await inspectPath(res.path);
    }
  };

  const handleUseRepoRoot = async () => {
    if (!inspection?.gitRoot) return;
    setFolderPath(inspection.gitRoot);
    await inspectPath(inspection.gitRoot);
  };

  const runProjectSetup = async () => {
    const cleanName = name.trim();
    const cleanPath = folderPath.trim();
    if (!cleanName || !cleanPath) return;

    setStep(3);
    setSetupBusy(true);
    setSetupError(null);

    let proj = createdProject;
    let mainRoom = createdMainRoom;

    try {
      // Re-inspect if user edited path manually without clicking inspect
      let info = inspection;
      if (!info || info.path !== cleanPath) {
        info = await window.crew.inspectDirectory(cleanPath);
        setInspection(info);
      }
      if (!info.exists || !info.isDirectory) {
        throw new Error(info.error || 'Selected path does not exist or is not a folder.');
      }

      const defaultBranch = info.currentBranch || 'main';
      const gitRoot = info.isGitRepo ? info.gitRoot || info.path : undefined;

      // 1. Register or Repair existing project (no duplicate creation on retry!)
      setProgress({
        register: 'running',
        grant: 'idle',
        checkout: 'idle',
        host: 'idle',
      });

      if (!proj) {
        const createRes = await apiFetch<{ project: Project; mainRoom: Room }>(
          API_ROUTES.projects,
          {
            method: 'POST',
            body: JSON.stringify({
              name: cleanName,
              rootPath: info.path,
              gitRoot,
              defaultBranch,
              remoteOrigin: info.remoteOrigin,
              githubRepo: info.githubRepo,
              mode: 'local',
              setupState: 'registered',
            }),
          },
        );
        proj = createRes.project;
        mainRoom = createRes.mainRoom;
        setCreatedProject(proj);
        setCreatedMainRoom(mainRoom);
      } else {
        const repairRes = await apiFetch<{ project: Project }>(
          API_ROUTES.projectRepair(proj.id),
          {
            method: 'POST',
            body: JSON.stringify({
              rootPath: info.path,
              gitRoot,
              defaultBranch,
              setupState: 'registered',
            }),
          },
        );
        proj = repairRes.project;
        setCreatedProject(proj);
      }

      setProgress((p) => ({ ...p, register: 'done', grant: 'running' }));

      // 2. Grant Desktop IPC Root Access
      const grantRes = await window.crew.grantProjectRoot(proj.id, info.path);
      if (!grantRes.ok) {
        throw new Error(grantRes.error || 'Could not authorize access to local folder.');
      }

      setProgress((p) => ({ ...p, grant: 'done', checkout: 'running' }));

      // 3. Mark Checkout Ready (keep granted canonical root & host checkoutPath aligned)
      const checkoutRoot = grantRes.canonicalPath || info.path;
      const checkoutRes = await apiFetch<{ project: Project }>(
        API_ROUTES.projectRepair(proj.id),
        {
          method: 'POST',
          body: JSON.stringify({
            rootPath: checkoutRoot,
            gitRoot,
            defaultBranch,
            setupState: 'checkout_ready',
          }),
        },
      );
      proj = checkoutRes.project;
      setCreatedProject(proj);

      setProgress((p) => ({ ...p, checkout: 'done', host: 'running' }));

      // 4. Start Local Room Host (for real agent execution & lease)
      if (mainRoom && session?.token && window.crew?.hostStartForRoom) {
        const hs = await window.crew.hostStartForRoom({
          roomId: mainRoom.id,
          projectId: proj.id,
          checkoutPath: checkoutRoot,
          authToken: session.token,
        });
        if (hs.running) {
          const readyRes = await apiFetch<{ project: Project }>(
            API_ROUTES.projectRepair(proj.id),
            {
              method: 'POST',
              body: JSON.stringify({
                setupState: 'host_ready',
              }),
            },
          );
          proj = readyRes.project;
          setCreatedProject(proj);
          setProgress((p) => ({ ...p, host: 'done' }));
        } else {
          // Non-fatal: checkout is ready, user can start host later or retry
          setProgress((p) => ({ ...p, host: 'error' }));
          setSetupError(
            hs.lastError ||
              'Project created, but the local host could not start yet. You can retry or open the workspace.',
          );
        }
      } else {
        setProgress((p) => ({ ...p, host: 'done' }));
      }

      await refreshHome();
    } catch (err) {
      const msg = (err as Error).message || 'Project setup failed.';
      setSetupError(msg);
      setProgress((prev) => ({
        register: prev.register === 'running' ? 'error' : prev.register,
        grant: prev.grant === 'running' ? 'error' : prev.grant,
        checkout: prev.checkout === 'running' ? 'error' : prev.checkout,
        host: prev.host === 'running' ? 'error' : prev.host,
      }));

      // Record setup error on server if project was already registered
      if (proj) {
        await apiFetch(API_ROUTES.projectRepair(proj.id), {
          method: 'POST',
          body: JSON.stringify({
            setupState: 'error',
            setupError: msg,
          }),
        }).catch(() => null);
        await refreshHome();
      }
    } finally {
      setSetupBusy(false);
    }
  };

  const handleGenerateInvite = async () => {
    if (!createdProject) return;
    setGeneratingInvite(true);
    try {
      const res = await apiFetch<{ invitation: Invitation }>(API_ROUTES.invitations, {
        method: 'POST',
        body: JSON.stringify({
          projectId: createdProject.id,
          roomId: createdMainRoom?.id,
          offeredRole: inviteRole,
          targetHandle: inviteTargetHandle.trim().replace(/^@/, '') || undefined,
        }),
      });
      setGeneratedInvite(res.invitation);
      setCopiedCode(false);
      notify('success', 'Invitation code generated.');
    } catch (err) {
      notify('error', `Could not create invite: ${(err as Error).message}`);
    } finally {
      setGeneratingInvite(false);
    }
  };

  const handleCopyInvite = () => {
    if (!generatedInvite) return;
    void navigator.clipboard?.writeText(generatedInvite.code);
    setCopiedCode(true);
    window.setTimeout(() => setCopiedCode(false), 2000);
  };

  const handleOpenCreated = async () => {
    if (!createdProject) return;
    const id = createdProject.id;
    setNewProjectOpen(false);
    await openProject(id);
  };

  const canAdvanceStep1 = name.trim().length > 0 && name.trim().length <= 60;
  const canStartSetup = Boolean(
    canAdvanceStep1 &&
      folderPath.trim().length > 0 &&
      (!inspection || (inspection.exists && inspection.isDirectory)),
  );
  const setupCompleted = Boolean(createdProject && progress.checkout === 'done');

  const renderPhaseIcon = (status: SetupPhaseStatus) => {
    if (status === 'done') return <CheckCircle2 size={15} style={{ color: 'var(--emerald)' }} />;
    if (status === 'running') return <Loader2 size={15} className="spin" style={{ color: 'var(--accent)' }} />;
    if (status === 'error') return <AlertTriangle size={15} style={{ color: 'var(--crimson)' }} />;
    return <span className="status-dot" />;
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-project-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !setupBusy) {
          setNewProjectOpen(false);
        }
      }}
    >
      <div className="modal">
        <div className="modal-header">
          <div>
            <h2 id="new-project-title" className="modal-title">
              New Project
            </h2>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            disabled={setupBusy}
            aria-label="Close modal"
            onClick={() => setNewProjectOpen(false)}
          >
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          {/* 3-Step Breadcrumb Pills */}
          <div className="stepper">
            <button
              type="button"
              className={`step-pill ${step === 1 ? 'is-active' : step > 1 ? 'is-done' : ''}`}
              disabled={setupBusy || setupCompleted}
              onClick={() => setStep(1)}
            >
              <span>1</span>
              <span>{step > 1 && name.trim() ? truncatePill(name) : 'Name'}</span>
            </button>
            <span style={{ color: 'var(--ink-faint)' }}>→</span>
            <button
              type="button"
              className={`step-pill ${step === 2 ? 'is-active' : step > 2 ? 'is-done' : ''}`}
              disabled={setupBusy || !canAdvanceStep1 || setupCompleted}
              onClick={() => setStep(2)}
            >
              <span>2</span>
              <span>
                {step > 2 && folderPath.trim()
                  ? truncatePill(folderPath.split(/[\\/]/).filter(Boolean).pop() || folderPath)
                  : 'Local Folder'}
              </span>
            </button>
            <span style={{ color: 'var(--ink-faint)' }}>→</span>
            <span className={`step-pill ${step === 3 ? 'is-active' : ''}`}>
              <span>3</span>
              <span>Setup &amp; Invite</span>
            </span>
          </div>

          {/* Step 1: Project Name */}
          {step === 1 && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (canAdvanceStep1) setStep(2);
              }}
              style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
            >
              <div className="field">
                <label className="field-label" htmlFor="np-name">
                  <span>Project name</span>
                  <span className="field-hint">{name.trim().length}/60</span>
                </label>
                <input
                  id="np-name"
                  className="input"
                  type="text"
                  maxLength={60}
                  placeholder="e.g. api-gateway or mobile-app"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  autoFocus
                />
                <span className="field-hint">
                  Used as the workspace title and main session label.
                </span>
              </div>
            </form>
          )}

          {/* Step 2: Local Folder Picker & Inspection */}
          {step === 2 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="field">
                <label className="field-label" htmlFor="np-folder">
                  Local repository or folder
                </label>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    id="np-folder"
                    className="input mono"
                    type="text"
                    placeholder="/path/to/your/repository"
                    value={folderPath}
                    onChange={(e) => {
                      setFolderPath(e.target.value);
                      setInspection(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void inspectPath(folderPath);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void handlePickDirectory()}
                  >
                    <FolderOpen size={14} />
                    <span>Choose…</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={!folderPath.trim() || inspecting}
                    onClick={() => void inspectPath(folderPath)}
                  >
                    {inspecting ? <Loader2 size={14} className="spin" /> : 'Inspect'}
                  </button>
                </div>
              </div>

              {inspection && (
                <div className="card" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {!inspection.exists || !inspection.isDirectory ? (
                    <div className="banner banner-crimson">
                      <AlertTriangle size={15} style={{ color: 'var(--crimson)', flexShrink: 0 }} />
                      <div>
                        <div style={{ fontWeight: 600 }}>Folder unavailable</div>
                        <div style={{ fontSize: 12 }}>
                          {inspection.error || 'This path does not exist or is not a readable directory.'}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 500 }}>
                          <FolderGit2 size={14} style={{ color: 'var(--accent)' }} />
                          <span>{inspection.isGitRepo ? 'Git repository detected' : 'Local folder (not a Git repo)'}</span>
                        </span>
                        {inspection.currentBranch && (
                          <span className="badge badge-emerald mono">
                            <GitBranch size={10} />
                            {inspection.currentBranch}
                          </span>
                        )}
                      </div>

                      {inspection.remoteOrigin && (
                        <div className="dock-kv">
                          <span className="dock-kv-label">Origin</span>
                          <span className="dock-kv-val mono truncate" title={inspection.remoteOrigin}>
                            {inspection.remoteOrigin}
                          </span>
                        </div>
                      )}

                      {inspection.githubRepo && (
                        <div className="dock-kv">
                          <span className="dock-kv-label">GitHub</span>
                          <span className="badge badge-muted">
                            <Github size={10} />
                            {inspection.githubRepo}
                          </span>
                        </div>
                      )}

                      {/* Explicit Nested Subfolder Warning + Use Repository Root CTA */}
                      {inspection.isNestedInsideRepo && inspection.gitRoot && (
                        <div className="banner banner-amber" style={{ flexDirection: 'column', gap: 8 }}>
                          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                            <AlertTriangle
                              size={15}
                              style={{ color: 'var(--amber)', flexShrink: 0, marginTop: 1 }}
                            />
                            <div>
                              <div style={{ fontWeight: 600 }}>
                                This folder is nested inside a Git repository
                              </div>
                              <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginTop: 2 }}>
                                Git worktrees, diffs, and branch sessions work best from the repository root:{' '}
                                <code className="mono">{inspection.gitRoot}</code>
                              </div>
                            </div>
                          </div>
                          <div>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => void handleUseRepoRoot()}
                            >
                              Use repository root
                            </button>
                          </div>
                        </div>
                      )}

                      {!inspection.isGitRepo && (
                        <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                          Files, terminal, and agents will work immediately. Initialize Git if you want branch worktrees and diff review.
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Step 3: Setup Progress & Optional Invite Code */}
          {step === 3 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div className="progress-step-row">
                  {renderPhaseIcon(progress.register)}
                  <span>Registering project &ldquo;{name.trim()}&rdquo;</span>
                </div>
                <div className="progress-step-row">
                  {renderPhaseIcon(progress.grant)}
                  <span>Authorizing local workspace root</span>
                </div>
                <div className="progress-step-row">
                  {renderPhaseIcon(progress.checkout)}
                  <span>Verifying local checkout &amp; default branch</span>
                </div>
                <div className="progress-step-row">
                  {renderPhaseIcon(progress.host)}
                  <span>Starting local agent host for main session</span>
                </div>
              </div>

              {setupError && (
                <div className="banner banner-crimson" role="alert">
                  <AlertTriangle size={15} style={{ color: 'var(--crimson)', flexShrink: 0 }} />
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 600 }}>Setup issue</div>
                    <div style={{ fontSize: 12, marginTop: 2 }}>{setupError}</div>
                  </div>
                </div>
              )}

              {setupCompleted && (
                <div className="card" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600, fontSize: 13 }}>
                    <Ticket size={14} style={{ color: 'var(--accent)' }} />
                    <span>Optional: Invite a teammate</span>
                  </div>

                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      type="text"
                      className="input input-sm mono"
                      placeholder="Target @handle (optional)"
                      value={inviteTargetHandle}
                      onChange={(e) => setInviteTargetHandle(e.target.value)}
                    />
                    <select
                      className="select select-sm"
                      style={{ width: 118, flexShrink: 0 }}
                      value={inviteRole}
                      onChange={(e) => setInviteRole(e.target.value as 'member' | 'observer')}
                    >
                      <option value="member">Member</option>
                      <option value="observer">Observer</option>
                    </select>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={generatingInvite}
                      onClick={() => void handleGenerateInvite()}
                    >
                      {generatingInvite ? <Loader2 size={13} className="spin" /> : 'Generate'}
                    </button>
                  </div>

                  {generatedInvite && (
                    <div
                      className="banner banner-emerald"
                      style={{ alignItems: 'center', justifyContent: 'space-between' }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Invite code</div>
                        <code className="mono" style={{ fontWeight: 600, fontSize: 13 }}>
                          {generatedInvite.code}
                        </code>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        onClick={handleCopyInvite}
                      >
                        {copiedCode ? <Check size={12} /> : <Copy size={12} />}
                        <span>{copiedCode ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="modal-footer">
          <div>
            {step === 2 && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setStep(1)}
              >
                <ArrowLeft size={13} />
                Back
              </button>
            )}
            {step === 3 && !setupCompleted && !setupBusy && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setStep(2)}
              >
                <ArrowLeft size={13} />
                Change Folder
              </button>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={setupBusy}
              onClick={() => setNewProjectOpen(false)}
            >
              Cancel
            </button>

            {step === 1 && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!canAdvanceStep1}
                onClick={() => setStep(2)}
              >
                <span>Next</span>
                <ArrowRight size={13} />
              </button>
            )}

            {step === 2 && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!canStartSetup || inspecting}
                onClick={() => void runProjectSetup()}
              >
                <span>Create Project</span>
                <ArrowRight size={13} />
              </button>
            )}

            {step === 3 && setupError && !setupBusy && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void runProjectSetup()}
              >
                <RefreshCw size={13} />
                <span>Retry Setup</span>
              </button>
            )}

            {step === 3 && setupCompleted && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void handleOpenCreated()}
              >
                <span>Open Workspace</span>
                <ArrowRight size={13} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
