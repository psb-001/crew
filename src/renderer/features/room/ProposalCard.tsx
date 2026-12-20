import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns2,
  FileCode2,
  GitBranch,
  Loader2,
  Lock,
  Terminal as TerminalIcon,
  X,
  XCircle,
} from 'lucide-react';
import { useCrewStore } from '../../lib/store';
import { canVoteWithKeyboard, computeDiffLines } from '../../../shared/index';
import {
  isCliManagedProposal,
  type EditProposal,
  type ProposalStatus,
} from '../../../shared/contracts';

export interface ProposalCardProps {
  proposal: EditProposal;
  canApprove: boolean;
  lastSentAt: number;
  isKeyboardVoteTarget?: boolean;
}

function statusMeta(
  status: ProposalStatus,
  cliManaged: boolean,
): { label: string; className: string } {
  switch (status) {
    case 'proposed':
      return { label: 'Awaiting approval', className: 'badge badge-amber' };
    case 'approved':
      return cliManaged
        ? { label: 'Executing in CLI…', className: 'badge badge-sky' }
        : { label: 'Approved', className: 'badge badge-sky' };
    case 'applying':
      return { label: 'Applying…', className: 'badge badge-accent' };
    case 'applied':
      return cliManaged
        ? { label: 'Applied · CLI', className: 'badge badge-emerald' }
        : { label: 'Applied', className: 'badge badge-emerald' };
    case 'rejected':
      return { label: 'Rejected', className: 'badge badge-crimson' };
    case 'stale':
      return { label: 'Stale — file changed on disk', className: 'badge badge-amber' };
    case 'failed':
      return { label: 'Failed', className: 'badge badge-crimson' };
  }
}

export function ProposalCard({
  proposal,
  canApprove,
  lastSentAt,
  isKeyboardVoteTarget = false,
}: ProposalCardProps): JSX.Element {
  const { activeCheckoutPath, approveProposal, rejectProposal, openFileTab, openDiffTab } =
    useCrewStore();

  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [compareOpen, setCompareOpen] = useState(false);
  const [rawDiffOpen, setRawDiffOpen] = useState(false);
  const [submitting, setSubmitting] = useState<'approve' | 'reject' | null>(null);

  const shownAtRef = useRef<number>(Date.now());
  const rejectInputRef = useRef<HTMLInputElement | null>(null);

  const checkoutPath = proposal.checkoutPath || activeCheckoutPath || undefined;
  const cliManaged = isCliManagedProposal(proposal);
  const badge = statusMeta(proposal.status, cliManaged);
  const hasFullCompareContent =
    proposal.oldContent !== undefined || proposal.newContent !== undefined;

  const diffLines = useMemo(() => {
    if (proposal.kind !== 'file_edit') return [];
    if (proposal.oldContent !== undefined || proposal.newContent !== undefined) {
      return computeDiffLines(proposal.oldContent ?? '', proposal.newContent ?? '');
    }
    return [];
  }, [proposal.kind, proposal.oldContent, proposal.newContent]);

  const rawDiffLines = useMemo(
    () => (proposal.diff ? proposal.diff.split('\n') : []),
    [proposal.diff],
  );
  const hasRawDiff = Boolean(proposal.diff && proposal.diff.trim().length > 0);

  // Limit inline diff preview cleanly with expandable toggle for huge edits
  const [showFullDiff, setShowFullDiff] = useState(false);
  const visibleDiffLines = useMemo(() => {
    if (showFullDiff || diffLines.length <= 40) return diffLines;
    return diffLines.slice(0, 40);
  }, [diffLines, showFullDiff]);
  const visibleRawDiffPreview = useMemo(() => {
    if (showFullDiff || rawDiffLines.length <= 40) return rawDiffLines;
    return rawDiffLines.slice(0, 40);
  }, [rawDiffLines, showFullDiff]);

  const handleApprove = useCallback(async () => {
    if (!canApprove || proposal.status !== 'proposed' || submitting) return;
    setSubmitting('approve');
    try {
      await approveProposal(proposal);
    } finally {
      setSubmitting(null);
    }
  }, [canApprove, proposal, submitting, approveProposal]);

  const handleRejectConfirm = useCallback(async () => {
    if (!canApprove || proposal.status !== 'proposed' || submitting) return;
    setSubmitting('reject');
    try {
      await rejectProposal(proposal, rejectReason.trim() || 'Rejected by reviewer');
      setRejectOpen(false);
      setRejectReason('');
    } finally {
      setSubmitting(null);
    }
  }, [canApprove, proposal, submitting, rejectReason, rejectProposal]);

  // Enforce 600ms keyboard voting guard via canVoteWithKeyboard (W15)
  useEffect(() => {
    if (!isKeyboardVoteTarget || !canApprove || proposal.status !== 'proposed') return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (!canApprove) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key !== 'y' && key !== 'n') return;

      const activeEl = document.activeElement;
      const isComposer =
        activeEl instanceof HTMLTextAreaElement && activeEl.dataset.crewComposer === 'true';
      const isOtherInput =
        !isComposer &&
        (activeEl instanceof HTMLInputElement ||
          activeEl instanceof HTMLTextAreaElement ||
          activeEl instanceof HTMLSelectElement ||
          (activeEl instanceof HTMLElement && activeEl.isContentEditable));
      const composerEl = document.querySelector<HTMLTextAreaElement>(
        'textarea[data-crew-composer="true"]',
      );
      const composerText = composerEl?.value ?? '';

      const allowed = canVoteWithKeyboard({
        composerFocused: isComposer,
        composerText,
        proposalShownAt: shownAtRef.current,
        lastSentAt,
        now: Date.now(),
        otherInputFocused: isOtherInput,
      });
      if (!allowed) return;

      if (key === 'y') {
        e.preventDefault();
        void handleApprove();
      } else if (key === 'n') {
        e.preventDefault();
        setRejectOpen(true);
        requestAnimationFrame(() => rejectInputRef.current?.focus());
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isKeyboardVoteTarget, proposal.status, lastSentAt, canApprove, handleApprove]);

  const borderColor =
    proposal.status === 'proposed'
      ? 'var(--amber-border)'
      : proposal.status === 'stale' || proposal.status === 'failed'
        ? 'var(--crimson-border)'
        : proposal.status === 'approved' && cliManaged
          ? 'var(--sky-border)'
          : proposal.status === 'applied'
            ? 'var(--emerald-border)'
            : 'var(--border)';

  return (
    <section
      aria-label={`Change proposal from ${proposal.agentName}`}
      className="card"
      style={{
        marginTop: 8,
        borderColor,
        overflow: 'hidden',
      }}
    >
      {/* Proposal Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          padding: '9px 12px',
          background: 'var(--bg-elevated)',
          borderBottom: '1px solid var(--border-subtle)',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
          {proposal.kind === 'file_edit' ? (
            <FileCode2 size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          ) : (
            <TerminalIcon size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          )}

          <span style={{ fontWeight: 600, fontSize: 12.5, color: 'var(--ink)' }}>
            {proposal.kind === 'file_edit' ? 'Proposed file edit' : 'Proposed command'}
          </span>

          {cliManaged && (
            <span className="badge badge-sky" title="Executed directly by the local CLI agent upon approval">
              Local CLI
            </span>
          )}

          {proposal.relativePath && (
            <code
              className="mono"
              style={{
                fontSize: 12,
                padding: '1px 6px',
                borderRadius: 'var(--radius-xs)',
                background: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--ink)',
              }}
            >
              {proposal.relativePath}
            </code>
          )}

          {proposal.branch && (
            <span className="badge badge-muted mono">
              <GitBranch size={10} />
              {proposal.branch}
            </span>
          )}

          {proposal.baseHash && (
            <span
              className="mono"
              title={`Base SHA-256: ${proposal.baseHash}`}
              style={{ fontSize: 10.5, color: 'var(--ink-faint)' }}
            >
              base {proposal.baseHash.slice(0, 8)}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 11.5,
              color: 'var(--ink-muted)',
            }}
          >
            <Bot size={12} />
            {proposal.agentName}
          </span>

          <span className={badge.className}>
            {(proposal.status === 'applying' ||
              (proposal.status === 'approved' && cliManaged)) && (
              <Loader2 size={10} style={{ animation: 'spin 1s linear infinite' }} />
            )}
            {proposal.status === 'applied' && <CheckCircle2 size={10} />}
            {(proposal.status === 'rejected' || proposal.status === 'failed') && (
              <XCircle size={10} />
            )}
            {proposal.status === 'stale' && <AlertTriangle size={10} />}
            {badge.label}
          </span>
        </div>
      </div>

      {/* Reason */}
      {proposal.reason && (
        <div
          style={{
            padding: '8px 12px',
            fontSize: 12.5,
            color: 'var(--ink-secondary)',
            borderBottom: '1px solid var(--border-subtle)',
            lineHeight: 1.45,
          }}
        >
          {proposal.reason}
        </div>
      )}

      {/* W20 External Edit Stale Conflict Warning */}
      {proposal.status === 'stale' && (
        <div
          role="alert"
          style={{
            padding: '10px 12px',
            background: 'var(--crimson-soft)',
            borderBottom: '1px solid var(--crimson-border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12.5 }}>
            <AlertTriangle size={15} style={{ color: 'var(--crimson)', flexShrink: 0, marginTop: 1 }} />
            <div style={{ color: 'var(--ink)', lineHeight: 1.45 }}>
              <strong>External disk conflict detected.</strong>{' '}
              <code>{proposal.relativePath}</code> changed on disk after this proposal was generated
              {proposal.baseHash ? ` (expected base ${proposal.baseHash.slice(0, 8)})` : ''}. Your
              external bytes were preserved and this approval was invalidated.
            </div>
          </div>

          {(proposal.oldContent !== undefined || proposal.diskConflictContent !== undefined) && (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                gap: 8,
              }}
            >
              <div
                style={{
                  background: 'var(--bg-canvas)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius-sm)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    padding: '4px 8px',
                    fontSize: 11,
                    fontWeight: 600,
                    color: 'var(--ink-muted)',
                    background: 'var(--bg-surface)',
                    borderBottom: '1px solid var(--border-subtle)',
                  }}
                >
                  Original base ({proposal.baseHash?.slice(0, 8) ?? 'previous'})
                </div>
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    padding: 8,
                    fontSize: 11.5,
                    maxHeight: 160,
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    color: 'var(--ink-secondary)',
                  }}
                >
                  {proposal.oldContent ?? ''}
                </pre>
              </div>

              <div
                style={{
                  background: 'var(--bg-canvas)',
                  border: '1px solid var(--amber-border)',
                  borderRadius: 'var(--radius-sm)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    padding: '4px 8px',
                    fontSize: 11,
                    fontWeight: 600,
                    color: 'var(--amber)',
                    background: 'var(--amber-soft)',
                    borderBottom: '1px solid var(--amber-border)',
                  }}
                >
                  Current disk content (preserved)
                </div>
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    padding: 8,
                    fontSize: 11.5,
                    maxHeight: 160,
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    color: 'var(--ink)',
                  }}
                >
                  {proposal.diskConflictContent ?? '(unavailable)'}
                </pre>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Failure Alert Banner */}
      {proposal.status === 'failed' && (
        <div
          role="alert"
          style={{
            padding: '10px 12px',
            background: 'var(--crimson-soft)',
            borderBottom: '1px solid var(--crimson-border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 12.5,
              flexWrap: 'wrap',
            }}
          >
            <XCircle size={15} style={{ color: 'var(--crimson)', flexShrink: 0 }} />
            <strong style={{ color: 'var(--crimson)' }}>
              {proposal.kind === 'command'
                ? 'Command execution failed'
                : 'Failed to apply file edit'}
            </strong>
            {proposal.commandExitCode !== undefined && proposal.commandExitCode !== null && (
              <span className="badge badge-crimson">exit {proposal.commandExitCode}</span>
            )}
          </div>
          {proposal.commandOutput?.trim() ? (
            <pre
              className="code-block"
              style={{
                margin: 0,
                maxHeight: 180,
                overflow: 'auto',
                fontSize: 11.5,
                borderColor: 'var(--crimson-border)',
              }}
            >
              {proposal.commandOutput}
            </pre>
          ) : (
            <div style={{ fontSize: 12, color: 'var(--ink-secondary)', lineHeight: 1.45 }}>
              {proposal.rejectionReason?.trim() ||
                (proposal.kind === 'command'
                  ? 'The command exited with an error without additional output.'
                  : 'The proposed edit could not be applied to disk.')}
            </div>
          )}
        </div>
      )}

      {/* Body: Diff preview (file_edit) OR Shell command block */}
      {proposal.kind === 'file_edit' ? (
        compareOpen ? (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              background: 'var(--bg-canvas)',
              borderBottom: '1px solid var(--border-subtle)',
            }}
          >
            <div style={{ borderRight: '1px solid var(--border-subtle)', minWidth: 0 }}>
              <div
                style={{
                  padding: '5px 10px',
                  fontSize: 11,
                  fontWeight: 600,
                  color: 'var(--ink-muted)',
                  background: 'var(--bg-subtle)',
                  borderBottom: '1px solid var(--border-subtle)',
                }}
              >
                Current base
              </div>
              <pre
                className="mono"
                style={{
                  margin: 0,
                  padding: '8px 10px',
                  fontSize: 12,
                  maxHeight: 240,
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}
              >
                {proposal.oldContent ?? ''}
              </pre>
            </div>
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  padding: '5px 10px',
                  fontSize: 11,
                  fontWeight: 600,
                  color: 'var(--emerald)',
                  background: 'var(--emerald-soft)',
                  borderBottom: '1px solid var(--border-subtle)',
                }}
              >
                Proposed result
              </div>
              <pre
                className="mono"
                style={{
                  margin: 0,
                  padding: '8px 10px',
                  fontSize: 12,
                  maxHeight: 240,
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}
              >
                {proposal.newContent ?? ''}
              </pre>
            </div>
          </div>
        ) : visibleDiffLines.length > 0 ? (
          <div
            className="diff-view"
            style={{
              maxHeight: showFullDiff ? 420 : 240,
              padding: '4px 0',
              fontSize: 12,
              borderBottom: '1px solid var(--border-subtle)',
            }}
          >
            {visibleDiffLines.map((line, idx) => {
              const cls =
                line.type === 'add'
                  ? 'diff-line diff-line-add'
                  : line.type === 'del'
                    ? 'diff-line diff-line-del'
                    : 'diff-line diff-line-ctx';
              const prefix = line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' ';
              return (
                <div key={idx} className={cls} style={{ padding: 0 }}>
                  <span
                    style={{
                      width: 36,
                      padding: '0 6px',
                      textAlign: 'right',
                      color: 'var(--ink-faint)',
                      userSelect: 'none',
                      flexShrink: 0,
                    }}
                  >
                    {line.oldLine ?? ''}
                  </span>
                  <span
                    style={{
                      width: 36,
                      padding: '0 6px',
                      textAlign: 'right',
                      color: 'var(--ink-faint)',
                      userSelect: 'none',
                      flexShrink: 0,
                    }}
                  >
                    {line.newLine ?? ''}
                  </span>
                  <span
                    style={{
                      width: 18,
                      textAlign: 'center',
                      fontWeight: 600,
                      userSelect: 'none',
                      flexShrink: 0,
                    }}
                  >
                    {prefix}
                  </span>
                  <span style={{ flex: 1, paddingRight: 12 }}>{line.text}</span>
                </div>
              );
            })}
            {diffLines.length > 40 && (
              <div style={{ padding: '6px 12px' }}>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => setShowFullDiff((v) => !v)}
                >
                  {showFullDiff
                    ? 'Collapse diff'
                    : `Show all ${diffLines.length} lines (${diffLines.length - 40} more)`}
                </button>
              </div>
            )}
          </div>
        ) : hasRawDiff && !rawDiffOpen ? (
          <div
            className="diff-view"
            style={{
              maxHeight: showFullDiff ? 420 : 240,
              padding: '4px 0',
              fontSize: 12,
              borderBottom: '1px solid var(--border-subtle)',
            }}
          >
            {visibleRawDiffPreview.map((raw, idx) => {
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
            {rawDiffLines.length > 40 && (
              <div style={{ padding: '6px 12px' }}>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => setShowFullDiff((v) => !v)}
                >
                  {showFullDiff
                    ? 'Collapse diff'
                    : `Show all ${rawDiffLines.length} lines (${rawDiffLines.length - 40} more)`}
                </button>
              </div>
            )}
          </div>
        ) : null
      ) : (
        <div
          style={{
            padding: '10px 12px',
            background: 'var(--bg-canvas)',
            borderBottom: '1px solid var(--border-subtle)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <pre
            className="mono"
            style={{
              margin: 0,
              fontSize: 12,
              color: 'var(--ink)',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            $ {proposal.command || '(empty command)'}
          </pre>
          {proposal.cwd && (
            <div className="mono" style={{ fontSize: 11, color: 'var(--ink-faint)' }}>
              cwd: {proposal.cwd}
            </div>
          )}
          {proposal.status !== 'failed' && proposal.commandOutput !== undefined && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
                <span style={{ color: 'var(--ink-muted)' }}>Output</span>
                {proposal.commandExitCode !== undefined && proposal.commandExitCode !== null && (
                  <span
                    className={`badge ${proposal.commandExitCode === 0 ? 'badge-emerald' : 'badge-crimson'}`}
                  >
                    exit {proposal.commandExitCode}
                  </span>
                )}
              </div>
              <pre
                className="code-block"
                style={{ margin: 0, maxHeight: 180, overflow: 'auto', fontSize: 11.5 }}
              >
                {proposal.commandOutput || '(no output)'}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* Expandable Raw Unified Diff */}
      {hasRawDiff && rawDiffOpen && (
        <div
          aria-label="Raw unified diff"
          style={{
            background: 'var(--bg-canvas)',
            borderBottom: '1px solid var(--border-subtle)',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '5px 12px',
              fontSize: 11,
              fontWeight: 600,
              color: 'var(--ink-muted)',
              background: 'var(--bg-subtle)',
              borderBottom: '1px solid var(--border-subtle)',
            }}
          >
            <span>Raw unified diff</span>
            <span className="mono" style={{ fontWeight: 400, color: 'var(--ink-faint)' }}>
              {rawDiffLines.length} {rawDiffLines.length === 1 ? 'line' : 'lines'}
            </span>
          </div>
          <pre
            className="mono"
            style={{
              margin: 0,
              padding: '8px 12px',
              fontSize: 11.5,
              lineHeight: 1.5,
              maxHeight: 280,
              overflow: 'auto',
              whiteSpace: 'pre',
              color: 'var(--ink-secondary)',
            }}
          >
            {proposal.diff}
          </pre>
        </div>
      )}

      {/* Recorded rejection reason */}
      {proposal.status === 'rejected' && proposal.rejectionReason && (
        <div
          style={{
            padding: '7px 12px',
            fontSize: 12,
            color: 'var(--crimson)',
            background: 'var(--crimson-soft)',
            borderBottom: '1px solid var(--crimson-border)',
          }}
        >
          Rejection reason: {proposal.rejectionReason}
        </div>
      )}

      {/* Footer Actions */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: '8px 12px',
          background: 'var(--bg-subtle)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          {/* Left utilities: Open file + Compare + Raw diff + Git diff */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {proposal.kind === 'file_edit' && proposal.relativePath && (
              <>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => openFileTab(proposal.relativePath!, checkoutPath)}
                >
                  <FileCode2 size={12} />
                  Open file
                </button>
                {hasFullCompareContent && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setCompareOpen((v) => !v)}
                  >
                    <Columns2 size={12} />
                    {compareOpen ? 'Unified diff' : 'Compare'}
                  </button>
                )}
                {(proposal.status === 'applied' ||
                  proposal.status === 'stale' ||
                  proposal.status === 'failed') && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => openDiffTab(proposal.relativePath!, { checkoutPath })}
                  >
                    Git diff
                  </button>
                )}
              </>
            )}
            {hasRawDiff && (
              <button
                type="button"
                className={`btn btn-ghost btn-sm${rawDiffOpen ? ' is-active' : ''}`}
                aria-expanded={rawDiffOpen}
                onClick={() => setRawDiffOpen((v) => !v)}
              >
                {rawDiffOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                {rawDiffOpen ? 'Hide raw diff' : 'Raw diff'}
              </button>
            )}
          </div>

          {/* Right approval decision buttons (ONLY when status === 'proposed') */}
          {proposal.status === 'proposed' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {!canApprove && (
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    fontSize: 11.5,
                    color: 'var(--ink-muted)',
                    marginRight: 4,
                  }}
                >
                  <Lock size={11} />
                  Approver role required
                </span>
              )}

              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={!canApprove || submitting !== null}
                title={
                  canApprove
                    ? 'Reject this proposal with an optional reason'
                    : 'Only eligible room approvers can decide proposals'
                }
                onClick={() => {
                  if (!canApprove) return;
                  setRejectOpen((v) => !v);
                  requestAnimationFrame(() => rejectInputRef.current?.focus());
                }}
              >
                <X size={13} />
                Reject
                {isKeyboardVoteTarget && canApprove && <kbd className="kbd">N</kbd>}
              </button>

              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!canApprove || submitting !== null}
                title={
                  canApprove
                    ? 'Approve and execute this exact proposal once'
                    : 'Only eligible room approvers can authorize writes'
                }
                onClick={() => void handleApprove()}
              >
                {submitting === 'approve' ? (
                  <>
                    <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                    Approving…
                  </>
                ) : (
                  <>
                    <Check size={13} />
                    Approve once
                    {isKeyboardVoteTarget && canApprove && <kbd className="kbd">Y</kbd>}
                  </>
                )}
              </button>
            </div>
          )}
        </div>

        {/* Crisp inline reject reason form */}
        {rejectOpen && canApprove && proposal.status === 'proposed' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleRejectConfirm();
            }}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              paddingTop: 6,
              borderTop: '1px solid var(--border-subtle)',
            }}
          >
            <input
              ref={rejectInputRef}
              type="text"
              className="input input-sm"
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="Optional reason for rejecting this change (returned to agent)…"
              aria-label="Rejection reason"
              style={{ flex: 1 }}
            />
            <button
              type="submit"
              className="btn btn-danger btn-sm"
              disabled={!canApprove || submitting !== null}
            >
              {submitting === 'reject' ? 'Rejecting…' : 'Confirm reject'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setRejectOpen(false);
                setRejectReason('');
              }}
            >
              Cancel
            </button>
          </form>
        )}
      </div>
    </section>
  );
}
