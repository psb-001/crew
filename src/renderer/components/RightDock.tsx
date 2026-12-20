import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BookOpen,
  Bot,
  Cpu,
  FileCode2,
  FolderOpen,
  GitBranch,
  HelpCircle,
  Info,
  Play,
  RefreshCw,
  Search,
  Users,
  X,
} from 'lucide-react';
import { API_ROUTES } from '../../shared/api-contract';
import type { ApprovalPolicy, Room } from '../../shared/contracts';
import { AgentRunPanel } from '../features/room/AgentRunPanel';
import { useCrewStore } from '../lib/store';

export const RightDock: React.FC = () => {
  const {
    dockTab,
    setDockTab,
    setDockOpen,
    roomSnapshot,
    activeProject,
    activeCheckoutPath,
    hostStatus,
    decisions,
    startHostForActiveRoom,
    openFileTab,
    openSpecialTab,
    setPeopleDrawerOpen,
    setActiveThreadRequestId,
    refreshProjectData,
    notify,
    apiFetch,
  } = useCrewStore();

  const [startingHost, setStartingHost] = useState(false);
  const [updatingPolicy, setUpdatingPolicy] = useState(false);

  // Quick Files tab state (flat full file list via IPC)
  const [allFiles, setAllFiles] = useState<string[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [fileQuery, setFileQuery] = useState('');

  const loadAllFiles = async () => {
    if (!activeCheckoutPath || !window.crew?.listFiles) {
      setAllFiles([]);
      return;
    }
    setFilesLoading(true);
    try {
      const files = await window.crew.listFiles(activeCheckoutPath);
      setAllFiles(files);
    } catch {
      setAllFiles([]);
    } finally {
      setFilesLoading(false);
    }
  };

  useEffect(() => {
    if (dockTab === 'files') {
      void loadAllFiles();
    }
  }, [dockTab, activeCheckoutPath]);

  const activeRunsCount = useMemo(
    () =>
      (roomSnapshot?.assignments ?? []).filter(
        (a) => a.status === 'running' || a.status === 'queued' || a.status === 'waiting',
      ).length,
    [roomSnapshot?.assignments],
  );

  const openQuestions = useMemo(
    () => (roomSnapshot?.openRequests ?? []).filter((r) => r.state === 'open'),
    [roomSnapshot?.openRequests],
  );

  const linkedDecisions = useMemo(() => {
    const snapDecisions = roomSnapshot?.decisions ?? [];
    if (snapDecisions.length > 0) return snapDecisions.filter((d) => !d.deleted);
    return decisions.filter((d) => !d.deleted);
  }, [roomSnapshot?.decisions, decisions]);

  const presenceMap = useMemo(() => {
    const map = new Map<string, 'online' | 'away'>();
    for (const p of roomSnapshot?.presence ?? []) {
      map.set(p.accountId, p.status);
    }
    return map;
  }, [roomSnapshot?.presence]);

  const filteredFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    const list = q ? allFiles.filter((f) => f.toLowerCase().includes(q)) : allFiles;
    return list.slice(0, 200);
  }, [allFiles, fileQuery]);

  const handleStartHost = async () => {
    setStartingHost(true);
    try {
      await startHostForActiveRoom();
    } finally {
      setStartingHost(false);
    }
  };

  const handlePolicyChange = async (nextPolicy: ApprovalPolicy) => {
    const room = roomSnapshot?.room;
    if (!room) return;
    setUpdatingPolicy(true);
    try {
      await apiFetch<{ room: Room }>(API_ROUTES.roomById(room.id), {
        method: 'PATCH',
        body: JSON.stringify({ approvalPolicy: nextPolicy }),
      });
      await refreshProjectData();
      notify('success', `Approval policy updated to "${nextPolicy}".`);
    } catch (err) {
      notify('error', `Could not update policy: ${(err as Error).message}`);
    } finally {
      setUpdatingPolicy(false);
    }
  };

  const room = roomSnapshot?.room;
  const lease = roomSnapshot?.hostLease;
  const leaseActive = Boolean(lease?.status === 'active' || hostStatus?.running);
  const leaseGen = lease?.generation ?? hostStatus?.generation;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {/* Dock Subtabs */}
      <div className="subtabs" role="tablist" aria-label="Right dock views">
        <button
          type="button"
          role="tab"
          aria-selected={dockTab === 'context'}
          className={`subtab ${dockTab === 'context' ? 'is-active' : ''}`}
          onClick={() => setDockTab('context')}
        >
          <Info size={13} />
          <span>Context</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={dockTab === 'runs'}
          className={`subtab ${dockTab === 'runs' ? 'is-active' : ''}`}
          onClick={() => setDockTab('runs')}
        >
          <Activity size={13} />
          <span>Runs</span>
          {activeRunsCount > 0 && (
            <span className="badge badge-accent" style={{ height: 16, padding: '0 5px', fontSize: 10 }}>
              {activeRunsCount}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={dockTab === 'files'}
          className={`subtab ${dockTab === 'files' ? 'is-active' : ''}`}
          onClick={() => setDockTab('files')}
        >
          <FileCode2 size={13} />
          <span>Files</span>
        </button>

        <button
          type="button"
          className="btn btn-ghost btn-icon btn-xs"
          style={{ marginLeft: 'auto' }}
          title="Close right dock"
          aria-label="Close right dock"
          onClick={() => setDockOpen(false)}
        >
          <X size={14} />
        </button>
      </div>

      {/* Tab 1: Context */}
      {dockTab === 'context' && (
        <div className="dock-body">
          {/* Room Metadata */}
          <div className="dock-block">
            <div className="section-label">Room</div>
            {room ? (
              <>
                <div className="dock-kv">
                  <span className="dock-kv-label">Name</span>
                  <span className="dock-kv-val truncate">{room.name}</span>
                </div>
                <div className="dock-kv">
                  <span className="dock-kv-label">Type</span>
                  <span className="badge badge-muted">
                    {room.kind}
                    {room.isMain ? ' · main' : ''}
                  </span>
                </div>
                {room.branch && (
                  <div className="dock-kv">
                    <span className="dock-kv-label">Branch</span>
                    <span className="badge badge-muted mono">
                      <GitBranch size={10} />
                      {room.branch}
                    </span>
                  </div>
                )}
                {activeCheckoutPath && (
                  <div className="dock-kv" style={{ alignItems: 'center' }}>
                    <span className="dock-kv-label">Checkout</span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs mono truncate"
                      style={{ maxWidth: 210 }}
                      title={`Reveal ${activeCheckoutPath} in Finder`}
                      onClick={() => void window.crew?.revealInFinder(activeCheckoutPath)}
                    >
                      <FolderOpen size={11} />
                      <span className="truncate">{activeCheckoutPath}</span>
                    </button>
                  </div>
                )}
                <div className="dock-kv" style={{ marginTop: 2 }}>
                  <label className="dock-kv-label" htmlFor="dock-approval-policy">
                    Approval
                  </label>
                  <select
                    id="dock-approval-policy"
                    className="select select-sm"
                    style={{ width: 132 }}
                    disabled={updatingPolicy}
                    value={room.approvalPolicy}
                    onChange={(e) => void handlePolicyChange(e.target.value as ApprovalPolicy)}
                  >
                    <option value="owner">Owner</option>
                    <option value="majority">Majority</option>
                    <option value="unanimous">Unanimous</option>
                    <option value="auto">Automatic</option>
                  </select>
                </div>
              </>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>No active room selected.</div>
            )}
          </div>

          {/* Host Lease Block */}
          <div className="dock-block">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span className="section-label">Host Lease</span>
              <span className={`badge ${leaseActive ? 'badge-emerald' : 'badge-amber'}`}>
                <span className={`status-dot ${leaseActive ? 'is-emerald' : 'is-amber'}`} />
                {leaseActive ? `Active · Gen #${leaseGen ?? 1}` : 'Offline'}
              </span>
            </div>

            {hostStatus?.lastError && (
              <div className="banner banner-crimson" style={{ padding: '7px 9px', fontSize: 11 }}>
                {hostStatus.lastError}
              </div>
            )}

            <div className="dock-kv">
              <span className="dock-kv-label">Active runs</span>
              <span className="dock-kv-val">{hostStatus?.activeAssignments ?? activeRunsCount}</span>
            </div>

            <button
              type="button"
              className="btn btn-secondary btn-sm btn-block"
              disabled={startingHost || !room}
              onClick={() => void handleStartHost()}
            >
              {leaseActive ? <RefreshCw size={12} /> : <Play size={12} />}
              <span>
                {startingHost
                  ? 'Connecting…'
                  : leaseActive
                    ? 'Reconnect Host'
                    : 'Start Room Host'}
              </span>
            </button>
          </div>

          {/* Open Questions */}
          <div className="dock-block">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span className="section-label">Open Questions</span>
              <span style={{ fontSize: 11, color: 'var(--ink-faint)' }}>{openQuestions.length}</span>
            </div>

            {openQuestions.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--ink-faint)' }}>
                No pending agent questions.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {openQuestions.map((req) => (
                  <button
                    key={req.id}
                    type="button"
                    className="card"
                    style={{
                      padding: '8px 10px',
                      textAlign: 'left',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    }}
                    onClick={() => setActiveThreadRequestId(req.id)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--amber)' }}>
                      <HelpCircle size={12} />
                      <span style={{ fontWeight: 600 }}>{req.requesterName}</span>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--ink)' }}>{req.question}</div>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Linked Decisions */}
          <div className="dock-block">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span className="section-label">Decisions</span>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => openSpecialTab('decisions')}
              >
                <BookOpen size={11} />
                All
              </button>
            </div>

            {linkedDecisions.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--ink-faint)' }}>
                No recorded project decisions yet.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {linkedDecisions.slice(0, 5).map((dec) => (
                  <button
                    key={dec.id}
                    type="button"
                    className="sidebar-row"
                    style={{ height: 'auto', padding: '6px 8px', alignItems: 'flex-start' }}
                    onClick={() => openSpecialTab('decisions')}
                  >
                    <BookOpen size={12} style={{ marginTop: 2, color: 'var(--ink-muted)', flexShrink: 0 }} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="truncate" style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink)' }}>
                        {dec.title}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--ink-faint)' }}>
                        {dec.reviewerStatus} · rev {dec.revision}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Participants */}
          <div className="dock-block">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span className="section-label">
                Participants · {roomSnapshot?.members.length ?? 0}
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => setPeopleDrawerOpen(true)}
              >
                <Users size={11} />
                Manage
              </button>
            </div>

            {(roomSnapshot?.members ?? []).length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--ink-faint)' }}>No members loaded.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {(roomSnapshot?.members ?? []).map((m) => {
                  const isAgent = m.participantKind === 'agent';
                  const presence = presenceMap.get(m.participantId);
                  return (
                    <div
                      key={`${m.participantKind}:${m.participantId}`}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        fontSize: 12,
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                        {isAgent ? (
                          <Bot size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                        ) : (
                          <span
                            className={`status-dot ${
                              presence === 'online'
                                ? 'is-emerald'
                                : presence === 'away'
                                  ? 'is-amber'
                                  : ''
                            }`}
                          />
                        )}
                        <span className="truncate" style={{ color: 'var(--ink)' }}>
                          {m.displayName}
                        </span>
                      </span>
                      <span className="badge badge-muted">{m.role}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {activeProject && (
            <div style={{ fontSize: 11, color: 'var(--ink-faint)', display: 'flex', alignItems: 'center', gap: 5 }}>
              <Cpu size={11} />
              <span className="truncate">Project: {activeProject.name}</span>
            </div>
          )}
        </div>
      )}

      {/* Tab 2: Agent Runs */}
      {dockTab === 'runs' && (
        <div style={{ flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
          <AgentRunPanel />
        </div>
      )}

      {/* Tab 3: Quick Files */}
      {dockTab === 'files' && (
        <div className="dock-body" style={{ gap: 10 }}>
          <div style={{ display: 'flex', gap: 6 }}>
            <div className="input-icon-wrap" style={{ flex: 1 }}>
              <Search size={13} className="input-icon" />
              <input
                type="text"
                className="input input-sm"
                placeholder="Filter project files…"
                value={fileQuery}
                onChange={(e) => setFileQuery(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              title="Refresh file list"
              aria-label="Refresh file list"
              onClick={() => void loadAllFiles()}
            >
              <RefreshCw size={13} />
            </button>
          </div>

          <div style={{ fontSize: 11, color: 'var(--ink-faint)' }}>
            {filesLoading
              ? 'Scanning checkout…'
              : `${allFiles.length} file${allFiles.length === 1 ? '' : 's'} in workspace`}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {filteredFiles.map((relPath) => {
              const parts = relPath.split('/');
              const name = parts.pop() || relPath;
              const dir = parts.join('/');
              return (
                <button
                  key={relPath}
                  type="button"
                  className="sidebar-row"
                  style={{ height: 'auto', padding: '5px 8px' }}
                  onClick={() => openFileTab(relPath, activeCheckoutPath ?? undefined)}
                  title={relPath}
                >
                  <FileCode2 size={13} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="truncate" style={{ fontSize: 12, color: 'var(--ink)' }}>
                      {name}
                    </div>
                    {dir && (
                      <div className="truncate mono" style={{ fontSize: 10, color: 'var(--ink-faint)' }}>
                        {dir}
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
            {!filesLoading && filteredFiles.length === 0 && (
              <div style={{ fontSize: 12, color: 'var(--ink-faint)', padding: '12px 4px' }}>
                {fileQuery ? 'No matching files.' : 'No files found in checkout.'}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
