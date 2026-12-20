import React, { useEffect, useMemo, useState } from 'react';
import type { JSX } from 'react';
import {
  Activity,
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  HelpCircle,
  Loader2,
  MessageSquare,
  Send,
  ShieldAlert,
  Square,
  Terminal as TerminalIcon,
  Wrench,
  Zap,
} from 'lucide-react';
import { useCrewStore } from '../../lib/store';
import type { ActivityEntry, Assignment, AssignmentStatus } from '../../../shared/contracts';

const ACTIVE_STATUSES = new Set<AssignmentStatus>(['queued', 'running', 'waiting', 'stopping']);

function formatElapsed(startedAt?: number, finishedAt?: number, now = Date.now()): string {
  if (!startedAt) return '0s';
  const end = finishedAt ?? now;
  const sec = Math.max(0, Math.floor((end - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

function formatClock(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function statusMeta(status: AssignmentStatus, isDark: boolean): {
  label: string;
  color: string;
  bg: string;
} {
  switch (status) {
    case 'queued':
      return {
        label: 'Queued',
        color: isDark ? '#a8a6b5' : '#635d52',
        bg: isDark ? 'rgba(168,166,181,0.14)' : 'rgba(99,93,82,0.12)',
      };
    case 'running':
      return {
        label: 'Running',
        color: isDark ? '#79a8f2' : '#255bb0',
        bg: isDark ? 'rgba(121,168,242,0.16)' : 'rgba(37,91,176,0.12)',
      };
    case 'waiting':
      return {
        label: 'Waiting',
        color: isDark ? '#f0ca86' : '#96610c',
        bg: isDark ? 'rgba(240,202,134,0.16)' : 'rgba(150,97,12,0.12)',
      };
    case 'stopping':
      return {
        label: 'Stopping',
        color: isDark ? '#e88da8' : '#b2365d',
        bg: isDark ? 'rgba(232,141,168,0.16)' : 'rgba(178,54,93,0.12)',
      };
    case 'completed':
      return {
        label: 'Completed',
        color: isDark ? '#68c98f' : '#217548',
        bg: isDark ? 'rgba(104,201,143,0.15)' : 'rgba(33,117,72,0.12)',
      };
    case 'stopped':
      return {
        label: 'Stopped',
        color: isDark ? '#a8a6b5' : '#635d52',
        bg: isDark ? 'rgba(168,166,181,0.14)' : 'rgba(99,93,82,0.12)',
      };
    case 'blocked':
      return {
        label: 'Blocked',
        color: isDark ? '#f0ca86' : '#96610c',
        bg: isDark ? 'rgba(240,202,134,0.16)' : 'rgba(150,97,12,0.12)',
      };
    case 'failed':
      return {
        label: 'Failed',
        color: isDark ? '#f28c92' : '#b83242',
        bg: isDark ? 'rgba(242,140,146,0.16)' : 'rgba(184,50,66,0.12)',
      };
  }
}

function activityIcon(entry: ActivityEntry) {
  switch (entry.kind) {
    case 'tool_call':
      return <Wrench size={11} />;
    case 'tool_result':
      return <TerminalIcon size={11} />;
    case 'plan':
      return <Zap size={11} />;
    case 'error':
      return <AlertCircle size={11} />;
    case 'notice':
      return <MessageSquare size={11} />;
    case 'thinking':
    default:
      return <Activity size={11} />;
  }
}

export function AgentRunPanel(): JSX.Element {
  const {
    roomSnapshot,
    agents,
    hostStatus,
    prefs,
    stopAssignment,
    steerAssignment,
    startHostForActiveRoom,
    setActiveThreadRequestId,
    openSpecialTab,
  } = useCrewStore();

  const isDark = prefs.theme !== 'light';
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [steerDrafts, setSteerDrafts] = useState<Record<string, string>>({});
  const [steeringId, setSteeringId] = useState<string | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [now, setNow] = useState<number>(() => Date.now());

  const assignments = useMemo(() => roomSnapshot?.assignments ?? [], [roomSnapshot]);
  const openRequests = useMemo(() => roomSnapshot?.openRequests ?? [], [roomSnapshot]);
  const proposals = useMemo(() => roomSnapshot?.proposals ?? [], [roomSnapshot]);

  const { activeRuns, recentRuns } = useMemo(() => {
    const active: Assignment[] = [];
    const recent: Assignment[] = [];
    const sorted = [...assignments].sort((a, b) => {
      const ta = a.startedAt ?? a.finishedAt ?? 0;
      const tb = b.startedAt ?? b.finishedAt ?? 0;
      return tb - ta;
    });
    for (const item of sorted) {
      if (ACTIVE_STATUSES.has(item.status)) {
        active.push(item);
      } else {
        recent.push(item);
      }
    }
    return { activeRuns: active, recentRuns: recent };
  }, [assignments]);

  // Live 1s elapsed timer only while active runs exist
  useEffect(() => {
    if (activeRuns.length === 0) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeRuns.length]);

  const palette = isDark
    ? {
        bg: 'var(--bg-canvas, oklch(0.145 0.004 285))',
        surface: 'var(--bg-subtle, #1c1c21)',
        surface2: 'var(--bg-elevated, #24242b)',
        border: 'var(--border-subtle, rgba(255,255,255,0.09))',
        text: 'var(--ink, #eeedf2)',
        secondary: 'var(--ink-secondary, #b5b3c0)',
        muted: 'var(--ink-muted, #848290)',
        accent: 'var(--accent-solid, oklch(0.59 0.17 354))',
        danger: 'var(--crimson, #f28c92)',
        amber: 'var(--amber, #f0ca86)',
        green: 'var(--emerald, #68c98f)',
      }
    : {
        bg: 'var(--bg-canvas, oklch(0.96 0.008 82))',
        surface: 'var(--bg-subtle, #f6f2e9)',
        surface2: 'var(--bg-elevated, #fbf9f4)',
        border: 'var(--border-subtle, rgba(38,35,30,0.12))',
        text: 'var(--ink, #23201b)',
        secondary: 'var(--ink-secondary, #504a40)',
        muted: 'var(--ink-muted, #787165)',
        accent: 'var(--accent-solid, oklch(0.51 0.17 358))',
        danger: 'var(--crimson, #b83242)',
        amber: 'var(--amber, #96610c)',
        green: 'var(--emerald, #217548)',
      };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleSteer = async (assignment: Assignment) => {
    const text = (steerDrafts[assignment.id] ?? '').trim();
    if (!text || steeringId === assignment.id) return;
    setSteeringId(assignment.id);
    try {
      await steerAssignment(assignment.id, text);
      setSteerDrafts((prev) => ({ ...prev, [assignment.id]: '' }));
    } finally {
      setSteeringId(null);
    }
  };

  const handleStop = async (assignment: Assignment) => {
    if (stoppingId === assignment.id) return;
    setStoppingId(assignment.id);
    try {
      await stopAssignment(assignment.id, assignment.attemptId);
    } finally {
      setStoppingId(null);
    }
  };

  const renderRunCard = (assignment: Assignment) => {
    const meta = statusMeta(assignment.status, isDark);
    const isActive = ACTIVE_STATUSES.has(assignment.status);
    const isExpanded = Boolean(expandedIds[assignment.id]);
    const linkedOpenReq = openRequests.find(
      (r) => r.assignmentId === assignment.id && r.state === 'open',
    );
    const pendingProposals = proposals.filter(
      (p) => p.assignmentId === assignment.id && p.status === 'proposed',
    );
    const steerValue = steerDrafts[assignment.id] ?? '';
    const totalTokens = assignment.usage
      ? assignment.usage.inputTokens + assignment.usage.outputTokens
      : 0;
    const contextPct =
      assignment.usage?.contextWindow && assignment.usage.contextWindow > 0
        ? Math.min(100, Math.round((totalTokens / assignment.usage.contextWindow) * 100))
        : null;

    return (
      <article
        key={assignment.id}
        style={{
          background: palette.surface,
          border: `1px solid ${palette.border}`,
          borderRadius: 10,
          padding: 12,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        {/* Top row */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
            <Bot size={14} style={{ color: meta.color, flexShrink: 0 }} />
            <span
              style={{
                fontWeight: 600,
                fontSize: 13,
                color: palette.text,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {assignment.agentName}
            </span>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 11,
                fontWeight: 600,
                padding: '2px 7px',
                borderRadius: 999,
                background: meta.bg,
                color: meta.color,
                flexShrink: 0,
              }}
            >
              {assignment.status === 'running' && (
                <Loader2 size={10} style={{ animation: 'spin 1s linear infinite' }} />
              )}
              {assignment.status === 'completed' && <CheckCircle2 size={10} />}
              {assignment.status === 'blocked' && <ShieldAlert size={10} />}
              {meta.label}
            </span>
          </div>

          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 11,
              fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
              color: palette.muted,
              flexShrink: 0,
            }}
          >
            <Clock size={11} />
            <span>{formatElapsed(assignment.startedAt, assignment.finishedAt, now)}</span>
            {assignment.attemptNumber > 1 && <span>#{assignment.attemptNumber}</span>}
          </div>
        </div>

        {/* Current step / Error */}
        {assignment.lastStep && (
          <div
            style={{
              fontSize: 12,
              color: palette.secondary,
              lineHeight: 1.45,
              wordBreak: 'break-word',
            }}
          >
            {assignment.lastStep}
          </div>
        )}

        {assignment.error && (
          <div
            style={{
              fontSize: 12,
              color: palette.danger,
              background: isDark ? 'rgba(242,140,146,0.1)' : 'rgba(184,50,66,0.08)',
              borderRadius: 6,
              padding: '6px 8px',
              lineHeight: 1.4,
            }}
          >
            {assignment.error}
          </div>
        )}

        {/* Linked open question or pending proposal pills */}
        {(linkedOpenReq || pendingProposals.length > 0) && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {linkedOpenReq && (
              <button
                type="button"
                onClick={() => setActiveThreadRequestId(linkedOpenReq.id)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  padding: '3px 8px',
                  borderRadius: 6,
                  border: `1px solid ${palette.border}`,
                  background: isDark ? 'rgba(240,202,134,0.12)' : 'rgba(150,97,12,0.1)',
                  color: palette.amber,
                  fontSize: 11.5,
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                <HelpCircle size={12} />
                Open question — Answer
              </button>
            )}
            {pendingProposals.length > 0 && (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '3px 8px',
                  borderRadius: 6,
                  background: palette.surface2,
                  color: palette.accent,
                  fontSize: 11.5,
                  fontWeight: 500,
                }}
              >
                {pendingProposals.length} pending{' '}
                {pendingProposals.length === 1 ? 'proposal' : 'proposals'}
              </span>
            )}
          </div>
        )}

        {/* Live stream preview when active */}
        {isActive && assignment.streamText && (
          <div
            style={{
              fontSize: 11.5,
              fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
              color: palette.secondary,
              background: palette.surface2,
              border: `1px solid ${palette.border}`,
              borderRadius: 6,
              padding: '6px 8px',
              maxHeight: 84,
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {assignment.streamText.slice(-360)}
          </div>
        )}

        {/* Usage & Metadata */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            fontSize: 11,
            color: palette.muted,
          }}
        >
          <span style={{ fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace' }}>
            {assignment.usage
              ? `${formatTokens(assignment.usage.inputTokens)} in · ${formatTokens(assignment.usage.outputTokens)} out${contextPct !== null ? ` (${contextPct}%)` : ''}`
              : `gen ${assignment.hostGeneration}`}
          </span>

          <button
            type="button"
            onClick={() => toggleExpand(assignment.id)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              background: 'none',
              border: 'none',
              padding: 0,
              color: palette.secondary,
              fontSize: 11.5,
              cursor: 'pointer',
            }}
          >
            {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            Activity ({assignment.activities.length})
          </button>
        </div>

        {/* Expandable activity timeline */}
        {isExpanded && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              paddingTop: 6,
              borderTop: `1px solid ${palette.border}`,
            }}
          >
            {assignment.activities.length === 0 ? (
              <div style={{ fontSize: 11.5, color: palette.muted }}>No activity entries recorded yet.</div>
            ) : (
              assignment.activities.map((act) => (
                <div
                  key={act.id}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 7,
                    fontSize: 11.5,
                    color: act.kind === 'error' ? palette.danger : palette.secondary,
                  }}
                >
                  <span style={{ marginTop: 2, color: palette.muted, flexShrink: 0 }}>
                    {activityIcon(act)}
                  </span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                      <span style={{ fontWeight: 500, color: palette.text, wordBreak: 'break-word' }}>
                        {act.label}
                      </span>
                      <span
                        style={{
                          fontSize: 10.5,
                          color: palette.muted,
                          fontFamily: 'ui-monospace, monospace',
                          flexShrink: 0,
                        }}
                      >
                        {formatClock(act.timestamp)}
                      </span>
                    </div>
                    {act.detail && (
                      <pre
                        style={{
                          margin: '3px 0 0',
                          padding: '4px 6px',
                          borderRadius: 5,
                          background: palette.surface2,
                          fontSize: 11,
                          fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                          maxHeight: 110,
                          overflow: 'auto',
                        }}
                      >
                        {act.detail}
                      </pre>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {/* Active run controls: Steer + Stop */}
        {isActive && assignment.status !== 'stopping' && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              paddingTop: 6,
              borderTop: `1px solid ${palette.border}`,
            }}
          >
            <input
              type="text"
              value={steerValue}
              onChange={(e) =>
                setSteerDrafts((prev) => ({ ...prev, [assignment.id]: e.target.value }))
              }
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSteer(assignment);
                }
              }}
              placeholder={`Steer ${assignment.agentName}…`}
              aria-label={`Steer ${assignment.agentName}`}
              style={{
                flex: 1,
                minWidth: 0,
                height: 28,
                padding: '0 8px',
                borderRadius: 6,
                border: `1px solid ${palette.border}`,
                background: palette.surface2,
                color: palette.text,
                fontSize: 12,
                outline: 'none',
              }}
            />
            <button
              type="button"
              disabled={!steerValue.trim() || steeringId === assignment.id}
              onClick={() => void handleSteer(assignment)}
              title="Send steering instruction"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                height: 28,
                padding: '0 9px',
                borderRadius: 6,
                border: `1px solid ${palette.border}`,
                background: steerValue.trim() ? palette.accent : 'transparent',
                color: steerValue.trim() ? '#fff' : palette.muted,
                fontSize: 11.5,
                fontWeight: 500,
                cursor: steerValue.trim() ? 'pointer' : 'not-allowed',
                flexShrink: 0,
              }}
            >
              <Send size={11} />
              Steer
            </button>
            <button
              type="button"
              disabled={stoppingId === assignment.id}
              onClick={() => void handleStop(assignment)}
              title="Stop this agent run"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                height: 28,
                padding: '0 9px',
                borderRadius: 6,
                border: `1px solid ${isDark ? 'rgba(242,140,146,0.35)' : 'rgba(184,50,66,0.3)'}`,
                background: isDark ? 'rgba(242,140,146,0.12)' : 'rgba(184,50,66,0.08)',
                color: palette.danger,
                fontSize: 11.5,
                fontWeight: 600,
                cursor: stoppingId === assignment.id ? 'wait' : 'pointer',
                flexShrink: 0,
              }}
            >
              <Square size={10} fill="currentColor" />
              Stop
            </button>
          </div>
        )}
      </article>
    );
  };

  if (!roomSnapshot) {
    return (
      <div
        style={{
          padding: 20,
          color: palette.muted,
          fontSize: 13,
          textAlign: 'center',
        }}
      >
        Select a room to inspect live agent runs.
      </div>
    );
  }

  const lease = roomSnapshot.hostLease;
  const roomHostStatus =
    hostStatus && hostStatus.roomId === roomSnapshot.room.id ? hostStatus : null;
  const leaseStatus = lease?.status as string | undefined;
  const leaseActive = leaseStatus === 'active';
  const localHostAhead = Boolean(
    roomHostStatus?.running &&
      (!lease ||
        (typeof roomHostStatus.generation === 'number' &&
          roomHostStatus.generation > lease.generation)),
  );
  const hostActive = leaseActive || localHostAhead;
  const hostGeneration = leaseActive
    ? (lease?.generation ?? roomHostStatus?.generation ?? 1)
    : (roomHostStatus?.generation ?? lease?.generation ?? 1);
  const hostOfflineLabel =
    leaseStatus === 'revoked'
      ? 'Host lease revoked'
      : leaseStatus === 'expired'
        ? 'Host lease expired'
        : leaseStatus === 'released'
          ? 'Host lease released'
          : 'Local host offline';

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        padding: 12,
        height: '100%',
        overflow: 'auto',
        color: palette.text,
      }}
    >
      <style>{`@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`}</style>
      {/* Host status summary bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '8px 10px',
          borderRadius: 8,
          background: palette.surface,
          border: `1px solid ${palette.border}`,
          fontSize: 12,
        }}
        title={!hostActive && roomHostStatus?.lastError ? roomHostStatus.lastError : undefined}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: '50%',
              background: hostActive
                ? palette.green
                : leaseStatus === 'revoked'
                  ? palette.danger
                  : palette.amber,
              flexShrink: 0,
            }}
          />
          <span style={{ fontWeight: 500, color: palette.text }}>
            {hostActive ? `Host active · gen ${hostGeneration}` : hostOfflineLabel}
          </span>
        </div>
        {!hostActive && (
          <button
            type="button"
            onClick={() => void startHostForActiveRoom()}
            style={{
              padding: '3px 8px',
              borderRadius: 6,
              border: `1px solid ${palette.border}`,
              background: palette.surface2,
              color: palette.text,
              fontSize: 11.5,
              fontWeight: 500,
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            Start host
          </button>
        )}
      </div>

      {assignments.length === 0 ? (
        <div
          style={{
            padding: '28px 16px',
            textAlign: 'center',
            borderRadius: 10,
            border: `1px dashed ${palette.border}`,
            color: palette.muted,
            fontSize: 12.5,
            lineHeight: 1.55,
          }}
        >
          <Bot size={22} style={{ margin: '0 auto 8px', opacity: 0.6 }} />
          <div style={{ color: palette.text, fontWeight: 600, marginBottom: 4 }}>
            No agent runs in this room yet
          </div>
          <div>
            {agents.length > 0
              ? 'Mention an agent with @ in the composer to assign work and track live steps here.'
              : 'Configure your first agent in Teams & Agents to run real AI coding sessions.'}
          </div>
          {agents.length === 0 && (
            <button
              type="button"
              onClick={() => openSpecialTab('teams')}
              style={{
                marginTop: 10,
                padding: '5px 10px',
                borderRadius: 6,
                border: `1px solid ${palette.border}`,
                background: palette.surface,
                color: palette.text,
                fontSize: 12,
                fontWeight: 500,
                cursor: 'pointer',
              }}
            >
              Configure agents
            </button>
          )}
        </div>
      ) : (
        <>
          {activeRuns.length > 0 && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <h3
                style={{
                  margin: 0,
                  fontSize: 11,
                  fontWeight: 600,
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                  color: palette.muted,
                }}
              >
                Active ({activeRuns.length})
              </h3>
              {activeRuns.map(renderRunCard)}
            </section>
          )}

          {recentRuns.length > 0 && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <h3
                style={{
                  margin: 0,
                  fontSize: 11,
                  fontWeight: 600,
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                  color: palette.muted,
                }}
              >
                Recent ({recentRuns.length})
              </h3>
              {recentRuns.map(renderRunCard)}
            </section>
          )}
        </>
      )}
    </div>
  );
}
