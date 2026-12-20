import React, { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileDiff,
  FolderGit2,
  GitBranch,
  GitCommit,
  Minus,
  Plus,
  RefreshCw,
  Trash2,
  Undo2,
  Upload,
} from 'lucide-react';
import type {
  GitCommitEntry,
  GitDiffResult,
  GitFileStatus,
  GitStatusResult,
  GitWorktreeInfo,
} from '../../../shared/ipc';
import { useCrewStore } from '../../lib/store';

interface Palette {
  bg: string;
  surface: string;
  surface2: string;
  hover: string;
  border: string;
  borderSubtle: string;
  text: string;
  textMuted: string;
  textDim: string;
  accent: string;
  accentSolid: string;
  accentSoft: string;
  accentBorder: string;
  accentText: string;
  green: string;
  greenSoft: string;
  amber: string;
  amberSoft: string;
  red: string;
  redSoft: string;
  blue: string;
  blueSoft: string;
  codeBg: string;
}

function getPalette(_theme: 'dark' | 'light'): Palette {
  return {
    bg: 'var(--bg-canvas)',
    surface: 'var(--bg-surface)',
    surface2: 'var(--bg-elevated)',
    hover: 'var(--bg-hover)',
    border: 'var(--border)',
    borderSubtle: 'var(--border-subtle)',
    text: 'var(--ink)',
    textMuted: 'var(--ink-muted)',
    textDim: 'var(--ink-faint)',
    accent: 'var(--accent)',
    accentSolid: 'var(--accent-solid)',
    accentSoft: 'var(--accent-soft)',
    accentBorder: 'var(--accent-border)',
    accentText: 'var(--accent-on-solid)',
    green: 'var(--emerald)',
    greenSoft: 'var(--emerald-soft)',
    amber: 'var(--amber)',
    amberSoft: 'var(--amber-soft)',
    red: 'var(--crimson)',
    redSoft: 'var(--crimson-soft)',
    blue: 'var(--sky)',
    blueSoft: 'var(--sky-soft)',
    codeBg: 'var(--bg-input)',
  };
}

const MONO = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

function splitFilePath(fullPath: string): { fileName: string; dirName: string } {
  const normalized = fullPath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx === -1) return { fileName: normalized, dirName: '' };
  return {
    fileName: normalized.slice(idx + 1),
    dirName: normalized.slice(0, idx),
  };
}

function formatShortDate(raw: string): string {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  const diffMs = Date.now() - d.getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 14) return `${days}d ago`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function statusBadgeCode(file: GitFileStatus, stagedView: boolean): string {
  if (stagedView) {
    const code = file.indexStatus.trim();
    return code || 'M';
  }
  if (file.untracked) return 'U';
  const code = file.worktreeStatus.trim();
  return code || 'M';
}

function statusBadgeColor(code: string, p: Palette): string {
  switch (code) {
    case 'A':
    case 'U':
    case '?':
      return p.green;
    case 'D':
      return p.red;
    case 'R':
    case 'C':
      return p.blue;
    default:
      return p.amber;
  }
}

export function GitPanel(): JSX.Element {
  const {
    activeProject,
    activeCheckoutPath,
    gitStatus: storeGitStatus,
    prefs,
    openDiffTab,
    refreshFilesAndGit,
    notify,
  } = useCrewStore();

  const p = useMemo(() => getPalette(prefs.theme), [prefs.theme]);
  const repoRoot = activeProject?.rootPath || activeCheckoutPath;

  const [status, setStatus] = useState<GitStatusResult | null>(storeGitStatus);
  const [commits, setCommits] = useState<GitCommitEntry[]>([]);
  const [worktrees, setWorktrees] = useState<GitWorktreeInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [notRepoError, setNotRepoError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [commitMessage, setCommitMessage] = useState('');
  const [committing, setCommitting] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);

  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [confirmDeleteWt, setConfirmDeleteWt] = useState<string | null>(null);
  const [wtDeleteError, setWtDeleteError] = useState<{ path: string; message: string } | null>(null);

  const [expandedCommitHash, setExpandedCommitHash] = useState<string | null>(null);
  const [commitDiffs, setCommitDiffs] = useState<Record<string, GitDiffResult | 'loading' | 'error'>>({});
  const [copiedHash, setCopiedHash] = useState<string | null>(null);

  const [openSections, setOpenSections] = useState({
    staged: true,
    changes: true,
    worktrees: true,
    commits: true,
  });

  useEffect(() => {
    if (storeGitStatus) {
      setStatus(storeGitStatus);
    }
  }, [storeGitStatus]);

  const loadGitData = useCallback(async (syncStore = false) => {
    if (!activeCheckoutPath) {
      setStatus(null);
      setCommits([]);
      setWorktrees([]);
      setNotRepoError(null);
      return;
    }

    setLoading(true);
    setActionError(null);

    try {
      const nextStatus = await window.crew.gitStatus(activeCheckoutPath);
      setStatus(nextStatus);
      setNotRepoError(null);

      const [logRes, wtRes] = await Promise.allSettled([
        window.crew.gitLog(activeCheckoutPath, 20),
        repoRoot ? window.crew.worktreeList(repoRoot) : Promise.resolve([]),
      ]);

      if (logRes.status === 'fulfilled') {
        setCommits(logRes.value);
      } else {
        setCommits([]);
      }

      if (wtRes.status === 'fulfilled') {
        setWorktrees(wtRes.value);
      } else {
        setWorktrees([]);
      }

      if (syncStore) {
        await refreshFilesAndGit();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus(null);
      setCommits([]);
      setWorktrees([]);
      setNotRepoError(msg || 'This directory is not a Git repository.');
    } finally {
      setLoading(false);
    }
  }, [activeCheckoutPath, repoRoot, refreshFilesAndGit]);

  useEffect(() => {
    void loadGitData(false);
  }, [loadGitData]);

  const stagedFiles = useMemo(
    () => (status?.files ?? []).filter((f) => f.staged),
    [status]
  );

  const unstagedFiles = useMemo(
    () => (status?.files ?? []).filter((f) => f.unstaged || f.untracked),
    [status]
  );

  const toggleSection = (key: keyof typeof openSections) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleStage = async (paths: string[]) => {
    if (!activeCheckoutPath || paths.length === 0) return;
    setBusyPath(paths.length === 1 ? paths[0] : '__all_stage__');
    setActionError(null);
    try {
      const res = await window.crew.gitStage(activeCheckoutPath, paths);
      if (!res.ok) {
        const msg = res.error || 'Failed to stage changes.';
        setActionError(msg);
        notify('error', msg);
      } else {
        await loadGitData(true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to stage changes.';
      setActionError(msg);
      notify('error', msg);
    } finally {
      setBusyPath(null);
    }
  };

  const handleUnstage = async (paths: string[]) => {
    if (!activeCheckoutPath || paths.length === 0) return;
    setBusyPath(paths.length === 1 ? paths[0] : '__all_unstage__');
    setActionError(null);
    try {
      const res = await window.crew.gitUnstage(activeCheckoutPath, paths);
      if (!res.ok) {
        const msg = res.error || 'Failed to unstage changes.';
        setActionError(msg);
        notify('error', msg);
      } else {
        await loadGitData(true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to unstage changes.';
      setActionError(msg);
      notify('error', msg);
    } finally {
      setBusyPath(null);
    }
  };

  const handleDiscard = async (relativePath: string) => {
    if (!activeCheckoutPath) return;
    setBusyPath(relativePath);
    setActionError(null);
    try {
      const res = await window.crew.gitDiscard(activeCheckoutPath, relativePath);
      if (!res.ok) {
        const msg = res.error || 'Failed to discard file changes.';
        setActionError(msg);
        notify('error', msg);
      } else {
        setConfirmDiscardPath(null);
        notify('info', `Discarded changes in ${relativePath}`);
        await loadGitData(true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to discard changes.';
      setActionError(msg);
      notify('error', msg);
    } finally {
      setBusyPath(null);
    }
  };

  const handleCommit = async () => {
    if (!activeCheckoutPath) return;
    const msg = commitMessage.trim();
    if (!msg || stagedFiles.length === 0) return;
    setCommitting(true);
    setActionError(null);
    try {
      const res = await window.crew.gitCommit(activeCheckoutPath, msg);
      if (!res.ok) {
        const errText = res.error || 'Commit failed.';
        setActionError(errText);
        notify('error', errText);
      } else {
        setCommitMessage('');
        notify('success', res.hash ? `Committed ${res.hash.slice(0, 7)}` : 'Changes committed');
        await loadGitData(true);
      }
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'Commit failed.';
      setActionError(errText);
      notify('error', errText);
    } finally {
      setCommitting(false);
    }
  };

  const handlePush = async () => {
    if (!activeCheckoutPath || pushing) return;
    setPushing(true);
    setActionError(null);
    try {
      const res = await window.crew.gitPush(activeCheckoutPath);
      if (!res.ok) {
        const errText = res.error || 'Push failed.';
        setActionError(errText);
        notify('error', errText);
      } else {
        notify('success', `Pushed ${status?.branch || 'branch'} to remote`);
        await loadGitData(true);
      }
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'Push failed.';
      setActionError(errText);
      notify('error', errText);
    } finally {
      setPushing(false);
    }
  };

  const handleDeleteWorktree = async (wtPath: string, force = false) => {
    if (!repoRoot) return;
    setBusyPath(wtPath);
    setActionError(null);
    setWtDeleteError(null);
    try {
      const res = await window.crew.worktreeDelete(repoRoot, wtPath, force);
      if (!res.ok) {
        const msg = res.error || 'Unable to remove worktree.';
        setWtDeleteError({ path: wtPath, message: msg });
        notify('error', msg);
      } else {
        setConfirmDeleteWt(null);
        notify('success', 'Worktree removed');
        await loadGitData(true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to remove worktree.';
      setWtDeleteError({ path: wtPath, message: msg });
      notify('error', msg);
    } finally {
      setBusyPath(null);
    }
  };

  const handleToggleCommit = async (commit: GitCommitEntry) => {
    if (expandedCommitHash === commit.hash) {
      setExpandedCommitHash(null);
      return;
    }
    setExpandedCommitHash(commit.hash);
    if (!activeCheckoutPath || commitDiffs[commit.hash]) return;
    setCommitDiffs((prev) => ({ ...prev, [commit.hash]: 'loading' }));
    try {
      const diff = await window.crew.gitDiff(activeCheckoutPath, { commit: commit.hash });
      setCommitDiffs((prev) => ({ ...prev, [commit.hash]: diff }));
    } catch {
      setCommitDiffs((prev) => ({ ...prev, [commit.hash]: 'error' }));
    }
  };

  const handleCopyHash = async (shortHash: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(shortHash);
      setCopiedHash(shortHash);
      notify('info', `Copied ${shortHash}`);
      window.setTimeout(() => {
        setCopiedHash((cur) => (cur === shortHash ? null : cur));
      }, 1500);
    } catch {
      notify('error', 'Clipboard copy failed');
    }
  };

  const iconBtnStyle: React.CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 22,
    height: 22,
    borderRadius: 5,
    border: 'none',
    background: 'transparent',
    color: p.textMuted,
    cursor: 'pointer',
    flexShrink: 0,
    padding: 0,
  };

  if (!activeCheckoutPath) {
    return (
      <div
        style={{
          padding: 16,
          color: p.textMuted,
          fontSize: 12,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: p.text, fontWeight: 600 }}>
          <GitBranch size={14} />
          <span>Source Control</span>
        </div>
        <p style={{ margin: 0, lineHeight: 1.45 }}>
          Open a local project checkout to inspect Git status, stage changes, and manage worktrees.
        </p>
      </div>
    );
  }

  if (notRepoError && !status) {
    return (
      <div
        style={{
          padding: 14,
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          color: p.text,
          fontSize: 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
            <GitBranch size={14} style={{ color: p.textMuted }} />
            Source Control
          </span>
          <button
            type="button"
            onClick={() => void loadGitData(true)}
            title="Refresh Git status"
            aria-label="Refresh Git status"
            style={iconBtnStyle}
          >
            <RefreshCw size={13} />
          </button>
        </div>

        <div
          style={{
            padding: 12,
            borderRadius: 8,
            background: p.surface,
            border: `1px solid ${p.border}`,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: p.amber, fontWeight: 600 }}>
            <AlertCircle size={14} />
            <span>Not a Git repository</span>
          </div>
          <div style={{ color: p.textMuted, lineHeight: 1.45 }}>
            No Git repository was detected for the active checkout directory.
          </div>
          <div
            style={{
              fontFamily: MONO,
              fontSize: 11,
              color: p.textDim,
              background: p.codeBg,
              padding: '6px 8px',
              borderRadius: 5,
              wordBreak: 'break-all',
            }}
          >
            {activeCheckoutPath}
          </div>
          <div style={{ color: p.textDim, fontSize: 11, lineHeight: 1.4 }}>
            Initialize Git in the terminal with <code style={{ fontFamily: MONO }}>git init</code>, then refresh.
          </div>
          <button
            type="button"
            onClick={() => void loadGitData(true)}
            style={{
              alignSelf: 'flex-start',
              padding: '5px 10px',
              borderRadius: 6,
              border: `1px solid ${p.border}`,
              background: p.surface2,
              color: p.text,
              fontSize: 11,
              fontWeight: 500,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <RefreshCw size={12} />
            Recheck
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        color: p.text,
        fontSize: 12,
        overflow: 'hidden',
      }}
    >
      {/* Top branch & push bar */}
      <div
        style={{
          padding: '10px 10px 8px',
          borderBottom: `1px solid ${p.borderSubtle}`,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <span
            title={status?.branch || 'HEAD'}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '3px 8px',
              borderRadius: 999,
              background: p.accentSoft,
              border: `1px solid ${p.accentBorder}`,
              color: p.accent,
              fontFamily: MONO,
              fontSize: 11,
              fontWeight: 600,
              minWidth: 0,
              flex: '1 1 auto',
              overflow: 'hidden',
            }}
          >
            <GitBranch size={12} style={{ flexShrink: 0 }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {status?.branch || 'HEAD'}
            </span>
          </span>

          {status && (status.ahead > 0 || status.behind > 0) && (
            <span
              title={`${status.ahead} ahead, ${status.behind} behind`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '2px 6px',
                borderRadius: 999,
                background: p.surface2,
                border: `1px solid ${p.border}`,
                fontFamily: MONO,
                fontSize: 10,
                color: p.textMuted,
                flexShrink: 0,
              }}
            >
              {status.ahead > 0 && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 1, color: p.green }}>
                  <ArrowUp size={10} />
                  {status.ahead}
                </span>
              )}
              {status.behind > 0 && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 1, color: p.amber }}>
                  <ArrowDown size={10} />
                  {status.behind}
                </span>
              )}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            onClick={() => void loadGitData(true)}
            disabled={loading}
            style={{
              flex: 1,
              height: 26,
              borderRadius: 6,
              border: `1px solid ${p.border}`,
              background: p.surface,
              color: p.text,
              fontSize: 11,
              fontWeight: 500,
              cursor: loading ? 'wait' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 5,
            }}
          >
            <RefreshCw size={11} />
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>

          <button
            type="button"
            onClick={() => void handlePush()}
            disabled={pushing || loading}
            style={{
              flex: 1,
              height: 26,
              borderRadius: 6,
              border: `1px solid ${p.border}`,
              background: status && status.ahead > 0 ? p.accentSoft : p.surface,
              color: status && status.ahead > 0 ? p.accent : p.text,
              fontSize: 11,
              fontWeight: 600,
              cursor: pushing ? 'wait' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 5,
            }}
          >
            <Upload size={11} />
            {pushing ? 'Pushing…' : 'Push'}
          </button>
        </div>

        {/* Commit Box */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <textarea
            value={commitMessage}
            onChange={(e) => setCommitMessage(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void handleCommit();
              }
            }}
            placeholder="Commit message (⌘Enter to commit)"
            aria-label="Commit message"
            rows={2}
            style={{
              width: '100%',
              boxSizing: 'border-box',
              resize: 'vertical',
              minHeight: 50,
              maxHeight: 120,
              padding: '6px 8px',
              borderRadius: 6,
              border: `1px solid ${p.border}`,
              background: p.surface,
              color: p.text,
              fontSize: 12,
              fontFamily: 'inherit',
              lineHeight: 1.35,
            }}
          />
          <button
            type="button"
            onClick={() => void handleCommit()}
            disabled={stagedFiles.length === 0 || !commitMessage.trim() || committing}
            style={{
              height: 28,
              borderRadius: 6,
              border: 'none',
              background:
                stagedFiles.length > 0 && commitMessage.trim() && !committing ? p.accentSolid : p.surface2,
              color:
                stagedFiles.length > 0 && commitMessage.trim() && !committing ? p.accentText : p.textDim,
              fontSize: 12,
              fontWeight: 600,
              cursor:
                stagedFiles.length > 0 && commitMessage.trim() && !committing
                  ? 'pointer'
                  : 'not-allowed',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
            }}
          >
            <Check size={13} />
            {committing
              ? 'Committing…'
              : stagedFiles.length > 0
                ? `Commit staged (${stagedFiles.length})`
                : 'Commit staged'}
          </button>
        </div>

        {actionError && (
          <div
            role="alert"
            style={{
              padding: '6px 8px',
              borderRadius: 6,
              background: p.redSoft,
              border: `1px solid ${p.red}`,
              color: p.red,
              fontSize: 11,
              lineHeight: 1.35,
              wordBreak: 'break-word',
            }}
          >
            {actionError}
          </div>
        )}
      </div>

      {/* Scrollable Sections */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingBottom: 16 }}>
        {/* Staged Changes */}
        <section style={{ borderBottom: `1px solid ${p.borderSubtle}` }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '6px 8px',
              userSelect: 'none',
            }}
          >
            <button
              type="button"
              onClick={() => toggleSection('staged')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                border: 'none',
                background: 'transparent',
                color: p.textMuted,
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: '0.02em',
                textTransform: 'uppercase',
                cursor: 'pointer',
                padding: 0,
              }}
            >
              {openSections.staged ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>Staged Changes</span>
              <span
                style={{
                  marginLeft: 4,
                  padding: '0 5px',
                  borderRadius: 999,
                  background: stagedFiles.length > 0 ? p.greenSoft : p.surface2,
                  color: stagedFiles.length > 0 ? p.green : p.textDim,
                  fontSize: 10,
                }}
              >
                {stagedFiles.length}
              </span>
            </button>

            {stagedFiles.length > 0 && (
              <button
                type="button"
                onClick={() => void handleUnstage(stagedFiles.map((f) => f.path))}
                disabled={busyPath !== null}
                title="Unstage all files"
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: p.textMuted,
                  fontSize: 11,
                  cursor: 'pointer',
                  padding: '1px 4px',
                  borderRadius: 4,
                }}
              >
                Unstage all
              </button>
            )}
          </div>

          {openSections.staged && (
            <div style={{ padding: '0 6px 6px' }}>
              {stagedFiles.length === 0 ? (
                <div style={{ padding: '4px 6px', color: p.textDim, fontSize: 11 }}>
                  No staged changes.
                </div>
              ) : (
                stagedFiles.map((file) => {
                  const { fileName, dirName } = splitFilePath(file.path);
                  const code = statusBadgeCode(file, true);
                  return (
                    <div
                      key={`staged:${file.path}`}
                      onClick={() => openDiffTab(file.path, { staged: true, checkoutPath: activeCheckoutPath })}
                      title={`View staged diff: ${file.path}`}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openDiffTab(file.path, { staged: true, checkoutPath: activeCheckoutPath });
                        }
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        padding: '4px 6px',
                        borderRadius: 5,
                        cursor: 'pointer',
                        minWidth: 0,
                      }}
                    >
                      <span
                        style={{
                          fontFamily: MONO,
                          fontSize: 10,
                          fontWeight: 700,
                          color: statusBadgeColor(code, p),
                          width: 14,
                          textAlign: 'center',
                          flexShrink: 0,
                        }}
                      >
                        {code}
                      </span>
                      <div style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
                        <div
                          style={{
                            fontSize: 12,
                            color: p.text,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {fileName}
                        </div>
                        {dirName && (
                          <div
                            style={{
                              fontSize: 10,
                              color: p.textDim,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {dirName}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        title={`Unstage ${file.path}`}
                        aria-label={`Unstage ${file.path}`}
                        disabled={busyPath === file.path}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleUnstage([file.path]);
                        }}
                        style={iconBtnStyle}
                      >
                        <Minus size={13} />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </section>

        {/* Changes & Untracked */}
        <section style={{ borderBottom: `1px solid ${p.borderSubtle}` }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '6px 8px',
              userSelect: 'none',
            }}
          >
            <button
              type="button"
              onClick={() => toggleSection('changes')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                border: 'none',
                background: 'transparent',
                color: p.textMuted,
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: '0.02em',
                textTransform: 'uppercase',
                cursor: 'pointer',
                padding: 0,
              }}
            >
              {openSections.changes ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>Changes</span>
              <span
                style={{
                  marginLeft: 4,
                  padding: '0 5px',
                  borderRadius: 999,
                  background: unstagedFiles.length > 0 ? p.amberSoft : p.surface2,
                  color: unstagedFiles.length > 0 ? p.amber : p.textDim,
                  fontSize: 10,
                }}
              >
                {unstagedFiles.length}
              </span>
            </button>

            {unstagedFiles.length > 0 && (
              <button
                type="button"
                onClick={() => void handleStage(unstagedFiles.map((f) => f.path))}
                disabled={busyPath !== null}
                title="Stage all changes"
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: p.textMuted,
                  fontSize: 11,
                  cursor: 'pointer',
                  padding: '1px 4px',
                  borderRadius: 4,
                }}
              >
                Stage all
              </button>
            )}
          </div>

          {openSections.changes && (
            <div style={{ padding: '0 6px 6px' }}>
              {unstagedFiles.length === 0 ? (
                <div style={{ padding: '4px 6px', color: p.textDim, fontSize: 11 }}>
                  {stagedFiles.length === 0 ? 'Working tree clean.' : 'No unstaged changes.'}
                </div>
              ) : (
                unstagedFiles.map((file) => {
                  const { fileName, dirName } = splitFilePath(file.path);
                  const code = statusBadgeCode(file, false);
                  const confirming = confirmDiscardPath === file.path;

                  return (
                    <div key={`unstaged:${file.path}`} style={{ marginBottom: 2 }}>
                      <div
                        onClick={() => openDiffTab(file.path, { staged: false, checkoutPath: activeCheckoutPath })}
                        title={`View diff: ${file.path}`}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            openDiffTab(file.path, { staged: false, checkoutPath: activeCheckoutPath });
                          }
                        }}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '4px 6px',
                          borderRadius: 5,
                          cursor: 'pointer',
                          minWidth: 0,
                        }}
                      >
                        <span
                          style={{
                            fontFamily: MONO,
                            fontSize: 10,
                            fontWeight: 700,
                            color: statusBadgeColor(code, p),
                            width: 14,
                            textAlign: 'center',
                            flexShrink: 0,
                          }}
                        >
                          {code}
                        </span>
                        <div style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
                          <div
                            style={{
                              fontSize: 12,
                              color: p.text,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {fileName}
                          </div>
                          {dirName && (
                            <div
                              style={{
                                fontSize: 10,
                                color: p.textDim,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {dirName}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          title={`Discard changes in ${file.path}`}
                          aria-label={`Discard changes in ${file.path}`}
                          disabled={busyPath === file.path}
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDiscardPath(confirming ? null : file.path);
                          }}
                          style={{ ...iconBtnStyle, color: confirming ? p.red : p.textMuted }}
                        >
                          <Undo2 size={12} />
                        </button>
                        <button
                          type="button"
                          title={`Stage ${file.path}`}
                          aria-label={`Stage ${file.path}`}
                          disabled={busyPath === file.path}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleStage([file.path]);
                          }}
                          style={iconBtnStyle}
                        >
                          <Plus size={13} />
                        </button>
                      </div>

                      {confirming && (
                        <div
                          style={{
                            margin: '2px 6px 4px 24px',
                            padding: '6px 8px',
                            borderRadius: 6,
                            background: p.redSoft,
                            border: `1px solid ${p.red}`,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 6,
                            fontSize: 11,
                          }}
                        >
                          <span style={{ color: p.red, fontWeight: 500 }}>
                            {file.untracked ? 'Delete untracked file?' : 'Discard changes?'}
                          </span>
                          <div style={{ display: 'flex', gap: 4 }}>
                            <button
                              type="button"
                              onClick={() => void handleDiscard(file.path)}
                              disabled={busyPath === file.path}
                              style={{
                                padding: '2px 7px',
                                borderRadius: 4,
                                border: 'none',
                                background: p.red,
                                color: '#fff',
                                fontSize: 11,
                                fontWeight: 600,
                                cursor: 'pointer',
                              }}
                            >
                              Discard
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDiscardPath(null)}
                              style={{
                                padding: '2px 6px',
                                borderRadius: 4,
                                border: `1px solid ${p.border}`,
                                background: p.surface,
                                color: p.text,
                                fontSize: 11,
                                cursor: 'pointer',
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </section>

        {/* Worktrees */}
        <section style={{ borderBottom: `1px solid ${p.borderSubtle}` }}>
          <div style={{ padding: '6px 8px', userSelect: 'none' }}>
            <button
              type="button"
              onClick={() => toggleSection('worktrees')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                border: 'none',
                background: 'transparent',
                color: p.textMuted,
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: '0.02em',
                textTransform: 'uppercase',
                cursor: 'pointer',
                padding: 0,
              }}
            >
              {openSections.worktrees ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>Worktrees</span>
              <span
                style={{
                  marginLeft: 4,
                  padding: '0 5px',
                  borderRadius: 999,
                  background: p.surface2,
                  color: p.textDim,
                  fontSize: 10,
                }}
              >
                {worktrees.length}
              </span>
            </button>
          </div>

          {openSections.worktrees && (
            <div style={{ padding: '0 6px 8px', display: 'flex', flexDirection: 'column', gap: 4 }}>
              {worktrees.length === 0 ? (
                <div style={{ padding: '4px 6px', color: p.textDim, fontSize: 11 }}>
                  No worktrees found.
                </div>
              ) : (
                worktrees.map((wt) => {
                  const isActive = wt.path === activeCheckoutPath;
                  const confirming = confirmDeleteWt === wt.path;
                  const errForWt = wtDeleteError?.path === wt.path ? wtDeleteError.message : null;
                  return (
                    <div
                      key={wt.path}
                      style={{
                        padding: '6px 8px',
                        borderRadius: 6,
                        background: isActive ? p.surface : 'transparent',
                        border: `1px solid ${isActive ? p.border : 'transparent'}`,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 3,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                        <FolderGit2 size={12} style={{ color: isActive ? p.accent : p.textMuted, flexShrink: 0 }} />
                        <span
                          title={wt.branch || wt.head}
                          style={{
                            fontFamily: MONO,
                            fontSize: 11,
                            fontWeight: 600,
                            color: p.text,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            flex: 1,
                            minWidth: 0,
                          }}
                        >
                          {wt.branch || (wt.detached ? `detached @ ${wt.head.slice(0, 7)}` : wt.head.slice(0, 7))}
                        </span>
                        {wt.isMain && (
                          <span
                            style={{
                              padding: '1px 5px',
                              borderRadius: 4,
                              background: p.blueSoft,
                              color: p.blue,
                              fontSize: 10,
                              fontWeight: 600,
                              flexShrink: 0,
                            }}
                          >
                            main
                          </span>
                        )}
                        {isActive && (
                          <span
                            style={{
                              padding: '1px 5px',
                              borderRadius: 4,
                              background: p.accentSoft,
                              color: p.accent,
                              fontSize: 10,
                              fontWeight: 600,
                              flexShrink: 0,
                            }}
                          >
                            active
                          </span>
                        )}
                        {!wt.isMain && !isActive && (
                          <button
                            type="button"
                            title={`Remove worktree ${wt.path}`}
                            aria-label={`Remove worktree ${wt.path}`}
                            onClick={() => {
                              setWtDeleteError(null);
                              setConfirmDeleteWt(confirming ? null : wt.path);
                            }}
                            style={iconBtnStyle}
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                      <div
                        title={wt.path}
                        style={{
                          fontFamily: MONO,
                          fontSize: 10,
                          color: p.textDim,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {wt.path}
                      </div>

                      {confirming && (
                        <div
                          style={{
                            marginTop: 4,
                            padding: '6px 7px',
                            borderRadius: 5,
                            background: p.redSoft,
                            border: `1px solid ${p.red}`,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 5,
                            fontSize: 11,
                          }}
                        >
                          <div style={{ color: p.red }}>
                            {errForWt || 'Remove this linked Git worktree?'}
                          </div>
                          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              disabled={busyPath === wt.path}
                              onClick={() => void handleDeleteWorktree(wt.path, Boolean(errForWt))}
                              style={{
                                padding: '2px 7px',
                                borderRadius: 4,
                                border: 'none',
                                background: p.red,
                                color: '#fff',
                                fontSize: 11,
                                fontWeight: 600,
                                cursor: 'pointer',
                              }}
                            >
                              {errForWt ? 'Force remove' : 'Remove'}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmDeleteWt(null);
                                setWtDeleteError(null);
                              }}
                              style={{
                                padding: '2px 6px',
                                borderRadius: 4,
                                border: `1px solid ${p.border}`,
                                background: p.surface,
                                color: p.text,
                                fontSize: 11,
                                cursor: 'pointer',
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </section>

        {/* Recent Commits */}
        <section>
          <div style={{ padding: '6px 8px', userSelect: 'none' }}>
            <button
              type="button"
              onClick={() => toggleSection('commits')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                border: 'none',
                background: 'transparent',
                color: p.textMuted,
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: '0.02em',
                textTransform: 'uppercase',
                cursor: 'pointer',
                padding: 0,
              }}
            >
              {openSections.commits ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>Recent Commits</span>
              <span
                style={{
                  marginLeft: 4,
                  padding: '0 5px',
                  borderRadius: 999,
                  background: p.surface2,
                  color: p.textDim,
                  fontSize: 10,
                }}
              >
                {commits.length}
              </span>
            </button>
          </div>

          {openSections.commits && (
            <div style={{ padding: '0 6px 8px', display: 'flex', flexDirection: 'column', gap: 2 }}>
              {commits.length === 0 ? (
                <div style={{ padding: '4px 6px', color: p.textDim, fontSize: 11 }}>
                  No commits on this branch yet.
                </div>
              ) : (
                commits.map((commit) => {
                  const expanded = expandedCommitHash === commit.hash;
                  const diffEntry = commitDiffs[commit.hash];
                  return (
                    <div
                      key={commit.hash}
                      style={{
                        borderRadius: 6,
                        background: expanded ? p.surface : 'transparent',
                        border: `1px solid ${expanded ? p.border : 'transparent'}`,
                      }}
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => void handleToggleCommit(commit)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            void handleToggleCommit(commit);
                          }
                        }}
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          gap: 6,
                          padding: '5px 6px',
                          cursor: 'pointer',
                          minWidth: 0,
                        }}
                      >
                        <GitCommit size={13} style={{ color: p.textDim, marginTop: 2, flexShrink: 0 }} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div
                            title={commit.subject}
                            style={{
                              fontSize: 12,
                              color: p.text,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {commit.subject}
                          </div>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              marginTop: 2,
                              fontSize: 10,
                              color: p.textDim,
                              overflow: 'hidden',
                            }}
                          >
                            <span style={{ fontFamily: MONO, color: p.accent }}>{commit.shortHash}</span>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {commit.author}
                            </span>
                            <span style={{ flexShrink: 0 }}>{formatShortDate(commit.date)}</span>
                          </div>
                        </div>
                        <button
                          type="button"
                          title={`Copy ${commit.shortHash}`}
                          aria-label={`Copy commit hash ${commit.shortHash}`}
                          onClick={(e) => void handleCopyHash(commit.shortHash, e)}
                          style={iconBtnStyle}
                        >
                          {copiedHash === commit.shortHash ? (
                            <Check size={11} style={{ color: p.green }} />
                          ) : (
                            <Copy size={11} />
                          )}
                        </button>
                      </div>

                      {expanded && (
                        <div
                          style={{
                            padding: '6px 8px 8px',
                            borderTop: `1px solid ${p.borderSubtle}`,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 6,
                            fontSize: 11,
                          }}
                        >
                          <div style={{ color: p.text, lineHeight: 1.4, wordBreak: 'break-word' }}>
                            {commit.subject}
                          </div>
                          <div style={{ color: p.textMuted, fontSize: 10, display: 'flex', flexDirection: 'column', gap: 2 }}>
                            <span>
                              {commit.author} {commit.email ? `<${commit.email}>` : ''}
                            </span>
                            <span style={{ fontFamily: MONO, color: p.textDim }}>{commit.hash}</span>
                            {commit.refs && (
                              <span style={{ color: p.blue, fontFamily: MONO }}>{commit.refs}</span>
                            )}
                          </div>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              onClick={() =>
                                openDiffTab('', {
                                  commit: commit.hash,
                                  checkoutPath: activeCheckoutPath,
                                })
                              }
                              style={{
                                padding: '4px 8px',
                                borderRadius: 5,
                                border: `1px solid ${p.border}`,
                                background: p.surface2,
                                color: p.text,
                                fontSize: 11,
                                cursor: 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                              }}
                            >
                              <FileDiff size={11} />
                              Open diff
                            </button>
                            <button
                              type="button"
                              onClick={(e) => void handleCopyHash(commit.shortHash, e)}
                              style={{
                                padding: '4px 8px',
                                borderRadius: 5,
                                border: `1px solid ${p.border}`,
                                background: p.surface2,
                                color: p.text,
                                fontSize: 11,
                                cursor: 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                              }}
                            >
                              <Copy size={11} />
                              Copy {commit.shortHash}
                            </button>
                          </div>

                          {diffEntry === 'loading' && (
                            <div style={{ color: p.textDim, fontSize: 10 }}>Loading commit summary…</div>
                          )}
                          {diffEntry && diffEntry !== 'loading' && diffEntry !== 'error' && diffEntry.unified && (
                            <pre
                              style={{
                                margin: 0,
                                padding: 6,
                                borderRadius: 5,
                                background: p.codeBg,
                                border: `1px solid ${p.borderSubtle}`,
                                fontFamily: MONO,
                                fontSize: 10,
                                maxHeight: 140,
                                overflow: 'auto',
                                whiteSpace: 'pre',
                                color: p.textMuted,
                              }}
                            >
                              {diffEntry.unified.split('\n').slice(0, 40).join('\n')}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
