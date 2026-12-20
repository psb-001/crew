import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import { renderSafeMarkdown } from '../../lib/markdown';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  AtSign,
  BookOpen,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FileCode2,
  GitBranch,
  Hash,
  HelpCircle,
  ListChecks,
  Loader2,
  MessageSquare,
  Play,
  RefreshCw,
  Scale,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal as TerminalIcon,
  User,
  Users,
  WifiOff,
  Wrench,
  X,
} from 'lucide-react';
import { useCrewStore } from '../../lib/store';
import { API_ROUTES } from '../../../shared/api-contract';
import { parsePlanFromText } from '../../../shared/index';
import type {
  ActivityEntry,
  Assignment,
  AssignmentStatus,
  EditProposal,
  OpenRequest,
  RoomMessage,
} from '../../../shared/contracts';
import { Composer } from './Composer';
import { ProposalCard } from './ProposalCard';
import { PlanCard } from './PlanCard';

const ACTIVE_ASSIGNMENT_STATUSES = new Set<AssignmentStatus>([
  'queued',
  'running',
  'waiting',
  'stopping',
]);

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function avatarColorFor(seed: string): string {
  const colors = [
    'oklch(0.56 0.14 354)',
    'oklch(0.54 0.13 245)',
    'oklch(0.53 0.12 165)',
    'oklch(0.57 0.13 55)',
    'oklch(0.54 0.13 300)',
    'oklch(0.52 0.11 200)',
  ];
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return colors[hash % colors.length];
}

function assignmentStatusBadge(status: AssignmentStatus): { label: string; className: string } {
  switch (status) {
    case 'queued':
      return { label: 'Queued', className: 'badge badge-muted' };
    case 'running':
      return { label: 'Running', className: 'badge badge-sky' };
    case 'waiting':
      return { label: 'Waiting for input', className: 'badge badge-amber' };
    case 'stopping':
      return { label: 'Stopping', className: 'badge badge-accent' };
    case 'completed':
      return { label: 'Completed', className: 'badge badge-emerald' };
    case 'stopped':
      return { label: 'Stopped', className: 'badge badge-muted' };
    case 'blocked':
      return { label: 'Blocked', className: 'badge badge-amber' };
    case 'failed':
      return { label: 'Failed', className: 'badge badge-crimson' };
  }
}

function activityIcon(entry: ActivityEntry) {
  switch (entry.kind) {
    case 'tool_call':
      return <Wrench size={11} />;
    case 'tool_result':
      return <TerminalIcon size={11} />;
    case 'error':
      return <AlertCircle size={11} />;
    case 'plan':
      return <ListChecks size={11} />;
    default:
      return <Activity size={11} />;
  }
}

function firstLineTitle(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^[#>*\-\d.\s]+/, '').trim())
    .find(Boolean);
  if (!line) return 'Decision';
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

interface PromoteDecisionDraft {
  sourceMessageId: string;
  title: string;
  body: string;
  audience: 'project' | 'room';
}

export function RoomView(): JSX.Element {
  const {
    session,
    activeProject,
    roomSnapshot,
    activeRoomId,
    activeCheckoutPath,
    connectionState,
    hostStatus,
    agents,
    teams,
    decisions,
    outbox,
    startHostForActiveRoom,
    retryOutboxEntry,
    answerQuestion,
    stopAssignment,
    setPeopleDrawerOpen,
    setActiveThreadRequestId,
    setDockOpen,
    setDockTab,
    openFileTab,
    openSpecialTab,
    refreshProjectData,
    apiFetch,
    notify,
  } = useCrewStore();

  const room = roomSnapshot?.room ?? null;
  const members = useMemo(() => roomSnapshot?.members ?? [], [roomSnapshot]);
  const effectiveAgents = useMemo(
    () => (roomSnapshot?.agents?.length ? roomSnapshot.agents : agents),
    [roomSnapshot, agents],
  );
  const effectiveTeams = useMemo(
    () => (roomSnapshot?.teams?.length ? roomSnapshot.teams : teams),
    [roomSnapshot, teams],
  );
  const messages = useMemo(() => roomSnapshot?.messages ?? [], [roomSnapshot]);
  const assignments = useMemo(() => roomSnapshot?.assignments ?? [], [roomSnapshot]);
  const openRequests = useMemo(() => roomSnapshot?.openRequests ?? [], [roomSnapshot]);
  const proposals = useMemo(() => roomSnapshot?.proposals ?? [], [roomSnapshot]);

  const accountId = session?.account.id ?? null;
  const checkoutPath = activeCheckoutPath || room?.worktreePath || activeProject?.rootPath || undefined;

  const currentMember = useMemo(
    () => members.find((m) => m.participantKind === 'human' && m.participantId === accountId) ?? null,
    [members, accountId],
  );
  const canApprove = Boolean(
    currentMember
      ? currentMember.canApprove
      : activeProject && accountId && activeProject.ownerAccountId === accountId,
  );
  const canWrite = Boolean(room && !room.archived && (!currentMember || currentMember.canWrite));

  const [lastSentAt, setLastSentAt] = useState<number>(0);
  const [expandedActivities, setExpandedActivities] = useState<Record<string, boolean>>({});
  const [inlineAnswerOpenId, setInlineAnswerOpenId] = useState<string | null>(null);
  const [inlineAnswerText, setInlineAnswerText] = useState<string>('');
  const [submittingAnswerId, setSubmittingAnswerId] = useState<string | null>(null);
  const [startingHost, setStartingHost] = useState(false);
  const [togglingPlan, setTogglingPlan] = useState(false);
  const [promoteDraft, setPromoteDraft] = useState<PromoteDecisionDraft | null>(null);
  const [promoting, setPromoting] = useState(false);

  const feedRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef<boolean>(true);

  const handleFeedScroll = useCallback(() => {
    const el = feedRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distance < 96;
  }, []);

  // Smart auto-scroll when new messages, streaming text, proposals, or outbox entries arrive
  const activeStreamLength = useMemo(
    () => assignments.reduce((acc, a) => acc + (a.streamText?.length ?? 0), 0),
    [assignments],
  );
  useEffect(() => {
    const el = feedRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [activeRoomId, messages.length, proposals.length, openRequests.length, outbox.length, activeStreamLength]);

  // Reset scroll stickiness when changing room
  useEffect(() => {
    stickToBottomRef.current = true;
    setPromoteDraft(null);
    setInlineAnswerOpenId(null);
    setInlineAnswerText('');
  }, [activeRoomId]);

  // Lookup maps for clean O(1) joins
  const agentsById = useMemo(
    () => new Map(effectiveAgents.map((a) => [a.id, a])),
    [effectiveAgents],
  );
  const teamsById = useMemo(
    () => new Map(effectiveTeams.map((t) => [t.id, t])),
    [effectiveTeams],
  );
  const questionMsgIds = useMemo(
    () => new Set(openRequests.map((r) => r.messageId)),
    [openRequests],
  );

  // Thread reply counts per OpenRequest
  const replyCountByQuestionMsgId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const msg of messages) {
      if (msg.parentMessageId && questionMsgIds.has(msg.parentMessageId) && msg.purpose === 'discussion') {
        counts.set(msg.parentMessageId, (counts.get(msg.parentMessageId) ?? 0) + 1);
      }
    }
    return counts;
  }, [messages, questionMsgIds]);

  // Main chronological feed messages (exclude discussion-only thread replies attached to a question card; those live in ThreadDrawer)
  const feedMessages = useMemo(() => {
    return messages
      .filter((m) => !(m.purpose === 'discussion' && m.parentMessageId && questionMsgIds.has(m.parentMessageId)))
      .sort((a, b) => a.sequence - b.sequence || a.createdAt - b.createdAt);
  }, [messages, questionMsgIds]);

  const assignmentsByMessageId = useMemo(() => {
    const map = new Map<string, Assignment[]>();
    for (const a of assignments) {
      const list = map.get(a.messageId) ?? [];
      list.push(a);
      map.set(a.messageId, list);
    }
    return map;
  }, [assignments]);

  const assignmentIdToMessageId = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of assignments) {
      map.set(a.id, a.messageId);
    }
    return map;
  }, [assignments]);

  const feedMessageIdSet = useMemo(() => new Set(feedMessages.map((m) => m.id)), [feedMessages]);

  // Map OpenRequests and EditProposals onto their originating message (falling back to bottom unlinked list)
  const { requestsByMessageId, unlinkedRequests } = useMemo(() => {
    const map = new Map<string, OpenRequest[]>();
    const unlinked: OpenRequest[] = [];
    for (const req of openRequests) {
      const targetMsgId = feedMessageIdSet.has(req.messageId)
        ? req.messageId
        : assignmentIdToMessageId.get(req.assignmentId);
      if (targetMsgId && feedMessageIdSet.has(targetMsgId)) {
        const list = map.get(targetMsgId) ?? [];
        list.push(req);
        map.set(targetMsgId, list);
      } else {
        unlinked.push(req);
      }
    }
    return { requestsByMessageId: map, unlinkedRequests: unlinked };
  }, [openRequests, feedMessageIdSet, assignmentIdToMessageId]);

  const { proposalsByMessageId, unlinkedProposals } = useMemo(() => {
    const map = new Map<string, EditProposal[]>();
    const unlinked: EditProposal[] = [];
    for (const prop of proposals) {
      const targetMsgId = assignmentIdToMessageId.get(prop.assignmentId);
      if (targetMsgId && feedMessageIdSet.has(targetMsgId)) {
        const list = map.get(targetMsgId) ?? [];
        list.push(prop);
        map.set(targetMsgId, list);
      } else {
        unlinked.push(prop);
      }
    }
    return { proposalsByMessageId: map, unlinkedProposals: unlinked };
  }, [proposals, assignmentIdToMessageId, feedMessageIdSet]);

  // Only the most recent `proposed` proposal receives keyboard Y/N shortcuts
  const latestProposedId = useMemo(() => {
    const pending = proposals.filter((p) => p.status === 'proposed');
    if (pending.length === 0) return null;
    pending.sort((a, b) => b.createdAt - a.createdAt);
    return pending[0].id;
  }, [proposals]);

  // Local room outbox rows strictly scoped to active (accountId, roomId)
  const roomOutbox = useMemo(() => {
    if (!accountId || !activeRoomId) return [];
    return outbox.filter(
      (o) =>
        o.accountId === accountId &&
        o.roomId === activeRoomId &&
        o.status !== 'accepted',
    );
  }, [outbox, accountId, activeRoomId]);

  const activeRunCount = useMemo(
    () => assignments.filter((a) => ACTIVE_ASSIGNMENT_STATUSES.has(a.status)).length,
    [assignments],
  );

  const hostIsActive = Boolean(
    hostStatus?.running || (roomSnapshot?.hostLease && roomSnapshot.hostLease.status === 'active'),
  );
  const hostGeneration = hostStatus?.generation ?? roomSnapshot?.hostLease?.generation;

  const showConnectionBanner =
    connectionState === 'reconnecting' ||
    connectionState === 'disconnected' ||
    roomOutbox.some((o) => o.status === 'failed');

  const handleStartHost = async () => {
    if (startingHost) return;
    setStartingHost(true);
    try {
      await startHostForActiveRoom();
    } finally {
      setStartingHost(false);
    }
  };

  const handleTogglePlanModeHeader = async () => {
    if (!room || !room.isMain || room.kind !== 'session' || togglingPlan) return;
    setTogglingPlan(true);
    try {
      await apiFetch(API_ROUTES.roomById(room.id), {
        method: 'PATCH',
        body: JSON.stringify({ planOnly: !room.planOnly }),
      });
      await refreshProjectData();
    } catch (err) {
      notify('error', `Could not toggle Plan Mode: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTogglingPlan(false);
    }
  };

  const handleInlineAnswer = async (requestId: string, textToSubmit: string) => {
    const trimmed = textToSubmit.trim();
    if (!trimmed || submittingAnswerId === requestId) return;
    setSubmittingAnswerId(requestId);
    try {
      await answerQuestion(requestId, trimmed);
      setInlineAnswerOpenId(null);
      setInlineAnswerText('');
    } finally {
      setSubmittingAnswerId(null);
    }
  };

  const handlePromoteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!promoteDraft || !activeProject || !room || promoting) return;
    const cleanTitle = promoteDraft.title.trim();
    const cleanBody = promoteDraft.body.trim();
    if (!cleanTitle || !cleanBody) return;

    setPromoting(true);
    try {
      await apiFetch(API_ROUTES.projectDecisions(activeProject.id), {
        method: 'POST',
        body: JSON.stringify({
          title: cleanTitle,
          body: cleanBody,
          audience: promoteDraft.audience,
          sourceRoomId: room.id,
          sourceMessageId: promoteDraft.sourceMessageId,
        }),
      });
      await refreshProjectData();
      setPromoteDraft(null);
      notify('success', `Saved decision “${cleanTitle}”`);
    } catch (err) {
      notify(
        'error',
        `Could not save decision: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setPromoting(false);
    }
  };

  const renderQuestionCard = (req: OpenRequest) => {
    const replyCount = replyCountByQuestionMsgId.get(req.messageId) ?? 0;
    const isAnswerOpen = inlineAnswerOpenId === req.id;

    return (
      <div
        key={req.id}
        className="card"
        style={{
          marginTop: 8,
          borderColor: req.state === 'open' ? 'var(--amber-border)' : 'var(--emerald-border)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '8px 12px',
            background: req.state === 'open' ? 'var(--amber-soft)' : 'var(--emerald-soft)',
            borderBottom: `1px solid ${req.state === 'open' ? 'var(--amber-border)' : 'var(--emerald-border)'}`,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5 }}>
            <HelpCircle
              size={14}
              style={{ color: req.state === 'open' ? 'var(--amber)' : 'var(--emerald)' }}
            />
            <span style={{ fontWeight: 600, color: 'var(--ink)' }}>{req.requesterName}</span>
            <span style={{ color: 'var(--ink-secondary)' }}>
              {req.state === 'open' ? 'is waiting for your answer' : 'question resolved'}
            </span>
          </div>
          <span className={`badge ${req.state === 'open' ? 'badge-amber' : 'badge-emerald'}`}>
            {req.state === 'open' ? 'Open question' : 'Resolved'}
          </span>
        </div>

        <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div
            className="crew-markdown"
            style={{ fontSize: 13, lineHeight: 1.55, color: 'var(--ink)' }}
            dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(req.question) }}
          />

          {req.state === 'resolved' && req.answerText && (
            <div
              style={{
                padding: '7px 10px',
                borderRadius: 'var(--radius-sm)',
                background: 'var(--emerald-soft)',
                border: '1px solid var(--emerald-border)',
                fontSize: 12.5,
                color: 'var(--ink)',
              }}
            >
              <span style={{ fontWeight: 600, color: 'var(--emerald)', marginRight: 6 }}>
                Answer:
              </span>
              {req.answerText}
            </div>
          )}

          {/* Actions: explicit Discuss (ThreadDrawer) vs Answer question */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setActiveThreadRequestId(req.id)}
            >
              <MessageSquare size={12} />
              Discuss{replyCount > 0 ? ` (${replyCount})` : ''}
            </button>

            {req.state === 'open' && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  setInlineAnswerOpenId(isAnswerOpen ? null : req.id);
                  setInlineAnswerText('');
                }}
              >
                <CheckCircle2 size={12} />
                Answer question
              </button>
            )}
          </div>

          {req.state === 'open' && isAnswerOpen && (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                paddingTop: 8,
                borderTop: '1px solid var(--border-subtle)',
              }}
            >
              {req.options && req.options.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {req.options.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      className="btn btn-secondary btn-xs"
                      disabled={submittingAnswerId === req.id}
                      onClick={() => void handleInlineAnswer(req.id, opt)}
                    >
                      {opt}
                    </button>
                  ))}
                </div>
              )}

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleInlineAnswer(req.id, inlineAnswerText);
                }}
                style={{ display: 'flex', gap: 6 }}
              >
                <input
                  type="text"
                  className="input input-sm"
                  value={inlineAnswerText}
                  onChange={(e) => setInlineAnswerText(e.target.value)}
                  placeholder={`Answer ${req.requesterName}…`}
                  aria-label={`Answer ${req.requesterName}`}
                  autoFocus
                  style={{ flex: 1 }}
                />
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={!inlineAnswerText.trim() || submittingAnswerId === req.id}
                >
                  <Send size={12} />
                  {submittingAnswerId === req.id ? 'Sending…' : 'Submit answer'}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setInlineAnswerOpenId(null)}
                >
                  Cancel
                </button>
              </form>
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderAssignmentStrip = (assignment: Assignment) => {
    const meta = assignmentStatusBadge(assignment.status);
    const isActive = ACTIVE_ASSIGNMENT_STATUSES.has(assignment.status);
    const expanded = Boolean(expandedActivities[assignment.id]);

    return (
      <div
        key={assignment.id}
        style={{
          marginTop: 8,
          borderRadius: 'var(--radius-md)',
          background: 'var(--bg-surface)',
          border: '1px solid var(--border-subtle)',
          padding: '8px 11px',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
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
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
            <Bot size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
            <span style={{ fontWeight: 600, fontSize: 12.5, color: 'var(--ink)' }}>
              {assignment.agentName}
            </span>
            <span className={meta.className}>
              {assignment.status === 'running' && (
                <Loader2 size={10} style={{ animation: 'spin 1s linear infinite' }} />
              )}
              {assignment.status === 'blocked' && <ShieldAlert size={10} />}
              {meta.label}
            </span>
            {assignment.lastStep && (
              <span
                className="truncate"
                style={{ fontSize: 12, color: 'var(--ink-muted)', maxWidth: 320 }}
              >
                {assignment.lastStep}
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {assignment.activities.length > 0 && (
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() =>
                  setExpandedActivities((prev) => ({
                    ...prev,
                    [assignment.id]: !prev[assignment.id],
                  }))
                }
              >
                {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                {assignment.activities.length}{' '}
                {assignment.activities.length === 1 ? 'step' : 'steps'}
              </button>
            )}

            {isActive && assignment.status !== 'stopping' && (
              <button
                type="button"
                className="btn btn-danger btn-xs"
                onClick={() => void stopAssignment(assignment.id, assignment.attemptId)}
              >
                <Square size={9} fill="currentColor" />
                Stop
              </button>
            )}
          </div>
        </div>

        {assignment.error && (
          <div style={{ fontSize: 12, color: 'var(--crimson)', lineHeight: 1.4 }}>
            {assignment.error}
          </div>
        )}

        {/* Live streaming text */}
        {isActive && assignment.streamText && (
          <div
            className="crew-markdown"
            style={{
              fontSize: 13,
              lineHeight: 1.55,
              padding: '8px 10px',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--bg-canvas)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--ink)',
            }}
            dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(assignment.streamText) }}
          />
        )}

        {/* Expandable real tool-call activity steps */}
        {expanded && assignment.activities.length > 0 && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 5,
              paddingTop: 6,
              borderTop: '1px solid var(--border-subtle)',
            }}
          >
            {assignment.activities.map((act) => (
              <div
                key={act.id}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 7,
                  fontSize: 11.5,
                  color: act.kind === 'error' ? 'var(--crimson)' : 'var(--ink-secondary)',
                }}
              >
                <span style={{ color: 'var(--ink-muted)', marginTop: 2, flexShrink: 0 }}>
                  {activityIcon(act)}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                    <span style={{ fontWeight: 500, color: 'var(--ink)' }}>{act.label}</span>
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)' }}>
                      {formatTime(act.timestamp)}
                    </span>
                  </div>
                  {act.detail && (
                    <pre
                      className="code-block"
                      style={{ margin: '3px 0 0', padding: '4px 7px', fontSize: 11, maxHeight: 110 }}
                    >
                      {act.detail}
                    </pre>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  if (!room) {
    return (
      <div className="panel">
        <div className="empty-state" style={{ flex: 1 }}>
          <div className="empty-state-icon">
            <MessageSquare size={20} />
          </div>
          <h3 className="empty-state-title">No room selected</h3>
          <p className="empty-state-desc">
            Select a session, channel, or direct message from the sidebar to collaborate with
            teammates and AI agents.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="panel"
      style={{
        height: '100%',
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {/* Scoped markdown styling & keyframes */}
      <style>{`
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        .crew-markdown > :first-child { margin-top: 0; }
        .crew-markdown > :last-child { margin-bottom: 0; }
        .crew-markdown p { margin: 0 0 8px; }
        .crew-markdown ul, .crew-markdown ol { margin: 4px 0 8px; padding-left: 20px; }
        .crew-markdown li { margin: 2px 0; }
        .crew-markdown h1, .crew-markdown h2, .crew-markdown h3, .crew-markdown h4 {
          margin: 12px 0 6px; font-weight: 600; line-height: 1.3; color: var(--ink);
        }
        .crew-markdown h1 { font-size: 1.25em; }
        .crew-markdown h2 { font-size: 1.12em; }
        .crew-markdown h3 { font-size: 1.03em; }
        .crew-markdown code {
          font-family: var(--font-mono);
          font-size: 0.9em;
          padding: 1px 5px;
          border-radius: var(--radius-xs);
          background: var(--bg-elevated);
          border: 1px solid var(--border-subtle);
        }
        .crew-markdown pre {
          margin: 8px 0;
          padding: 10px 12px;
          border-radius: var(--radius-sm);
          background: var(--bg-surface);
          border: 1px solid var(--border-subtle);
          overflow-x: auto;
        }
        .crew-markdown pre code {
          padding: 0; border: none; background: transparent; font-size: 12px;
        }
        .crew-markdown blockquote {
          margin: 6px 0; padding: 2px 12px;
          border-left: 3px solid var(--accent-border);
          color: var(--ink-secondary);
        }
        .crew-markdown table {
          border-collapse: collapse; width: 100%; margin: 8px 0; font-size: 12.5px;
        }
        .crew-markdown th, .crew-markdown td {
          border: 1px solid var(--border-subtle); padding: 5px 8px; text-align: left;
        }
        .crew-markdown th { background: var(--bg-surface); font-weight: 600; }
      `}</style>

      {/* Top Contextual Room Bar */}
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          padding: '8px 16px',
          background: 'var(--bg-surface)',
          borderBottom: '1px solid var(--border-subtle)',
          flexWrap: 'wrap',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
          <span style={{ color: 'var(--ink-muted)', display: 'inline-flex', alignItems: 'center' }}>
            {room.kind === 'session' ? (
              <GitBranch size={15} />
            ) : room.kind === 'channel' ? (
              <Hash size={15} />
            ) : (
              <User size={15} />
            )}
          </span>

          <h2
            style={{
              margin: 0,
              fontSize: 14,
              fontWeight: 600,
              color: 'var(--ink)',
            }}
          >
            {room.name}
          </h2>

          <span className="badge badge-muted" style={{ textTransform: 'capitalize' }}>
            {room.kind === 'dm' ? 'DM' : room.kind}
          </span>

          {room.kind === 'session' && room.branch && (
            <span className="badge badge-sky mono" title={`Git branch: ${room.branch}`}>
              <GitBranch size={10} />
              {room.branch}
            </span>
          )}

          {room.kind === 'session' && room.isMain && (
            <button
              type="button"
              disabled={!canWrite || togglingPlan}
              onClick={() => void handleTogglePlanModeHeader()}
              className={`badge ${room.planOnly ? 'badge-accent' : 'badge-muted'}`}
              style={{ cursor: canWrite ? 'pointer' : 'default' }}
              title="Toggle Plan Mode for the main session"
            >
              <ListChecks size={10} />
              {room.planOnly ? 'Plan mode' : 'Plan mode off'}
            </button>
          )}

          {/* Host status pill */}
          {hostIsActive ? (
            <span className="badge badge-emerald" title="Local agent host lease is active">
              <span className="status-dot is-emerald" style={{ width: 6, height: 6 }} />
              Host active{hostGeneration ? ` · gen ${hostGeneration}` : ''}
            </span>
          ) : (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <span className="badge badge-amber">
                <span className="status-dot is-amber" style={{ width: 6, height: 6 }} />
                Host offline
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                disabled={startingHost}
                onClick={() => void handleStartHost()}
              >
                <Play size={10} />
                {startingHost ? 'Starting…' : 'Start host'}
              </button>
            </span>
          )}
        </div>

        {/* Right quick triggers: Runs, People, Decisions */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setDockOpen(true);
              setDockTab('runs');
            }}
            title="Inspect live agent runs"
          >
            <Activity size={13} />
            Runs
            {activeRunCount > 0 && <span className="badge badge-accent">{activeRunCount}</span>}
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setPeopleDrawerOpen(true)}
            title="People & agents in this room"
          >
            <Users size={13} />
            People
            {members.length > 0 && <span className="badge badge-muted">{members.length}</span>}
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => openSpecialTab('decisions')}
            title="View project decisions"
          >
            <Scale size={13} />
            Decisions
            {decisions.length > 0 && <span className="badge badge-muted">{decisions.length}</span>}
          </button>
        </div>
      </header>

      {/* Banners stack (W17 Connection/Outbox & W21 Host Offline) */}
      {(showConnectionBanner || !hostIsActive) && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            padding: '8px 16px 0',
            flexShrink: 0,
          }}
        >
          {/* W17 Reconnecting / Disconnected + queued outbox */}
          {showConnectionBanner && (
            <div role="status" className="banner banner-amber" style={{ flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
                <WifiOff size={15} style={{ color: 'var(--amber)', flexShrink: 0 }} />
                <div style={{ flex: 1 }}>
                  <strong>
                    {connectionState === 'reconnecting'
                      ? 'Reconnecting to room stream…'
                      : connectionState === 'disconnected'
                        ? 'Disconnected from room stream'
                        : 'Some queued messages failed to deliver'}
                  </strong>{' '}
                  {roomOutbox.length > 0 &&
                    `(${roomOutbox.length} queued ${roomOutbox.length === 1 ? 'message' : 'messages'} waiting to sync)`}
                </div>
              </div>

              {roomOutbox.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5, width: '100%' }}>
                  {roomOutbox.map((entry) => (
                    <div
                      key={entry.clientMessageId}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '5px 9px',
                        borderRadius: 'var(--radius-sm)',
                        background: 'var(--bg-surface)',
                        border: '1px solid var(--border-subtle)',
                        fontSize: 12,
                      }}
                    >
                      <span className="truncate" style={{ flex: 1, color: 'var(--ink)' }}>
                        {entry.input.text || '(attachment message)'}
                        {entry.error ? ` — ${entry.error}` : ''}
                      </span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        onClick={() => void retryOutboxEntry(entry.clientMessageId)}
                      >
                        <RefreshCw size={11} />
                        Retry
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* W21 Host offline banner */}
          {!hostIsActive && (
            <div
              className="banner"
              style={{
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <AlertTriangle size={14} style={{ color: 'var(--amber)', flexShrink: 0 }} />
                <span>
                  <strong>Local agent host is offline.</strong> Room transcript remains readable and
                  human chat stays active — start the host to run AI agents or apply edits.
                </span>
              </div>
              <button
                type="button"
                className="btn btn-primary btn-xs"
                disabled={startingHost}
                onClick={() => void handleStartHost()}
              >
                <Play size={11} />
                {startingHost ? 'Starting host…' : 'Start local host'}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Chronological Message Feed */}
      <div
        ref={feedRef}
        onScroll={handleFeedScroll}
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          padding: '20px 24px 18px',
        }}
      >
        <div
          style={{
            maxWidth: 760,
            margin: '0 auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 18,
          }}
        >
          {feedMessages.length === 0 && roomOutbox.length === 0 ? (
            /* Clean zero-fake-data empty state */
            <div className="empty-state" style={{ padding: '56px 24px' }}>
              <div className="empty-state-icon">
                <Sparkles size={20} style={{ color: 'var(--accent)' }} />
              </div>
              <h3 className="empty-state-title">
                {room.kind === 'session'
                  ? `Start collaborating in ${room.name}`
                  : `Welcome to ${room.name}`}
              </h3>
              <p className="empty-state-desc">
                {effectiveAgents.length > 0
                  ? 'Chat directly with teammates, or type @ in the composer to summon a configured agent or saved team.'
                  : 'Chat with teammates here now, or configure an AI provider and agent to start running coding sessions.'}
              </p>
              {effectiveAgents.length === 0 && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => openSpecialTab('teams')}
                >
                  <Bot size={13} />
                  Configure an agent
                </button>
              )}
            </div>
          ) : (
            <>
              {feedMessages.map((msg) => {
                const isSelf = msg.authorKind === 'human' && msg.authorId === accountId;
                const isAgent = msg.authorKind === 'agent';
                const isSystem = msg.authorKind === 'system';

                const msgAssignments = assignmentsByMessageId.get(msg.id) ?? [];
                const msgQuestions = requestsByMessageId.get(msg.id) ?? [];
                const msgProposals = proposalsByMessageId.get(msg.id) ?? [];

                const parsedPlan =
                  room.isMain &&
                  room.planOnly &&
                  isAgent &&
                  (msg.purpose === 'final' || msg.purpose === 'answer')
                    ? parsePlanFromText(msg.text)
                    : null;

                const isPromotingThis = promoteDraft?.sourceMessageId === msg.id;

                if (isSystem) {
                  return (
                    <div
                      key={msg.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 8,
                        fontSize: 12,
                        color: 'var(--ink-muted)',
                        padding: '4px 0',
                      }}
                    >
                      <span style={{ height: 1, flex: 1, background: 'var(--border-subtle)' }} />
                      <span>{msg.text}</span>
                      <span style={{ fontSize: 11, color: 'var(--ink-faint)' }}>
                        {formatTime(msg.createdAt)}
                      </span>
                      <span style={{ height: 1, flex: 1, background: 'var(--border-subtle)' }} />
                    </div>
                  );
                }

                return (
                  <article
                    key={msg.id}
                    style={{
                      display: 'flex',
                      gap: 11,
                      alignItems: 'flex-start',
                    }}
                  >
                    {/* Author Avatar */}
                    <div
                      className="avatar"
                      style={{
                        background: isAgent
                          ? 'var(--accent-soft)'
                          : avatarColorFor(msg.authorId || msg.authorName),
                        color: isAgent ? 'var(--accent)' : '#ffffff',
                        border: isAgent ? '1px solid var(--accent-border)' : 'none',
                        marginTop: 2,
                      }}
                    >
                      {isAgent ? <Bot size={14} /> : initialsOf(msg.authorName)}
                    </div>

                    {/* Message Body Column */}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      {/* Author Header + Badges + Recipients + Timestamp */}
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          flexWrap: 'wrap',
                          marginBottom: 4,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--ink)' }}>
                            {msg.authorName}
                          </span>
                          {isAgent && <span className="badge badge-accent">Agent</span>}
                          {isSelf && <span className="badge badge-muted">You</span>}
                          {msg.resolvesRequestId && (
                            <span className="badge badge-emerald">Answered question</span>
                          )}

                          {/* Explicit team selection chips */}
                          {msg.teamSelections.map((ts) => {
                            const team = teamsById.get(ts.teamId);
                            return (
                              <span
                                key={`${ts.teamId}:${ts.revision}`}
                                className="badge badge-accent"
                              >
                                <Users size={10} />
                                Team: {team?.name ?? ts.teamId}
                              </span>
                            );
                          })}

                          {/* Explicit agent recipient chips */}
                          {msg.recipients.map((rid) => {
                            const agent = agentsById.get(rid);
                            return (
                              <span key={rid} className="badge">
                                <AtSign size={10} />
                                {agent?.name ?? rid}
                              </span>
                            );
                          })}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span style={{ fontSize: 11, color: 'var(--ink-faint)' }}>
                            {formatTime(msg.createdAt)}
                          </span>

                          {/* W16 Promote to decision trigger */}
                          {(msg.purpose === 'final' ||
                            msg.purpose === 'answer' ||
                            msg.purpose === 'request') &&
                            activeProject && (
                              <button
                                type="button"
                                className="btn btn-ghost btn-xs"
                                onClick={() =>
                                  setPromoteDraft(
                                    isPromotingThis
                                      ? null
                                      : {
                                          sourceMessageId: msg.id,
                                          title: firstLineTitle(msg.text),
                                          body: msg.text,
                                          audience: 'project',
                                        },
                                  )
                                }
                                title="Promote this message to a durable project decision"
                              >
                                <BookOpen size={11} />
                                Promote to decision
                              </button>
                            )}
                        </div>
                      </div>

                      {/* Rendered sanitized Markdown */}
                      {msg.text && (
                        <div
                          className="crew-markdown"
                          style={{
                            fontSize: 13.5,
                            lineHeight: 1.6,
                            color: 'var(--ink)',
                            wordBreak: 'break-word',
                          }}
                          dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(msg.text) }}
                        />
                      )}

                      {/* Attachments */}
                      {msg.attachments.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                          {msg.attachments.map((att) => (
                            <button
                              key={att.id}
                              type="button"
                              className="btn btn-secondary btn-xs"
                              onClick={() => {
                                if (att.relativePath) {
                                  openFileTab(att.relativePath, checkoutPath);
                                }
                              }}
                              title={att.relativePath || att.name}
                            >
                              <FileCode2 size={11} style={{ color: 'var(--accent)' }} />
                              <span className="mono">{att.relativePath || att.name}</span>
                            </button>
                          ))}
                        </div>
                      )}

                      {/* W16 Inline Promote to Decision Form */}
                      {isPromotingThis && promoteDraft && (
                        <form
                          onSubmit={(e) => void handlePromoteSubmit(e)}
                          className="card-elevated"
                          style={{
                            marginTop: 10,
                            padding: 12,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 8,
                            borderColor: 'var(--accent-border)',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                            }}
                          >
                            <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ink)' }}>
                              Promote to Decision
                            </span>
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-xs"
                              onClick={() => setPromoteDraft(null)}
                              aria-label="Cancel decision promotion"
                            >
                              <X size={12} />
                            </button>
                          </div>

                          <input
                            type="text"
                            className="input input-sm"
                            value={promoteDraft.title}
                            onChange={(e) =>
                              setPromoteDraft((prev) =>
                                prev ? { ...prev, title: e.target.value } : null,
                              )
                            }
                            placeholder="Decision title"
                            required
                          />

                          <textarea
                            className="textarea"
                            rows={3}
                            value={promoteDraft.body}
                            onChange={(e) =>
                              setPromoteDraft((prev) =>
                                prev ? { ...prev, body: e.target.value } : null,
                              )
                            }
                            placeholder="Decision rationale and outcome"
                            required
                          />

                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              flexWrap: 'wrap',
                            }}
                          >
                            <select
                              className="select select-sm"
                              style={{ width: 'auto', minWidth: 160 }}
                              value={promoteDraft.audience}
                              onChange={(e) =>
                                setPromoteDraft((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        audience: e.target.value as 'project' | 'room',
                                      }
                                    : null,
                                )
                              }
                            >
                              <option value="project">Project-wide decision</option>
                              <option value="room">Room-scoped decision</option>
                            </select>

                            <div style={{ display: 'flex', gap: 6 }}>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                onClick={() => setPromoteDraft(null)}
                              >
                                Cancel
                              </button>
                              <button
                                type="submit"
                                className="btn btn-primary btn-sm"
                                disabled={
                                  promoting ||
                                  !promoteDraft.title.trim() ||
                                  !promoteDraft.body.trim()
                                }
                              >
                                {promoting ? 'Saving…' : 'Save decision'}
                              </button>
                            </div>
                          </div>
                        </form>
                      )}

                      {/* Live per-agent assignments for this message */}
                      {msgAssignments.map(renderAssignmentStrip)}

                      {/* Open Questions linked to this message */}
                      {msgQuestions.map(renderQuestionCard)}

                      {/* Change Proposals linked to this message */}
                      {msgProposals.map((proposal) => (
                        <ProposalCard
                          key={proposal.id}
                          proposal={proposal}
                          canApprove={canApprove}
                          lastSentAt={lastSentAt}
                          isKeyboardVoteTarget={proposal.id === latestProposedId}
                        />
                      ))}

                      {/* W18 Plan Card when a planOnly main session answer parses cleanly */}
                      {parsedPlan && (
                        <PlanCard
                          planKey={`${room.id}:${msg.id}`}
                          plan={parsedPlan}
                          planText={msg.text}
                        />
                      )}
                    </div>
                  </article>
                );
              })}

              {/* Any unlinked open questions or proposals still surface cleanly */}
              {unlinkedRequests.map(renderQuestionCard)}
              {unlinkedProposals.map((proposal) => (
                <ProposalCard
                  key={proposal.id}
                  proposal={proposal}
                  canApprove={canApprove}
                  lastSentAt={lastSentAt}
                  isKeyboardVoteTarget={proposal.id === latestProposedId}
                />
              ))}

              {/* Local outbox rows (Pending sync / Failed — Retry) */}
              {roomOutbox.map((entry) => (
                <article
                  key={entry.clientMessageId}
                  style={{
                    display: 'flex',
                    gap: 11,
                    alignItems: 'flex-start',
                    opacity: entry.status === 'failed' ? 1 : 0.72,
                  }}
                >
                  <div
                    className="avatar"
                    style={{
                      background: avatarColorFor(session?.account.id ?? 'you'),
                      marginTop: 2,
                    }}
                  >
                    {initialsOf(session?.account.displayName || 'You')}
                  </div>

                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        marginBottom: 4,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontWeight: 600, fontSize: 13.5 }}>
                          {session?.account.displayName || 'You'}
                        </span>
                        <span
                          className={`badge ${entry.status === 'failed' ? 'badge-crimson' : 'badge-amber'}`}
                        >
                          {entry.status === 'failed' ? (
                            'Failed to send'
                          ) : (
                            <>
                              <Clock size={10} />
                              Pending sync…
                            </>
                          )}
                        </span>
                      </div>

                      {entry.status === 'failed' && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={() => void retryOutboxEntry(entry.clientMessageId)}
                        >
                          <RefreshCw size={11} />
                          Retry
                        </button>
                      )}
                    </div>

                    <div
                      style={{
                        fontSize: 13.5,
                        lineHeight: 1.55,
                        color: 'var(--ink)',
                        whiteSpace: 'pre-wrap',
                      }}
                    >
                      {entry.input.text}
                    </div>

                    {entry.error && (
                      <div style={{ marginTop: 4, fontSize: 12, color: 'var(--crimson)' }}>
                        {entry.error}
                      </div>
                    )}
                  </div>
                </article>
              ))}
            </>
          )}
        </div>
      </div>

      {/* Floating Bottom Composer */}
      <Composer onMessageSent={() => setLastSentAt(Date.now())} />
    </div>
  );
}
