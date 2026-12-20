import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  File as FileIcon,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Hash,
  MessageCircle,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import type { FileTreeNode, GitFileStatus } from '../../shared/ipc';
import { GitPanel } from '../features/git/GitPanel';
import { useCrewStore } from '../lib/store';

function slugifyBranch(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug ? `feat/${slug}` : '';
}

function filterTreeNodes(nodes: FileTreeNode[], query: string): FileTreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;
  const result: FileTreeNode[] = [];
  for (const node of nodes) {
    const matchesSelf =
      node.name.toLowerCase().includes(q) || node.relativePath.toLowerCase().includes(q);
    if (node.kind === 'directory') {
      const filteredChildren = node.children ? filterTreeNodes(node.children, q) : [];
      if (matchesSelf || filteredChildren.length > 0) {
        result.push({
          ...node,
          children: filteredChildren.length > 0 ? filteredChildren : node.children,
        });
      }
    } else if (matchesSelf) {
      result.push(node);
    }
  }
  return result;
}

function getGitFlag(status?: GitFileStatus): { letter: string; cls: string } | null {
  if (!status) return null;
  if (status.untracked) return { letter: 'U', cls: 'is-U' };
  const code = (status.worktreeStatus !== ' ' ? status.worktreeStatus : status.indexStatus).trim();
  if (code === 'D') return { letter: 'D', cls: 'is-D' };
  if (code === 'A') return { letter: 'A', cls: 'is-A' };
  if (code) return { letter: 'M', cls: 'is-M' };
  return null;
}

export const Sidebar: React.FC = () => {
  const {
    railSection,
    rooms,
    activeRoomId,
    activeProject,
    activeCheckoutPath,
    fileTree,
    gitStatus,
    tabs,
    activeTabId,
    dirtyFiles,
    selectRoom,
    createBranchSession,
    createChannelOrDm,
    openFileTab,
    refreshFilesAndGit,
    notify,
  } = useCrewStore();

  // Collapsible sections
  const [openSections, setOpenSections] = useState({
    sessions: true,
    channels: true,
    direct: true,
    files: true,
  });

  // Inline creation states
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [sessionName, setSessionName] = useState('');
  const [branchName, setBranchName] = useState('');
  const [branchEdited, setBranchEdited] = useState(false);
  const [baseBranch, setBaseBranch] = useState('');
  const [availableBranches, setAvailableBranches] = useState<string[]>([]);
  const [creatingSession, setCreatingSession] = useState(false);

  const [newChannelOpen, setNewChannelOpen] = useState(false);
  const [channelName, setChannelName] = useState('');
  const [creatingChannel, setCreatingChannel] = useState(false);

  const [newDmOpen, setNewDmOpen] = useState(false);
  const [dmName, setDmName] = useState('');
  const [creatingDm, setCreatingDm] = useState(false);

  // File tree state
  const [fileFilterOpen, setFileFilterOpen] = useState(false);
  const [fileFilter, setFileFilter] = useState('');
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [lazyChildren, setLazyChildren] = useState<Record<string, FileTreeNode[]>>({});
  const [newEntryKind, setNewEntryKind] = useState<null | 'file' | 'directory'>(null);
  const [newEntryPath, setNewEntryPath] = useState('');
  const [creatingEntry, setCreatingEntry] = useState(false);

  // Reset lazy dir cache when checkout changes
  useEffect(() => {
    setLazyChildren({});
    setExpandedDirs({});
  }, [activeCheckoutPath]);

  // Load real git branches when opening new branch session form
  useEffect(() => {
    if (!newSessionOpen || !activeCheckoutPath || !window.crew?.gitBranches) return;
    let cancelled = false;
    void window.crew
      .gitBranches(activeCheckoutPath)
      .then((res) => {
        if (cancelled) return;
        setAvailableBranches(res.local ?? []);
        setBaseBranch((prev) => prev || res.current || activeProject?.defaultBranch || 'main');
      })
      .catch(() => {
        if (!cancelled) {
          setBaseBranch((prev) => prev || activeProject?.defaultBranch || 'main');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [newSessionOpen, activeCheckoutPath, activeProject?.defaultBranch]);

  const sessions = useMemo(
    () =>
      rooms
        .filter((r) => r.kind === 'session' && !r.archived)
        .sort((a, b) => Number(b.isMain) - Number(a.isMain) || a.createdAt - b.createdAt),
    [rooms],
  );

  const channels = useMemo(
    () =>
      rooms
        .filter((r) => r.kind === 'channel' && !r.archived)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [rooms],
  );

  const dms = useMemo(
    () =>
      rooms
        .filter((r) => r.kind === 'dm' && !r.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [rooms],
  );

  const gitStatusMap = useMemo(() => {
    const map = new Map<string, GitFileStatus>();
    for (const f of gitStatus?.files ?? []) {
      map.set(f.path, f);
    }
    return map;
  }, [gitStatus]);

  const activeFileRelPath = useMemo(() => {
    const tab = tabs.find((t) => t.id === activeTabId);
    return tab?.kind === 'file' ? tab.relativePath : undefined;
  }, [tabs, activeTabId]);

  const visibleTree = useMemo(
    () => filterTreeNodes(fileTree, fileFilter),
    [fileTree, fileFilter],
  );

  // If Git rail section is active, render GitPanel cleanly inside sidebar
  if (railSection === 'git') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
        <GitPanel />
      </div>
    );
  }

  const toggleSection = (key: keyof typeof openSections) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleCreateSession = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sessionName.trim() || !branchName.trim()) return;
    setCreatingSession(true);
    try {
      const created = await createBranchSession(
        sessionName.trim(),
        branchName.trim(),
        baseBranch || undefined,
      );
      if (created) {
        setNewSessionOpen(false);
        setSessionName('');
        setBranchName('');
        setBranchEdited(false);
      }
    } finally {
      setCreatingSession(false);
    }
  };

  const handleCreateChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!channelName.trim()) return;
    setCreatingChannel(true);
    try {
      const created = await createChannelOrDm('channel', channelName.trim());
      if (created) {
        setNewChannelOpen(false);
        setChannelName('');
      }
    } finally {
      setCreatingChannel(false);
    }
  };

  const handleCreateDm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dmName.trim()) return;
    setCreatingDm(true);
    try {
      const created = await createChannelOrDm('dm', dmName.trim());
      if (created) {
        setNewDmOpen(false);
        setDmName('');
      }
    } finally {
      setCreatingDm(false);
    }
  };

  const handleToggleDir = async (node: FileTreeNode) => {
    const nextOpen = !expandedDirs[node.relativePath];
    setExpandedDirs((prev) => ({ ...prev, [node.relativePath]: nextOpen }));
    if (
      nextOpen &&
      !node.children &&
      !lazyChildren[node.relativePath] &&
      activeCheckoutPath &&
      window.crew?.readChildren
    ) {
      try {
        const kids = await window.crew.readChildren(activeCheckoutPath, node.relativePath);
        setLazyChildren((prev) => ({ ...prev, [node.relativePath]: kids }));
      } catch {
        // Ignore unreadable dir
      }
    }
  };

  const handleCreateEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    const rel = newEntryPath.trim().replace(/^\/+/, '');
    if (!rel || !newEntryKind || !activeCheckoutPath || !window.crew?.createEntry) return;
    setCreatingEntry(true);
    try {
      const res = await window.crew.createEntry(activeCheckoutPath, rel, newEntryKind, '');
      if (!res.ok) {
        notify('error', res.error || `Could not create ${newEntryKind}.`);
        return;
      }
      const createdKind = newEntryKind;
      setNewEntryKind(null);
      setNewEntryPath('');
      await refreshFilesAndGit();
      if (createdKind === 'file') {
        openFileTab(rel, activeCheckoutPath);
      }
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setCreatingEntry(false);
    }
  };

  const renderTreeNodes = (nodes: FileTreeNode[], depth: number): React.ReactNode => {
    return nodes.map((node) => {
      const isDir = node.kind === 'directory';
      const isExpanded = Boolean(expandedDirs[node.relativePath] || fileFilter.trim().length > 0);
      const children = node.children ?? lazyChildren[node.relativePath] ?? [];
      const isActive = !isDir && activeFileRelPath === node.relativePath;
      const isDirty = !isDir && Boolean(dirtyFiles[node.relativePath]);
      const gitFlag = !isDir ? getGitFlag(gitStatusMap.get(node.relativePath)) : null;

      return (
        <React.Fragment key={node.relativePath}>
          <button
            type="button"
            className={`tree-row ${isActive ? 'is-active' : ''}`}
            style={{ paddingLeft: 8 + depth * 13 }}
            title={node.relativePath}
            onClick={() => {
              if (isDir) {
                void handleToggleDir(node);
              } else {
                openFileTab(node.relativePath, activeCheckoutPath ?? undefined);
              }
            }}
          >
            {isDir ? (
              <>
                {isExpanded ? (
                  <ChevronDown size={12} style={{ color: 'var(--ink-faint)', flexShrink: 0 }} />
                ) : (
                  <ChevronRight size={12} style={{ color: 'var(--ink-faint)', flexShrink: 0 }} />
                )}
                {isExpanded ? (
                  <FolderOpen size={13} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
                ) : (
                  <Folder size={13} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
                )}
              </>
            ) : (
              <>
                <span style={{ width: 12, flexShrink: 0 }} />
                <FileIcon size={13} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
              </>
            )}

            <span className="truncate" style={{ flex: 1 }}>
              {node.name}
            </span>

            {isDirty && <span className="wb-tab-dirty" title="Unsaved changes" />}
            {gitFlag && (
              <span className={`tree-git-flag ${gitFlag.cls}`} title={`Git: ${gitFlag.letter}`}>
                {gitFlag.letter}
              </span>
            )}
          </button>

          {isDir && isExpanded && children.length > 0 && renderTreeNodes(children, depth + 1)}
        </React.Fragment>
      );
    });
  };

  return (
    <div className="wb-sidebar-scroll" aria-label="Workspace explorer">
      {/* Sessions Section */}
      <section className="sidebar-section">
        <div className="sidebar-section-head">
          <button
            type="button"
            className="sidebar-section-toggle"
            onClick={() => toggleSection('sessions')}
            aria-expanded={openSections.sessions}
          >
            {openSections.sessions ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>Sessions</span>
            <span style={{ color: 'var(--ink-faint)', fontWeight: 400 }}>{sessions.length}</span>
          </button>
          <div className="sidebar-section-actions">
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-xs"
              title="New branch session"
              aria-label="New branch session"
              onClick={() => {
                setOpenSections((p) => ({ ...p, sessions: true }));
                setNewSessionOpen((v) => !v);
              }}
            >
              <Plus size={13} />
            </button>
          </div>
        </div>

        {openSections.sessions && (
          <div className="sidebar-section-body">
            {newSessionOpen && (
              <form className="sidebar-inline-form" onSubmit={handleCreateSession}>
                <input
                  type="text"
                  className="input input-sm"
                  placeholder="Session name"
                  value={sessionName}
                  onChange={(e) => {
                    const val = e.target.value;
                    setSessionName(val);
                    if (!branchEdited) {
                      setBranchName(slugifyBranch(val));
                    }
                  }}
                  autoFocus
                  required
                />
                <input
                  type="text"
                  className="input input-sm mono"
                  placeholder="git branch (e.g. feat/auth)"
                  value={branchName}
                  onChange={(e) => {
                    setBranchEdited(true);
                    setBranchName(e.target.value);
                  }}
                  required
                />
                {availableBranches.length > 0 && (
                  <select
                    className="select select-sm mono"
                    value={baseBranch}
                    onChange={(e) => setBaseBranch(e.target.value)}
                    aria-label="Base branch"
                  >
                    {availableBranches.map((b) => (
                      <option key={b} value={b}>
                        base: {b}
                      </option>
                    ))}
                  </select>
                )}
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 5 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => {
                      setNewSessionOpen(false);
                      setBranchEdited(false);
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary btn-xs"
                    disabled={creatingSession || !sessionName.trim() || !branchName.trim()}
                  >
                    {creatingSession ? 'Creating…' : 'Create'}
                  </button>
                </div>
              </form>
            )}

            {sessions.map((room) => {
              const active = room.id === activeRoomId;
              return (
                <button
                  key={room.id}
                  type="button"
                  className={`sidebar-row ${active ? 'is-active' : ''}`}
                  onClick={() => void selectRoom(room.id)}
                  title={room.branch ? `${room.name} (${room.branch})` : room.name}
                >
                  <span className="sidebar-row-icon">
                    {room.isMain ? <Terminal size={13} /> : <GitBranch size={13} />}
                  </span>
                  <span className="truncate">{room.name}</span>
                  {room.branch && (
                    <span className="sidebar-row-meta">{room.branch}</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Channels Section */}
      <section className="sidebar-section">
        <div className="sidebar-section-head">
          <button
            type="button"
            className="sidebar-section-toggle"
            onClick={() => toggleSection('channels')}
            aria-expanded={openSections.channels}
          >
            {openSections.channels ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>Channels</span>
            <span style={{ color: 'var(--ink-faint)', fontWeight: 400 }}>{channels.length}</span>
          </button>
          <div className="sidebar-section-actions">
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-xs"
              title="New channel"
              aria-label="New channel"
              onClick={() => {
                setOpenSections((p) => ({ ...p, channels: true }));
                setNewChannelOpen((v) => !v);
              }}
            >
              <Plus size={13} />
            </button>
          </div>
        </div>

        {openSections.channels && (
          <div className="sidebar-section-body">
            {newChannelOpen && (
              <form className="sidebar-inline-form" onSubmit={handleCreateChannel}>
                <input
                  type="text"
                  className="input input-sm"
                  placeholder="Channel name (e.g. design)"
                  value={channelName}
                  onChange={(e) => setChannelName(e.target.value)}
                  autoFocus
                  required
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 5 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => setNewChannelOpen(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary btn-xs"
                    disabled={creatingChannel || !channelName.trim()}
                  >
                    Create
                  </button>
                </div>
              </form>
            )}

            {channels.length === 0 && !newChannelOpen ? (
              <div style={{ padding: '4px 8px', fontSize: 11, color: 'var(--ink-faint)' }}>
                No channels yet
              </div>
            ) : (
              channels.map((room) => (
                <button
                  key={room.id}
                  type="button"
                  className={`sidebar-row ${room.id === activeRoomId ? 'is-active' : ''}`}
                  onClick={() => void selectRoom(room.id)}
                >
                  <span className="sidebar-row-icon">
                    <Hash size={13} />
                  </span>
                  <span className="truncate">{room.name}</span>
                </button>
              ))
            )}
          </div>
        )}
      </section>

      {/* Direct Messages Section */}
      <section className="sidebar-section">
        <div className="sidebar-section-head">
          <button
            type="button"
            className="sidebar-section-toggle"
            onClick={() => toggleSection('direct')}
            aria-expanded={openSections.direct}
          >
            {openSections.direct ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>Direct</span>
            <span style={{ color: 'var(--ink-faint)', fontWeight: 400 }}>{dms.length}</span>
          </button>
          <div className="sidebar-section-actions">
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-xs"
              title="New direct message"
              aria-label="New direct message"
              onClick={() => {
                setOpenSections((p) => ({ ...p, direct: true }));
                setNewDmOpen((v) => !v);
              }}
            >
              <Plus size={13} />
            </button>
          </div>
        </div>

        {openSections.direct && (
          <div className="sidebar-section-body">
            {newDmOpen && (
              <form className="sidebar-inline-form" onSubmit={handleCreateDm}>
                <input
                  type="text"
                  className="input input-sm"
                  placeholder="Direct chat title"
                  value={dmName}
                  onChange={(e) => setDmName(e.target.value)}
                  autoFocus
                  required
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 5 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => setNewDmOpen(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary btn-xs"
                    disabled={creatingDm || !dmName.trim()}
                  >
                    Create
                  </button>
                </div>
              </form>
            )}

            {dms.length === 0 && !newDmOpen ? (
              <div style={{ padding: '4px 8px', fontSize: 11, color: 'var(--ink-faint)' }}>
                No direct chats
              </div>
            ) : (
              dms.map((room) => (
                <button
                  key={room.id}
                  type="button"
                  className={`sidebar-row ${room.id === activeRoomId ? 'is-active' : ''}`}
                  onClick={() => void selectRoom(room.id)}
                >
                  <span className="sidebar-row-icon">
                    <MessageCircle size={13} />
                  </span>
                  <span className="truncate">{room.name}</span>
                </button>
              ))
            )}
          </div>
        )}
      </section>

      {/* Real Files Tree Section */}
      <section className="sidebar-section is-files">
        <div className="sidebar-section-head">
          <button
            type="button"
            className="sidebar-section-toggle"
            onClick={() => toggleSection('files')}
            aria-expanded={openSections.files}
          >
            {openSections.files ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>Files</span>
          </button>
          <div className="sidebar-section-actions">
            <button
              type="button"
              className={`btn btn-ghost btn-icon btn-xs ${fileFilterOpen ? 'is-active' : ''}`}
              title="Filter files"
              aria-label="Filter files"
              onClick={() => {
                setOpenSections((p) => ({ ...p, files: true }));
                setFileFilterOpen((v) => !v);
                if (fileFilterOpen) setFileFilter('');
              }}
            >
              <Search size={12} />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-xs"
              title="New file"
              aria-label="New file"
              onClick={() => {
                setOpenSections((p) => ({ ...p, files: true }));
                setNewEntryKind(newEntryKind === 'file' ? null : 'file');
                setNewEntryPath('');
              }}
            >
              <FilePlus size={12} />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-xs"
              title="New folder"
              aria-label="New folder"
              onClick={() => {
                setOpenSections((p) => ({ ...p, files: true }));
                setNewEntryKind(newEntryKind === 'directory' ? null : 'directory');
                setNewEntryPath('');
              }}
            >
              <FolderPlus size={12} />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-xs"
              title="Refresh files"
              aria-label="Refresh files"
              onClick={() => void refreshFilesAndGit()}
            >
              <RefreshCw size={12} />
            </button>
          </div>
        </div>

        {openSections.files && (
          <div className="sidebar-section-body" style={{ flex: 1 }}>
            {fileFilterOpen && (
              <div style={{ padding: '2px 2px 6px', display: 'flex', gap: 4 }}>
                <input
                  type="text"
                  className="input input-sm"
                  placeholder="Filter loaded files…"
                  value={fileFilter}
                  onChange={(e) => setFileFilter(e.target.value)}
                  autoFocus
                />
                {fileFilter && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon btn-sm"
                    onClick={() => setFileFilter('')}
                    aria-label="Clear file filter"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            )}

            {newEntryKind && (
              <form className="sidebar-inline-form" onSubmit={handleCreateEntry}>
                <input
                  type="text"
                  className="input input-sm mono"
                  placeholder={
                    newEntryKind === 'file' ? 'path/to/new-file.ts' : 'path/to/new-folder'
                  }
                  value={newEntryPath}
                  onChange={(e) => setNewEntryPath(e.target.value)}
                  autoFocus
                  required
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 5 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => setNewEntryKind(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary btn-xs"
                    disabled={creatingEntry || !newEntryPath.trim()}
                  >
                    Create {newEntryKind === 'file' ? 'File' : 'Folder'}
                  </button>
                </div>
              </form>
            )}

            {visibleTree.length === 0 ? (
              <div style={{ padding: '8px', fontSize: 12, color: 'var(--ink-faint)' }}>
                {fileFilter
                  ? 'No files match filter.'
                  : activeCheckoutPath
                    ? 'Empty directory.'
                    : 'No local checkout attached.'}
              </div>
            ) : (
              renderTreeNodes(visibleTree, 0)
            )}
          </div>
        )}
      </section>
    </div>
  );
};
