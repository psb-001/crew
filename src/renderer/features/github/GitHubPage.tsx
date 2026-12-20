import React, { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  CircleDot,
  Copy,
  ExternalLink,
  FileDiff,
  GitBranch,
  GitCommit,
  GitPullRequest,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Send,
  Terminal,
  X,
  XCircle,
} from 'lucide-react';
import type {
  GitHubIssue,
  GitHubPullRequest,
  GitHubStatusResult,
} from '../../../shared/ipc';
import { useCrewStore } from '../../lib/store';

interface Palette {
  bg: string;
  surface: string;
  surface2: string;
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
  purple: string;
  purpleSoft: string;
  codeBg: string;
}

function getPalette(theme: 'dark' | 'light'): Palette {
  return {
    bg: 'var(--bg-canvas)',
    surface: 'var(--bg-surface)',
    surface2: 'var(--bg-elevated)',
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
    purple: theme === 'light' ? 'oklch(0.48 0.16 300)' : 'oklch(0.74 0.15 300)',
    purpleSoft: theme === 'light' ? 'oklch(0.48 0.16 300 / 0.12)' : 'oklch(0.74 0.15 300 / 0.14)',
    codeBg: 'var(--bg-input)',
  };
}

const MONO = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function stateBadge(
  state: string,
  isDraft: boolean | undefined,
  p: Palette
): { label: string; color: string; bg: string } {
  const norm = state.toUpperCase();
  if (isDraft && norm === 'OPEN') {
    return { label: 'Draft', color: p.textMuted, bg: p.surface2 };
  }
  if (norm === 'MERGED') {
    return { label: 'Merged', color: p.purple, bg: p.purpleSoft };
  }
  if (norm === 'CLOSED') {
    return { label: 'Closed', color: p.red, bg: p.redSoft };
  }
  return { label: 'Open', color: p.green, bg: p.greenSoft };
}

function UnifiedDiffViewer({ diff, palette: p }: { diff: string; palette: Palette }): JSX.Element {
  const lines = useMemo(() => diff.split('\n'), [diff]);

  if (!diff.trim()) {
    return (
      <div style={{ padding: 20, color: p.textDim, fontSize: 12 }}>
        No diff lines returned for this pull request.
      </div>
    );
  }

  return (
    <div
      style={{
        borderRadius: 8,
        border: `1px solid ${p.border}`,
        background: p.codeBg,
        overflow: 'auto',
        fontFamily: MONO,
        fontSize: 12,
        lineHeight: 1.5,
      }}
    >
      {lines.map((line, idx) => {
        let bg = 'transparent';
        let color = p.text;
        let fontWeight: number = 400;

        if (line.startsWith('diff --git') || line.startsWith('index ')) {
          bg = p.surface;
          color = p.textMuted;
          fontWeight = 600;
        } else if (line.startsWith('+++') || line.startsWith('---')) {
          bg = p.surface;
          color = p.textMuted;
        } else if (line.startsWith('@@')) {
          bg = p.blueSoft;
          color = p.blue;
          fontWeight = 500;
        } else if (line.startsWith('+')) {
          bg = p.greenSoft;
          color = p.green;
        } else if (line.startsWith('-')) {
          bg = p.redSoft;
          color = p.red;
        }

        return (
          <div
            key={idx}
            style={{
              display: 'flex',
              background: bg,
              color,
              fontWeight,
              padding: '0 10px',
              whiteSpace: 'pre',
              minWidth: 'max-content',
            }}
          >
            <span
              style={{
                width: 40,
                flexShrink: 0,
                userSelect: 'none',
                color: p.textDim,
                opacity: 0.65,
                textAlign: 'right',
                paddingRight: 10,
              }}
            >
              {idx + 1}
            </span>
            <span>{line || ' '}</span>
          </div>
        );
      })}
    </div>
  );
}

export function GitHubPage(): JSX.Element {
  const { activeCheckoutPath, activeProject, gitStatus, prefs, notify } = useCrewStore();
  const p = useMemo(() => getPalette(prefs.theme), [prefs.theme]);

  const [ghStatus, setGhStatus] = useState<GitHubStatusResult | null>(null);
  const [checkingStatus, setCheckingStatus] = useState(false);

  const [mode, setMode] = useState<'prs' | 'issues'>('prs');
  const [stateFilter, setStateFilter] = useState<'open' | 'closed' | 'all'>('open');
  const [searchQuery, setSearchQuery] = useState('');

  const [prs, setPrs] = useState<GitHubPullRequest[]>([]);
  const [issues, setIssues] = useState<GitHubIssue[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedNumber, setSelectedNumber] = useState<number | null>(null);
  const [prDetail, setPrDetail] = useState<GitHubPullRequest | null>(null);
  const [issueDetail, setIssueDetail] = useState<GitHubIssue | null>(null);
  const [prDiff, setPrDiff] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<'conversation' | 'commits' | 'diff'>('conversation');
  const [detailLoading, setDetailLoading] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [commentText, setCommentText] = useState('');
  const [commenting, setCommenting] = useState(false);

  const [createPrOpen, setCreatePrOpen] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [prBase, setPrBase] = useState(activeProject?.defaultBranch || 'main');
  const [prDraft, setPrDraft] = useState(false);
  const [branchInfo, setBranchInfo] = useState<{ current: string; local: string[]; remote: string[] } | null>(null);
  const [creatingPr, setCreatingPr] = useState(false);
  const [createPrError, setCreatePrError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  const detailReqRef = useRef(0);

  const isConnected = Boolean(
    activeCheckoutPath && ghStatus?.ghInstalled && ghStatus?.authenticated && ghStatus?.repo
  );

  const checkStatus = useCallback(async () => {
    if (!activeCheckoutPath) {
      setGhStatus(null);
      return;
    }
    setCheckingStatus(true);
    try {
      const res = await window.crew.githubStatus(activeCheckoutPath);
      setGhStatus(res);
    } catch (err) {
      setGhStatus({
        ghInstalled: false,
        authenticated: false,
        error: err instanceof Error ? err.message : 'Unable to probe GitHub CLI.',
      });
    } finally {
      setCheckingStatus(false);
    }
  }, [activeCheckoutPath]);

  useEffect(() => {
    void checkStatus();
  }, [checkStatus]);

  const loadList = useCallback(async () => {
    if (!activeCheckoutPath || !isConnected) return;
    setListLoading(true);
    setListError(null);
    try {
      if (mode === 'prs') {
        const res = await window.crew.githubPrList(activeCheckoutPath, stateFilter);
        if (!res.ok) {
          setListError(res.error || 'Failed to list pull requests.');
          setPrs([]);
        } else {
          setPrs(res.items);
        }
      } else {
        const res = await window.crew.githubIssueList(activeCheckoutPath, stateFilter);
        if (!res.ok) {
          setListError(res.error || 'Failed to list issues.');
          setIssues([]);
        } else {
          setIssues(res.items);
        }
      }
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'GitHub CLI request failed.');
    } finally {
      setListLoading(false);
    }
  }, [activeCheckoutPath, isConnected, mode, stateFilter]);

  useEffect(() => {
    if (isConnected) {
      void loadList();
    }
  }, [isConnected, loadList]);

  const loadSelectedDetail = useCallback(
    async (num: number, kind: 'prs' | 'issues') => {
      if (!activeCheckoutPath) return;
      const reqId = ++detailReqRef.current;
      setDetailLoading(true);
      setDetailError(null);
      setPrDiff(null);

      try {
        if (kind === 'prs') {
          const res = await window.crew.githubPrView(activeCheckoutPath, num);
          if (reqId !== detailReqRef.current) return;
          if (!res.ok || !res.item) {
            setDetailError(res.error || `Failed to load PR #${num}.`);
            setPrDetail(null);
          } else {
            setPrDetail(res.item);
            setIssueDetail(null);
          }
        } else {
          const res = await window.crew.githubIssueView(activeCheckoutPath, num);
          if (reqId !== detailReqRef.current) return;
          if (!res.ok || !res.item) {
            setDetailError(res.error || `Failed to load issue #${num}.`);
            setIssueDetail(null);
          } else {
            setIssueDetail(res.item);
            setPrDetail(null);
          }
        }
      } catch (err) {
        if (reqId !== detailReqRef.current) return;
        setDetailError(err instanceof Error ? err.message : 'Failed to load item details.');
      } finally {
        if (reqId === detailReqRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [activeCheckoutPath]
  );

  const loadPrDiff = useCallback(
    async (num: number) => {
      if (!activeCheckoutPath) return;
      setDiffLoading(true);
      try {
        const res = await window.crew.githubPrDiff(activeCheckoutPath, num);
        if (res.ok) {
          setPrDiff(res.diff ?? '');
        } else {
          setDetailError(res.error || 'Failed to load PR diff.');
        }
      } catch (err) {
        setDetailError(err instanceof Error ? err.message : 'Failed to load PR diff.');
      } finally {
        setDiffLoading(false);
      }
    },
    [activeCheckoutPath]
  );

  useEffect(() => {
    if (mode === 'prs' && detailTab === 'diff' && selectedNumber !== null && prDiff === null && !diffLoading) {
      void loadPrDiff(selectedNumber);
    }
  }, [mode, detailTab, selectedNumber, prDiff, diffLoading, loadPrDiff]);

  useEffect(() => {
    if (!createPrOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCreatePrOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [createPrOpen]);

  const openCreatePrModal = async () => {
    setCreatePrError(null);
    setPrTitle('');
    setPrBody('');
    setPrDraft(false);
    setPrBase(activeProject?.defaultBranch || 'main');
    setCreatePrOpen(true);
    if (activeCheckoutPath) {
      try {
        const branches = await window.crew.gitBranches(activeCheckoutPath);
        setBranchInfo(branches);
      } catch {
        setBranchInfo(null);
      }
    }
  };

  const handleCreatePr = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeCheckoutPath || !prTitle.trim() || creatingPr) return;
    setCreatingPr(true);
    setCreatePrError(null);
    try {
      const res = await window.crew.githubPrCreate(activeCheckoutPath, {
        title: prTitle.trim(),
        body: prBody.trim(),
        base: prBase.trim() || undefined,
        draft: prDraft,
      });
      if (!res.ok) {
        setCreatePrError(res.error || 'Failed to create pull request.');
      } else {
        setCreatePrOpen(false);
        notify('success', res.url ? `Pull request created: ${res.url}` : 'Pull request created');
        setMode('prs');
        setStateFilter('open');
        await loadList();
      }
    } catch (err) {
      setCreatePrError(err instanceof Error ? err.message : 'Failed to create pull request.');
    } finally {
      setCreatingPr(false);
    }
  };

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeCheckoutPath || selectedNumber === null || !commentText.trim() || commenting) return;
    setCommenting(true);
    try {
      const res =
        mode === 'prs'
          ? await window.crew.githubPrComment(activeCheckoutPath, selectedNumber, commentText.trim())
          : await window.crew.githubIssueComment(activeCheckoutPath, selectedNumber, commentText.trim());
      if (!res.ok) {
        notify('error', res.error || 'Failed to post comment.');
      } else {
        setCommentText('');
        notify('success', 'Comment posted to GitHub');
        await loadSelectedDetail(selectedNumber, mode);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to post comment.');
    } finally {
      setCommenting(false);
    }
  };

  const handleCopyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(cmd);
      notify('info', `Copied "${cmd}"`);
      window.setTimeout(() => setCopiedCmd((cur) => (cur === cmd ? null : cur)), 1500);
    } catch {
      notify('error', 'Failed to copy command');
    }
  };

  const filteredPrs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return prs;
    return prs.filter(
      (pr) =>
        `#${pr.number}`.includes(q) ||
        pr.title.toLowerCase().includes(q) ||
        pr.author.toLowerCase().includes(q) ||
        pr.headRefName.toLowerCase().includes(q)
    );
  }, [prs, searchQuery]);

  const filteredIssues = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return issues;
    return issues.filter(
      (iss) =>
        `#${iss.number}`.includes(q) ||
        iss.title.toLowerCase().includes(q) ||
        iss.author.toLowerCase().includes(q) ||
        iss.labels.some((l) => l.toLowerCase().includes(q))
    );
  }, [issues, searchQuery]);

  if (!activeCheckoutPath) {
    return (
      <div
        style={{
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
          color: p.textMuted,
          background: p.bg,
        }}
      >
        <div style={{ textAlign: 'center', maxWidth: 420 }}>
          <GitPullRequest size={28} style={{ color: p.textDim, marginBottom: 10 }} />
          <div style={{ fontSize: 15, fontWeight: 600, color: p.text, marginBottom: 6 }}>
            No active repository checkout
          </div>
          <div style={{ fontSize: 13, lineHeight: 1.5 }}>
            Open a local Git project to browse real Pull Requests and Issues via the GitHub CLI.
          </div>
        </div>
      </div>
    );
  }

  if (!isConnected) {
    return (
      <div
        style={{
          height: '100%',
          overflowY: 'auto',
          padding: 28,
          background: p.bg,
          color: p.text,
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'center',
        }}
      >
        <div
          style={{
            width: '100%',
            maxWidth: 560,
            marginTop: 24,
            borderRadius: 12,
            border: `1px solid ${p.border}`,
            background: p.surface,
            padding: 22,
            display: 'flex',
            flexDirection: 'column',
            gap: 16,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 9,
                  background: p.amberSoft,
                  color: p.amber,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <AlertTriangle size={18} />
              </div>
              <div>
                <div style={{ fontSize: 15, fontWeight: 600 }}>GitHub CLI setup required</div>
                <div style={{ fontSize: 12, color: p.textMuted }}>
                  Crew reads live PRs and Issues directly through <code style={{ fontFamily: MONO }}>gh</code>.
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => void checkStatus()}
              disabled={checkingStatus}
              style={{
                padding: '6px 12px',
                borderRadius: 7,
                border: `1px solid ${p.border}`,
                background: p.surface2,
                color: p.text,
                fontSize: 12,
                fontWeight: 600,
                cursor: checkingStatus ? 'wait' : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <RefreshCw size={13} />
              {checkingStatus ? 'Checking…' : 'Recheck'}
            </button>
          </div>

          {/* Diagnostic Checklist */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {[
              {
                label: 'GitHub CLI (gh) installed',
                ok: Boolean(ghStatus?.ghInstalled),
                hint: 'Install with Homebrew (brew install gh) or from cli.github.com.',
                cmd: 'brew install gh',
              },
              {
                label: 'GitHub CLI authenticated',
                ok: Boolean(ghStatus?.authenticated),
                hint: ghStatus?.login
                  ? `Signed in as @${ghStatus.login}`
                  : 'Run the command below in your terminal to authenticate.',
                cmd: 'gh auth login',
              },
              {
                label: 'GitHub remote configured for this repository',
                ok: Boolean(ghStatus?.repo),
                hint: ghStatus?.repo
                  ? `Connected to ${ghStatus.repo}`
                  : 'Add a GitHub origin remote to this checkout to load PRs and Issues.',
                cmd: 'git remote -v',
              },
            ].map((row) => (
              <div
                key={row.label}
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: `1px solid ${p.borderSubtle}`,
                  background: p.bg,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {row.ok ? (
                    <CheckCircle2 size={15} style={{ color: p.green, flexShrink: 0 }} />
                  ) : (
                    <XCircle size={15} style={{ color: p.red, flexShrink: 0 }} />
                  )}
                  <span style={{ fontSize: 13, fontWeight: 600 }}>{row.label}</span>
                </div>
                <div style={{ fontSize: 12, color: p.textMuted, paddingLeft: 23 }}>{row.hint}</div>
                {!row.ok && (
                  <div
                    style={{
                      marginLeft: 23,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '6px 10px',
                      borderRadius: 6,
                      background: p.codeBg,
                      border: `1px solid ${p.borderSubtle}`,
                    }}
                  >
                    <code style={{ fontFamily: MONO, fontSize: 12, color: p.text }}>
                      <Terminal size={12} style={{ verticalAlign: '-2px', marginRight: 6, color: p.textDim }} />
                      {row.cmd}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopyCommand(row.cmd)}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: p.textMuted,
                        fontSize: 11,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                      }}
                    >
                      {copiedCmd === row.cmd ? <Check size={12} style={{ color: p.green }} /> : <Copy size={12} />}
                      {copiedCmd === row.cmd ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>

          {ghStatus?.error && (
            <div
              style={{
                padding: '8px 10px',
                borderRadius: 6,
                background: p.redSoft,
                border: `1px solid ${p.red}`,
                color: p.red,
                fontFamily: MONO,
                fontSize: 11,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {ghStatus.error}
            </div>
          )}

          <div style={{ fontSize: 11, color: p.textDim }}>
            Checkout inspected: <code style={{ fontFamily: MONO }}>{activeCheckoutPath}</code>
          </div>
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
        background: p.bg,
        color: p.text,
        overflow: 'hidden',
      }}
    >
      {/* Top Header */}
      <header
        style={{
          padding: '10px 16px',
          borderBottom: `1px solid ${p.border}`,
          background: p.surface,
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 10,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <GitPullRequest size={16} style={{ color: p.accent, flexShrink: 0 }} />
          <span style={{ fontWeight: 600, fontSize: 13, fontFamily: MONO }}>{ghStatus?.repo}</span>
          {ghStatus?.login && (
            <span
              style={{
                padding: '2px 7px',
                borderRadius: 999,
                background: p.surface2,
                border: `1px solid ${p.borderSubtle}`,
                fontSize: 11,
                color: p.textMuted,
              }}
            >
              @{ghStatus.login}
            </span>
          )}
        </div>

        {/* Mode Tabs */}
        <div
          style={{
            display: 'inline-flex',
            padding: 2,
            borderRadius: 7,
            background: p.bg,
            border: `1px solid ${p.border}`,
          }}
        >
          {(
            [
              { id: 'prs', label: 'Pull Requests', icon: GitPullRequest },
              { id: 'issues', label: 'Issues', icon: CircleDot },
            ] as const
          ).map((tab) => {
            const active = mode === tab.id;
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setMode(tab.id);
                  setSelectedNumber(null);
                  setPrDetail(null);
                  setIssueDetail(null);
                  setPrDiff(null);
                  setDetailTab('conversation');
                }}
                style={{
                  padding: '4px 10px',
                  borderRadius: 5,
                  border: 'none',
                  background: active ? p.surface2 : 'transparent',
                  color: active ? p.text : p.textMuted,
                  fontSize: 12,
                  fontWeight: active ? 600 : 500,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                }}
              >
                <Icon size={13} />
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* State Filter Pills */}
        <div style={{ display: 'inline-flex', gap: 4 }}>
          {(['open', 'closed', 'all'] as const).map((st) => {
            const active = stateFilter === st;
            return (
              <button
                key={st}
                type="button"
                onClick={() => {
                  setStateFilter(st);
                  setSelectedNumber(null);
                  setPrDetail(null);
                  setIssueDetail(null);
                }}
                style={{
                  padding: '4px 9px',
                  borderRadius: 999,
                  border: `1px solid ${active ? p.accentBorder : p.border}`,
                  background: active ? p.accentSoft : 'transparent',
                  color: active ? p.accent : p.textMuted,
                  fontSize: 11,
                  fontWeight: 600,
                  textTransform: 'capitalize',
                  cursor: 'pointer',
                }}
              >
                {st}
              </button>
            );
          })}
        </div>

        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            type="button"
            onClick={() => {
              void loadList();
              if (selectedNumber !== null) {
                void loadSelectedDetail(selectedNumber, mode);
              }
            }}
            disabled={listLoading}
            style={{
              padding: '5px 10px',
              borderRadius: 7,
              border: `1px solid ${p.border}`,
              background: p.surface2,
              color: p.text,
              fontSize: 12,
              cursor: listLoading ? 'wait' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <RefreshCw size={13} />
            Refresh
          </button>

          <button
            type="button"
            onClick={() => void openCreatePrModal()}
            style={{
              padding: '5px 11px',
              borderRadius: 7,
              border: 'none',
              background: p.accentSolid,
              color: p.accentText,
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <Plus size={14} />
            New Pull Request
          </button>
        </div>
      </header>

      {/* Master-Detail Split */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', overflow: 'hidden' }}>
        {/* Left List */}
        <aside
          style={{
            width: '36%',
            minWidth: 240,
            maxWidth: 380,
            borderRight: `1px solid ${p.border}`,
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
            background: p.bg,
          }}
        >
          <div style={{ padding: 10, borderBottom: `1px solid ${p.borderSubtle}` }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '5px 9px',
                borderRadius: 7,
                border: `1px solid ${p.border}`,
                background: p.surface,
              }}
            >
              <Search size={13} style={{ color: p.textDim, flexShrink: 0 }} />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={mode === 'prs' ? 'Filter pull requests…' : 'Filter issues…'}
                aria-label="Filter GitHub items"
                style={{
                  flex: 1,
                  minWidth: 0,
                  border: 'none',
                  outline: 'none',
                  background: 'transparent',
                  color: p.text,
                  fontSize: 12,
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear filter"
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: p.textDim,
                    cursor: 'pointer',
                    padding: 0,
                    display: 'flex',
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>

          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
            {listError && (
              <div
                style={{
                  padding: 10,
                  borderRadius: 8,
                  background: p.redSoft,
                  border: `1px solid ${p.red}`,
                  color: p.red,
                  fontSize: 12,
                  lineHeight: 1.4,
                }}
              >
                {listError}
              </div>
            )}

            {listLoading ? (
              <div style={{ padding: 16, color: p.textDim, fontSize: 12 }}>
                Loading {mode === 'prs' ? 'pull requests' : 'issues'}…
              </div>
            ) : mode === 'prs' ? (
              filteredPrs.length === 0 ? (
                <div style={{ padding: 20, textAlign: 'center', color: p.textDim, fontSize: 12 }}>
                  No {stateFilter === 'all' ? '' : `${stateFilter} `}pull requests found.
                </div>
              ) : (
                filteredPrs.map((pr) => {
                  const active = selectedNumber === pr.number;
                  const badge = stateBadge(pr.state, pr.isDraft, p);
                  return (
                    <button
                      key={pr.number}
                      type="button"
                      onClick={() => {
                        setSelectedNumber(pr.number);
                        setDetailTab('conversation');
                        void loadSelectedDetail(pr.number, 'prs');
                      }}
                      style={{
                        textAlign: 'left',
                        padding: '10px 10px',
                        borderRadius: 8,
                        border: `1px solid ${active ? p.accentBorder : 'transparent'}`,
                        background: active ? p.surface : 'transparent',
                        color: p.text,
                        cursor: 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontFamily: MONO, fontSize: 11, color: p.textDim }}>#{pr.number}</span>
                        <span
                          style={{
                            padding: '1px 6px',
                            borderRadius: 999,
                            background: badge.bg,
                            color: badge.color,
                            fontSize: 10,
                            fontWeight: 600,
                          }}
                        >
                          {badge.label}
                        </span>
                        <span style={{ marginLeft: 'auto', fontSize: 10, color: p.textDim }}>
                          {formatRelativeTime(pr.updatedAt)}
                        </span>
                      </div>
                      <div style={{ fontSize: 13, fontWeight: 600, lineHeight: 1.35 }}>{pr.title}</div>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 11,
                          color: p.textMuted,
                          flexWrap: 'wrap',
                        }}
                      >
                        <span>@{pr.author}</span>
                        <span style={{ fontFamily: MONO, fontSize: 10, color: p.textDim }}>
                          {pr.headRefName} → {pr.baseRefName}
                        </span>
                      </div>
                    </button>
                  );
                })
              )
            ) : filteredIssues.length === 0 ? (
              <div style={{ padding: 20, textAlign: 'center', color: p.textDim, fontSize: 12 }}>
                No {stateFilter === 'all' ? '' : `${stateFilter} `}issues found.
              </div>
            ) : (
              filteredIssues.map((issue) => {
                const active = selectedNumber === issue.number;
                const badge = stateBadge(issue.state, false, p);
                return (
                  <button
                    key={issue.number}
                    type="button"
                    onClick={() => {
                      setSelectedNumber(issue.number);
                      void loadSelectedDetail(issue.number, 'issues');
                    }}
                    style={{
                      textAlign: 'left',
                      padding: '10px 10px',
                      borderRadius: 8,
                      border: `1px solid ${active ? p.accentBorder : 'transparent'}`,
                      background: active ? p.surface : 'transparent',
                      color: p.text,
                      cursor: 'pointer',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 5,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span style={{ fontFamily: MONO, fontSize: 11, color: p.textDim }}>#{issue.number}</span>
                      <span
                        style={{
                          padding: '1px 6px',
                          borderRadius: 999,
                          background: badge.bg,
                          color: badge.color,
                          fontSize: 10,
                          fontWeight: 600,
                        }}
                      >
                        {badge.label}
                      </span>
                      <span style={{ marginLeft: 'auto', fontSize: 10, color: p.textDim }}>
                        {formatRelativeTime(issue.updatedAt)}
                      </span>
                    </div>
                    <div style={{ fontSize: 13, fontWeight: 600, lineHeight: 1.35 }}>{issue.title}</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', fontSize: 11, color: p.textMuted }}>
                      <span>@{issue.author}</span>
                      {issue.labels.map((label) => (
                        <span
                          key={label}
                          style={{
                            padding: '1px 6px',
                            borderRadius: 999,
                            background: p.surface2,
                            border: `1px solid ${p.borderSubtle}`,
                            fontSize: 10,
                          }}
                        >
                          {label}
                        </span>
                      ))}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Right Detail Pane */}
        <main style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {selectedNumber === null ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: p.textDim,
                fontSize: 13,
                padding: 24,
              }}
            >
              Select a {mode === 'prs' ? 'pull request' : 'GitHub issue'} from the list to inspect details.
            </div>
          ) : detailLoading ? (
            <div style={{ padding: 24, color: p.textMuted, fontSize: 13 }}>
              Loading #{selectedNumber}…
            </div>
          ) : detailError && !prDetail && !issueDetail ? (
            <div style={{ padding: 24 }}>
              <div
                style={{
                  padding: 12,
                  borderRadius: 8,
                  background: p.redSoft,
                  border: `1px solid ${p.red}`,
                  color: p.red,
                  fontSize: 12,
                }}
              >
                {detailError}
              </div>
            </div>
          ) : mode === 'prs' && prDetail ? (
            <>
              {/* PR Header */}
              <div
                style={{
                  padding: '14px 18px 10px',
                  borderBottom: `1px solid ${p.border}`,
                  background: p.surface,
                  flexShrink: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span style={{ fontFamily: MONO, fontSize: 13, color: p.textDim }}>#{prDetail.number}</span>
                      {(() => {
                        const b = stateBadge(prDetail.state, prDetail.isDraft, p);
                        return (
                          <span
                            style={{
                              padding: '2px 8px',
                              borderRadius: 999,
                              background: b.bg,
                              color: b.color,
                              fontSize: 11,
                              fontWeight: 600,
                            }}
                          >
                            {b.label}
                          </span>
                        );
                      })()}
                      {prDetail.mergeable && (
                        <span
                          style={{
                            padding: '2px 7px',
                            borderRadius: 999,
                            background: p.surface2,
                            border: `1px solid ${p.borderSubtle}`,
                            fontSize: 10,
                            color: p.textMuted,
                          }}
                        >
                          {prDetail.mergeable}
                        </span>
                      )}
                    </div>
                    <h2 style={{ margin: '6px 0 4px', fontSize: 16, fontWeight: 650, lineHeight: 1.3 }}>
                      {prDetail.title}
                    </h2>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12, color: p.textMuted }}>
                      <span>by @{prDetail.author}</span>
                      <span style={{ fontFamily: MONO, fontSize: 11 }}>
                        <GitBranch size={11} style={{ verticalAlign: '-1px', marginRight: 3 }} />
                        {prDetail.headRefName} → {prDetail.baseRefName}
                      </span>
                      {typeof prDetail.additions === 'number' && typeof prDetail.deletions === 'number' && (
                        <span style={{ fontFamily: MONO, fontSize: 11 }}>
                          <span style={{ color: p.green }}>+{prDetail.additions}</span>{' '}
                          <span style={{ color: p.red }}>-{prDetail.deletions}</span>
                          {typeof prDetail.changedFiles === 'number' ? ` · ${prDetail.changedFiles} files` : ''}
                        </span>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => void window.crew.openExternal(prDetail.url)}
                    style={{
                      padding: '6px 11px',
                      borderRadius: 7,
                      border: `1px solid ${p.border}`,
                      background: p.surface2,
                      color: p.text,
                      fontSize: 12,
                      fontWeight: 500,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      flexShrink: 0,
                    }}
                  >
                    <ExternalLink size={13} />
                    Open on GitHub
                  </button>
                </div>

                {/* PR Sub-tabs */}
                <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                  {(
                    [
                      {
                        id: 'conversation',
                        label: `Conversation (${prDetail.comments?.length ?? 0})`,
                        icon: MessageSquare,
                      },
                      {
                        id: 'commits',
                        label: `Commits (${prDetail.commits?.length ?? 0})`,
                        icon: GitCommit,
                      },
                      { id: 'diff', label: 'Diff', icon: FileDiff },
                    ] as const
                  ).map((t) => {
                    const active = detailTab === t.id;
                    const Icon = t.icon;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => setDetailTab(t.id)}
                        style={{
                          padding: '5px 10px',
                          borderRadius: 6,
                          border: `1px solid ${active ? p.accentBorder : 'transparent'}`,
                          background: active ? p.accentSoft : 'transparent',
                          color: active ? p.accent : p.textMuted,
                          fontSize: 12,
                          fontWeight: active ? 600 : 500,
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                        }}
                      >
                        <Icon size={13} />
                        {t.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* PR Tab Body */}
              <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 18 }}>
                {detailTab === 'conversation' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 820 }}>
                    <div
                      style={{
                        padding: 14,
                        borderRadius: 9,
                        border: `1px solid ${p.border}`,
                        background: p.surface,
                      }}
                    >
                      <div style={{ fontSize: 11, color: p.textDim, marginBottom: 8 }}>
                        Description · updated {formatRelativeTime(prDetail.updatedAt)}
                      </div>
                      <div style={{ fontSize: 13, lineHeight: 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                        {prDetail.body?.trim() ? prDetail.body : <span style={{ color: p.textDim }}>No description provided.</span>}
                      </div>
                    </div>

                    {(prDetail.comments ?? []).map((c, i) => (
                      <div
                        key={i}
                        style={{
                          padding: 12,
                          borderRadius: 9,
                          border: `1px solid ${p.borderSubtle}`,
                          background: p.surface,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, fontSize: 12 }}>
                          <span style={{ fontWeight: 600 }}>@{c.author}</span>
                          <span style={{ color: p.textDim, fontSize: 11 }}>{formatRelativeTime(c.createdAt)}</span>
                        </div>
                        <div style={{ fontSize: 13, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                          {c.body}
                        </div>
                      </div>
                    ))}

                    <form
                      onSubmit={(e) => void handleAddComment(e)}
                      style={{
                        padding: 12,
                        borderRadius: 9,
                        border: `1px solid ${p.border}`,
                        background: p.surface,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                      }}
                    >
                      <label style={{ fontSize: 12, fontWeight: 600 }}>Add a comment</label>
                      <textarea
                        value={commentText}
                        onChange={(e) => setCommentText(e.target.value)}
                        rows={3}
                        placeholder="Write a comment to post on GitHub…"
                        style={{
                          width: '100%',
                          boxSizing: 'border-box',
                          padding: 9,
                          borderRadius: 7,
                          border: `1px solid ${p.border}`,
                          background: p.bg,
                          color: p.text,
                          fontSize: 13,
                          fontFamily: 'inherit',
                          resize: 'vertical',
                        }}
                      />
                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <button
                          type="submit"
                          disabled={!commentText.trim() || commenting}
                          style={{
                            padding: '6px 12px',
                            borderRadius: 7,
                            border: 'none',
                            background: commentText.trim() && !commenting ? p.accentSolid : p.surface2,
                            color: commentText.trim() && !commenting ? p.accentText : p.textDim,
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: commentText.trim() && !commenting ? 'pointer' : 'not-allowed',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                          }}
                        >
                          <Send size={12} />
                          {commenting ? 'Posting…' : 'Comment'}
                        </button>
                      </div>
                    </form>
                  </div>
                )}

                {detailTab === 'commits' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxWidth: 820 }}>
                    {(prDetail.commits ?? []).length === 0 ? (
                      <div style={{ color: p.textDim, fontSize: 12 }}>No commits listed for this pull request.</div>
                    ) : (
                      (prDetail.commits ?? []).map((c) => (
                        <div
                          key={c.oid}
                          style={{
                            padding: '10px 12px',
                            borderRadius: 8,
                            border: `1px solid ${p.borderSubtle}`,
                            background: p.surface,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 10,
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 13, fontWeight: 500 }}>{c.messageHeadline}</div>
                            {c.authors.length > 0 && (
                              <div style={{ fontSize: 11, color: p.textMuted, marginTop: 2 }}>
                                {c.authors.join(', ')}
                              </div>
                            )}
                          </div>
                          <code style={{ fontFamily: MONO, fontSize: 11, color: p.accent, flexShrink: 0 }}>
                            {c.oid.slice(0, 7)}
                          </code>
                        </div>
                      ))
                    )}
                  </div>
                )}

                {detailTab === 'diff' && (
                  <div>
                    {diffLoading ? (
                      <div style={{ color: p.textMuted, fontSize: 12 }}>Loading unified diff…</div>
                    ) : (
                      <UnifiedDiffViewer diff={prDiff ?? ''} palette={p} />
                    )}
                  </div>
                )}
              </div>
            </>
          ) : mode === 'issues' && issueDetail ? (
            <>
              <div
                style={{
                  padding: '14px 18px',
                  borderBottom: `1px solid ${p.border}`,
                  background: p.surface,
                  display: 'flex',
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  gap: 12,
                  flexShrink: 0,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontFamily: MONO, fontSize: 13, color: p.textDim }}>#{issueDetail.number}</span>
                    {(() => {
                      const b = stateBadge(issueDetail.state, false, p);
                      return (
                        <span
                          style={{
                            padding: '2px 8px',
                            borderRadius: 999,
                            background: b.bg,
                            color: b.color,
                            fontSize: 11,
                            fontWeight: 600,
                          }}
                        >
                          {b.label}
                        </span>
                      );
                    })()}
                    {issueDetail.labels.map((label) => (
                      <span
                        key={label}
                        style={{
                          padding: '2px 7px',
                          borderRadius: 999,
                          background: p.surface2,
                          border: `1px solid ${p.borderSubtle}`,
                          fontSize: 11,
                          color: p.textMuted,
                        }}
                      >
                        {label}
                      </span>
                    ))}
                  </div>
                  <h2 style={{ margin: '6px 0 4px', fontSize: 16, fontWeight: 650, lineHeight: 1.3 }}>
                    {issueDetail.title}
                  </h2>
                  <div style={{ fontSize: 12, color: p.textMuted }}>
                    Opened by @{issueDetail.author} · updated {formatRelativeTime(issueDetail.updatedAt)}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => void window.crew.openExternal(issueDetail.url)}
                  style={{
                    padding: '6px 11px',
                    borderRadius: 7,
                    border: `1px solid ${p.border}`,
                    background: p.surface2,
                    color: p.text,
                    fontSize: 12,
                    fontWeight: 500,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    flexShrink: 0,
                  }}
                >
                  <ExternalLink size={13} />
                  Open on GitHub
                </button>
              </div>

              <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 18 }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 820 }}>
                  <div
                    style={{
                      padding: 14,
                      borderRadius: 9,
                      border: `1px solid ${p.border}`,
                      background: p.surface,
                      fontSize: 13,
                      lineHeight: 1.55,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {issueDetail.body?.trim() ? (
                      issueDetail.body
                    ) : (
                      <span style={{ color: p.textDim }}>No description provided.</span>
                    )}
                  </div>

                  {(issueDetail.comments ?? []).map((c, i) => (
                    <div
                      key={i}
                      style={{
                        padding: 12,
                        borderRadius: 9,
                        border: `1px solid ${p.borderSubtle}`,
                        background: p.surface,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, fontSize: 12 }}>
                        <span style={{ fontWeight: 600 }}>@{c.author}</span>
                        <span style={{ color: p.textDim, fontSize: 11 }}>{formatRelativeTime(c.createdAt)}</span>
                      </div>
                      <div style={{ fontSize: 13, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                        {c.body}
                      </div>
                    </div>
                  ))}

                  <form
                    onSubmit={(e) => void handleAddComment(e)}
                    style={{
                      padding: 12,
                      borderRadius: 9,
                      border: `1px solid ${p.border}`,
                      background: p.surface,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <label style={{ fontSize: 12, fontWeight: 600 }}>Add a comment</label>
                    <textarea
                      value={commentText}
                      onChange={(e) => setCommentText(e.target.value)}
                      rows={3}
                      placeholder="Write a comment to post on this GitHub issue…"
                      style={{
                        width: '100%',
                        boxSizing: 'border-box',
                        padding: 9,
                        borderRadius: 7,
                        border: `1px solid ${p.border}`,
                        background: p.bg,
                        color: p.text,
                        fontSize: 13,
                        fontFamily: 'inherit',
                        resize: 'vertical',
                      }}
                    />
                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <button
                        type="submit"
                        disabled={!commentText.trim() || commenting}
                        style={{
                          padding: '6px 12px',
                          borderRadius: 7,
                          border: 'none',
                          background: commentText.trim() && !commenting ? p.accent : p.surface2,
                          color: commentText.trim() && !commenting ? p.accentText : p.textDim,
                          fontSize: 12,
                          fontWeight: 600,
                          cursor: commentText.trim() && !commenting ? 'pointer' : 'not-allowed',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                        }}
                      >
                        <Send size={12} />
                        {commenting ? 'Posting…' : 'Comment'}
                      </button>
                    </div>
                  </form>
                </div>
              </div>
            </>
          ) : null}
        </main>
      </div>

      {/* Create Pull Request Modal */}
      {createPrOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="New Pull Request"
          onClick={() => setCreatePrOpen(false)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.55)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 20,
            zIndex: 1000,
          }}
        >
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleCreatePr(e)}
            style={{
              width: '100%',
              maxWidth: 520,
              borderRadius: 12,
              border: `1px solid ${p.border}`,
              background: p.surface,
              color: p.text,
              padding: 20,
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
              boxShadow: '0 20px 50px rgba(0,0,0,0.45)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ fontSize: 15, fontWeight: 650, display: 'flex', alignItems: 'center', gap: 8 }}>
                <GitPullRequest size={16} style={{ color: p.accent }} />
                New Pull Request
              </div>
              <button
                type="button"
                onClick={() => setCreatePrOpen(false)}
                aria-label="Close modal"
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: p.textMuted,
                  cursor: 'pointer',
                  padding: 4,
                  display: 'flex',
                }}
              >
                <X size={16} />
              </button>
            </div>

            <div
              style={{
                padding: '8px 10px',
                borderRadius: 7,
                background: p.bg,
                border: `1px solid ${p.borderSubtle}`,
                fontSize: 12,
                color: p.textMuted,
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <span>From branch:</span>
              <code style={{ fontFamily: MONO, color: p.accent, fontWeight: 600 }}>
                {branchInfo?.current || gitStatus?.branch || 'current branch'}
              </code>
              <span>→</span>
              <input
                value={prBase}
                onChange={(e) => setPrBase(e.target.value)}
                list="crew-gh-base-branches"
                placeholder="base branch"
                aria-label="Base branch"
                style={{
                  width: 140,
                  padding: '3px 7px',
                  borderRadius: 5,
                  border: `1px solid ${p.border}`,
                  background: p.surface,
                  color: p.text,
                  fontFamily: MONO,
                  fontSize: 12,
                }}
              />
              {branchInfo && (
                <datalist id="crew-gh-base-branches">
                  {Array.from(new Set([...branchInfo.local, ...branchInfo.remote])).map((b) => (
                    <option key={b} value={b.replace(/^origin\//, '')} />
                  ))}
                </datalist>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <label style={{ fontSize: 12, fontWeight: 600 }}>Title</label>
              <input
                required
                autoFocus
                value={prTitle}
                onChange={(e) => setPrTitle(e.target.value)}
                placeholder="Concise summary of your changes"
                style={{
                  padding: '8px 10px',
                  borderRadius: 7,
                  border: `1px solid ${p.border}`,
                  background: p.bg,
                  color: p.text,
                  fontSize: 13,
                }}
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <label style={{ fontSize: 12, fontWeight: 600 }}>Description</label>
              <textarea
                value={prBody}
                onChange={(e) => setPrBody(e.target.value)}
                rows={5}
                placeholder="Explain what changed and how it was verified…"
                style={{
                  padding: '8px 10px',
                  borderRadius: 7,
                  border: `1px solid ${p.border}`,
                  background: p.bg,
                  color: p.text,
                  fontSize: 13,
                  fontFamily: 'inherit',
                  resize: 'vertical',
                }}
              />
            </div>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={prDraft}
                onChange={(e) => setPrDraft(e.target.checked)}
              />
              Create as draft pull request
            </label>

            {createPrError && (
              <div
                role="alert"
                style={{
                  padding: '8px 10px',
                  borderRadius: 7,
                  background: p.redSoft,
                  border: `1px solid ${p.red}`,
                  color: p.red,
                  fontSize: 12,
                }}
              >
                {createPrError}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                onClick={() => setCreatePrOpen(false)}
                style={{
                  padding: '7px 12px',
                  borderRadius: 7,
                  border: `1px solid ${p.border}`,
                  background: 'transparent',
                  color: p.text,
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!prTitle.trim() || creatingPr}
                style={{
                  padding: '7px 14px',
                  borderRadius: 7,
                  border: 'none',
                  background: prTitle.trim() && !creatingPr ? p.accentSolid : p.surface2,
                  color: prTitle.trim() && !creatingPr ? p.accentText : p.textDim,
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: prTitle.trim() && !creatingPr ? 'pointer' : 'not-allowed',
                }}
              >
                {creatingPr ? 'Creating PR…' : 'Create Pull Request'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
