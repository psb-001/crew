import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { JSX } from 'react';
import {
  Columns2,
  FileCode2,
  GitCommitHorizontal,
  Minus,
  Plus,
  RefreshCw,
  Rows3,
} from 'lucide-react';
import { useCrewStore } from '../../lib/store';
import { computeDiffLines, type DiffLine } from '../../../shared/index';
import type { GitDiffResult } from '../../../shared/ipc';

interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

function buildSplitRows(lines: readonly DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.type === 'context') {
      rows.push({ left: line, right: line });
      i++;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].type === 'del') {
      dels.push(lines[i]);
      i++;
    }
    while (i < lines.length && lines[i].type === 'add') {
      adds.push(lines[i]);
      i++;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      rows.push({ left: dels[k] ?? null, right: adds[k] ?? null });
    }
  }
  return rows;
}

export function DiffViewer({
  relativePath,
  checkoutPath,
  staged,
  commit,
}: {
  relativePath: string;
  checkoutPath: string;
  staged?: boolean;
  commit?: string;
}): JSX.Element {
  const { openFileTab, refreshFilesAndGit, notify } = useCrewStore();

  const [diff, setDiff] = useState<GitDiffResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'unified' | 'split'>('unified');
  const [stagingBusy, setStagingBusy] = useState(false);

  const loadDiff = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await window.crew.gitDiff(checkoutPath, {
        relativePath,
        staged,
        commit,
      });
      setDiff(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [checkoutPath, relativePath, staged, commit]);

  useEffect(() => {
    void loadDiff();
  }, [loadDiff]);

  // Refresh working-tree diff automatically when the file changes on disk
  useEffect(() => {
    if (commit) return;
    const unsub = window.crew.onFsChanged((evt) => {
      if (
        evt.rootPath === checkoutPath &&
        evt.relativePath.replace(/\\/g, '/') === relativePath.replace(/\\/g, '/')
      ) {
        void loadDiff();
      }
    });
    return () => unsub();
  }, [checkoutPath, relativePath, commit, loadDiff]);

  const diffLines = useMemo(() => {
    if (!diff) return [];
    if (!diff.oldContent && !diff.newContent) return [];
    return computeDiffLines(diff.oldContent, diff.newContent);
  }, [diff]);

  const splitRows = useMemo(() => buildSplitRows(diffLines), [diffLines]);

  const stats = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const line of diffLines) {
      if (line.type === 'add') added++;
      else if (line.type === 'del') removed++;
    }
    return { added, removed };
  }, [diffLines]);

  const hasChanges = useMemo(
    () => stats.added > 0 || stats.removed > 0 || Boolean(diff?.unified?.trim()),
    [stats, diff],
  );

  const handleStageOrUnstage = async () => {
    if (commit || stagingBusy) return;
    setStagingBusy(true);
    try {
      const res = staged
        ? await window.crew.gitUnstage(checkoutPath, [relativePath])
        : await window.crew.gitStage(checkoutPath, [relativePath]);
      if (!res.ok) {
        notify('error', res.error || 'Git stage update failed.');
      } else {
        notify('success', staged ? `Unstaged ${relativePath}` : `Staged ${relativePath}`);
        await refreshFilesAndGit();
        await loadDiff();
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setStagingBusy(false);
    }
  };

  return (
    <div className="panel" style={{ height: '100%' }}>
      {/* Header */}
      <header className="panel-header" style={{ flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
          <FileCode2 size={14} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
          <span
            className="mono truncate"
            title={relativePath}
            style={{ fontWeight: 600, fontSize: 12.5, color: 'var(--ink)' }}
          >
            {relativePath}
          </span>

          {commit ? (
            <span className="badge badge-sky mono">
              <GitCommitHorizontal size={11} />
              {commit.slice(0, 8)}
            </span>
          ) : staged ? (
            <span className="badge badge-emerald">Staged</span>
          ) : diff?.isUntracked ? (
            <span className="badge badge-emerald">Untracked</span>
          ) : (
            <span className="badge badge-amber">Working tree</span>
          )}

          {!loading && diff && (
            <span
              className="mono"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 11.5,
                marginLeft: 4,
              }}
            >
              <span style={{ color: 'var(--emerald)' }}>+{stats.added}</span>
              <span style={{ color: 'var(--crimson)' }}>−{stats.removed}</span>
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {/* Unified / Split Toggle */}
          <div className="segmented" role="group" aria-label="Diff layout">
            <button
              type="button"
              className={`segmented-btn ${viewMode === 'unified' ? 'is-active' : ''}`}
              onClick={() => setViewMode('unified')}
              style={{ height: 22, padding: '0 8px', fontSize: 11.5 }}
            >
              <Rows3 size={12} />
              Unified
            </button>
            <button
              type="button"
              className={`segmented-btn ${viewMode === 'split' ? 'is-active' : ''}`}
              onClick={() => setViewMode('split')}
              style={{ height: 22, padding: '0 8px', fontSize: 11.5 }}
            >
              <Columns2 size={12} />
              Split
            </button>
          </div>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => openFileTab(relativePath, checkoutPath)}
          >
            <FileCode2 size={12} />
            Open file
          </button>

          {!commit && (
            <button
              type="button"
              className={`btn btn-sm ${staged ? 'btn-secondary' : 'btn-success'}`}
              disabled={stagingBusy}
              onClick={() => void handleStageOrUnstage()}
            >
              {staged ? <Minus size={12} /> : <Plus size={12} />}
              {stagingBusy ? 'Updating…' : staged ? 'Unstage' : 'Stage'}
            </button>
          )}

          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void loadDiff()}
            title="Refresh diff"
          >
            <RefreshCw size={12} />
            Refresh
          </button>
        </div>
      </header>

      {/* Diff Viewport */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        {loading ? (
          <div className="empty-state" style={{ flex: 1 }}>
            <span style={{ fontSize: 13 }}>Loading diff for {relativePath}…</span>
          </div>
        ) : error ? (
          <div className="empty-state" style={{ flex: 1 }}>
            <div style={{ color: 'var(--crimson)', fontSize: 13 }}>Failed to load diff: {error}</div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadDiff()}>
              <RefreshCw size={12} />
              Retry
            </button>
          </div>
        ) : !hasChanges ? (
          <div className="empty-state" style={{ flex: 1 }}>
            <div className="empty-state-title">No differences</div>
            <p className="empty-state-desc">
              {staged
                ? 'There are no staged changes for this file.'
                : commit
                  ? 'This commit contains no textual diff for this file.'
                  : 'The working tree file matches the index.'}
            </p>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => openFileTab(relativePath, checkoutPath)}
            >
              Open file
            </button>
          </div>
        ) : diffLines.length === 0 && diff?.unified ? (
          /* Fallback when gitDiff returned raw unified output only */
          <div className="diff-view" style={{ flex: 1, padding: '8px 0' }}>
            {diff.unified.split('\n').map((raw, idx) => {
              const cls =
                raw.startsWith('@@')
                  ? 'diff-line diff-line-hunk'
                  : raw.startsWith('+') && !raw.startsWith('+++')
                    ? 'diff-line diff-line-add'
                    : raw.startsWith('-') && !raw.startsWith('---')
                      ? 'diff-line diff-line-del'
                      : 'diff-line diff-line-ctx';
              return (
                <div key={idx} className={cls}>
                  {raw}
                </div>
              );
            })}
          </div>
        ) : viewMode === 'unified' ? (
          <div className="diff-view" style={{ flex: 1, padding: '6px 0' }}>
            {diffLines.map((line, idx) => {
              const rowClass =
                line.type === 'add'
                  ? 'diff-line diff-line-add'
                  : line.type === 'del'
                    ? 'diff-line diff-line-del'
                    : 'diff-line diff-line-ctx';
              const prefix = line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' ';
              return (
                <div key={idx} className={rowClass} style={{ padding: 0 }}>
                  <span
                    style={{
                      width: 44,
                      padding: '0 8px',
                      textAlign: 'right',
                      color: 'var(--ink-faint)',
                      userSelect: 'none',
                      flexShrink: 0,
                      borderRight: '1px solid var(--border-subtle)',
                    }}
                  >
                    {line.oldLine ?? ''}
                  </span>
                  <span
                    style={{
                      width: 44,
                      padding: '0 8px',
                      textAlign: 'right',
                      color: 'var(--ink-faint)',
                      userSelect: 'none',
                      flexShrink: 0,
                      borderRight: '1px solid var(--border-subtle)',
                    }}
                  >
                    {line.newLine ?? ''}
                  </span>
                  <span
                    style={{
                      width: 22,
                      textAlign: 'center',
                      userSelect: 'none',
                      flexShrink: 0,
                      fontWeight: 600,
                    }}
                  >
                    {prefix}
                  </span>
                  <span style={{ flex: 1, paddingRight: 16 }}>{line.text}</span>
                </div>
              );
            })}
          </div>
        ) : (
          /* Side-by-side Split View */
          <div className="diff-view" style={{ flex: 1, overflow: 'auto' }}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                position: 'sticky',
                top: 0,
                zIndex: 2,
                background: 'var(--bg-surface)',
                borderBottom: '1px solid var(--border-subtle)',
                fontSize: 11,
                fontFamily: 'var(--font-sans)',
                color: 'var(--ink-muted)',
              }}
            >
              <div style={{ padding: '5px 12px', borderRight: '1px solid var(--border-subtle)' }}>
                Before ({staged ? 'HEAD' : commit ? `${commit.slice(0, 7)}~1` : 'Index'})
              </div>
              <div style={{ padding: '5px 12px' }}>
                After ({staged ? 'Staged' : commit ? commit.slice(0, 7) : 'Working tree'})
              </div>
            </div>

            {splitRows.map((row, idx) => (
              <div
                key={idx}
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr 1fr',
                  borderBottom: '1px solid transparent',
                }}
              >
                {/* Left pane (Old) */}
                <div
                  className={
                    row.left?.type === 'del'
                      ? 'diff-line diff-line-del'
                      : 'diff-line diff-line-ctx'
                  }
                  style={{
                    padding: 0,
                    borderRight: '1px solid var(--border-subtle)',
                    background: !row.left ? 'var(--bg-subtle)' : undefined,
                    minWidth: 0,
                    overflow: 'hidden',
                  }}
                >
                  <span
                    style={{
                      width: 42,
                      padding: '0 8px',
                      textAlign: 'right',
                      color: 'var(--ink-faint)',
                      userSelect: 'none',
                      flexShrink: 0,
                    }}
                  >
                    {row.left?.oldLine ?? ''}
                  </span>
                  <span style={{ width: 18, textAlign: 'center', userSelect: 'none', flexShrink: 0 }}>
                    {row.left?.type === 'del' ? '−' : ' '}
                  </span>
                  <span style={{ flex: 1, paddingRight: 10, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                    {row.left?.text ?? ''}
                  </span>
                </div>

                {/* Right pane (New) */}
                <div
                  className={
                    row.right?.type === 'add'
                      ? 'diff-line diff-line-add'
                      : 'diff-line diff-line-ctx'
                  }
                  style={{
                    padding: 0,
                    background: !row.right ? 'var(--bg-subtle)' : undefined,
                    minWidth: 0,
                    overflow: 'hidden',
                  }}
                >
                  <span
                    style={{
                      width: 42,
                      padding: '0 8px',
                      textAlign: 'right',
                      color: 'var(--ink-faint)',
                      userSelect: 'none',
                      flexShrink: 0,
                    }}
                  >
                    {row.right?.newLine ?? ''}
                  </span>
                  <span style={{ width: 18, textAlign: 'center', userSelect: 'none', flexShrink: 0 }}>
                    {row.right?.type === 'add' ? '+' : ' '}
                  </span>
                  <span style={{ flex: 1, paddingRight: 10, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                    {row.right?.text ?? ''}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
