import React, { useEffect, useMemo, useState } from 'react';
import type { JSX } from 'react';
import {
  Bot,
  CheckCircle2,
  CornerDownRight,
  HelpCircle,
  MessageSquare,
  Send,
  X,
} from 'lucide-react';
import { useCrewStore } from '../../lib/store';
import { renderSafeMarkdown } from '../../lib/markdown';

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function ThreadDrawer({
  requestId,
  onClose,
}: {
  requestId: string;
  onClose: () => void;
}): JSX.Element {
  const { roomSnapshot, prefs, sendMessage, answerQuestion } = useCrewStore();
  const isDark = prefs.theme !== 'light';

  const [discussionText, setDiscussionText] = useState('');
  const [answerText, setAnswerText] = useState('');
  const [sendingDiscussion, setSendingDiscussion] = useState(false);
  const [submittingAnswer, setSubmittingAnswer] = useState(false);

  const request = useMemo(
    () => roomSnapshot?.openRequests.find((r) => r.id === requestId) ?? null,
    [roomSnapshot, requestId],
  );

  const threadReplies = useMemo(() => {
    if (!roomSnapshot || !request) return [];
    return roomSnapshot.messages
      .filter(
        (m) =>
          m.parentMessageId === request.messageId ||
          m.resolvesRequestId === request.id,
      )
      .sort((a, b) => a.sequence - b.sequence || a.createdAt - b.createdAt);
  }, [roomSnapshot, request]);

  const resolverName = useMemo(() => {
    if (!request?.resolvedByAccountId || !roomSnapshot) return null;
    const member = roomSnapshot.members.find(
      (m) => m.participantId === request.resolvedByAccountId,
    );
    return member?.displayName ?? null;
  }, [request, roomSnapshot]);

  // Close drawer on Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleSendDiscussion = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = discussionText.trim();
    if (!trimmed || !request || sendingDiscussion) return;
    setSendingDiscussion(true);
    try {
      await sendMessage({
        clientMessageId: crypto.randomUUID(),
        text: trimmed,
        purpose: 'discussion',
        parentMessageId: request.messageId,
      });
      setDiscussionText('');
    } finally {
      setSendingDiscussion(false);
    }
  };

  const handleSubmitAnswer = async (textOverride?: string) => {
    const finalAnswer = (textOverride ?? answerText).trim();
    if (!finalAnswer || !request || request.state !== 'open' || submittingAnswer) return;
    setSubmittingAnswer(true);
    try {
      await answerQuestion(request.id, finalAnswer);
      setAnswerText('');
    } finally {
      setSubmittingAnswer(false);
    }
  };

  const palette = isDark
    ? {
        backdrop: 'var(--bg-overlay, rgba(0, 0, 0, 0.45))',
        bg: 'var(--bg-surface, #19191e)',
        surface: 'var(--bg-elevated, #222228)',
        border: 'var(--border, rgba(255,255,255,0.1))',
        text: 'var(--ink, #eeedf2)',
        secondary: 'var(--ink-secondary, #b5b3c0)',
        muted: 'var(--ink-muted, #848290)',
        accent: 'var(--accent-solid, oklch(0.59 0.17 354))',
        amber: 'var(--amber, #f0ca86)',
        amberBg: 'var(--amber-soft, rgba(240, 202, 134, 0.14))',
        green: 'var(--emerald, #68c98f)',
        greenBg: 'var(--emerald-soft, rgba(104, 201, 143, 0.14))',
      }
    : {
        backdrop: 'var(--bg-overlay, rgba(30, 26, 20, 0.25))',
        bg: 'var(--bg-surface, #f6f2e9)',
        surface: 'var(--bg-elevated, #fcfaf4)',
        border: 'var(--border, rgba(38,35,30,0.13))',
        text: 'var(--ink, #23201b)',
        secondary: 'var(--ink-secondary, #4f4a40)',
        muted: 'var(--ink-muted, #787165)',
        accent: 'var(--accent-solid, oklch(0.51 0.17 358))',
        amber: 'var(--amber, #96610c)',
        amberBg: 'var(--amber-soft, rgba(150, 97, 12, 0.12))',
        green: 'var(--emerald, #217548)',
        greenBg: 'var(--emerald-soft, rgba(33, 117, 72, 0.12))',
      };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Question discussion and answer drawer"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 60,
        display: 'flex',
        justifyContent: 'flex-end',
        background: palette.backdrop,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        style={{
          width: 'min(460px, 92vw)',
          height: '100%',
          background: palette.bg,
          borderLeft: `1px solid ${palette.border}`,
          color: palette.text,
          display: 'flex',
          flexDirection: 'column',
          boxShadow: '-12px 0 36px rgba(0,0,0,0.28)',
        }}
      >
        {/* Header */}
        <header
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '12px 16px',
            borderBottom: `1px solid ${palette.border}`,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <HelpCircle size={16} style={{ color: palette.accent, flexShrink: 0 }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 13.5, fontWeight: 600 }}>Question Thread</div>
              {request && (
                <div style={{ fontSize: 11.5, color: palette.muted }}>
                  Asked by {request.requesterName} · {formatTime(request.createdAt)}
                </div>
              )}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {request && (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '2px 8px',
                  borderRadius: 999,
                  fontSize: 11,
                  fontWeight: 600,
                  background: request.state === 'open' ? palette.amberBg : palette.greenBg,
                  color: request.state === 'open' ? palette.amber : palette.green,
                }}
              >
                {request.state === 'resolved' && <CheckCircle2 size={11} />}
                {request.state === 'open' ? 'Open' : 'Resolved'}
              </span>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close question thread"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 28,
                height: 28,
                borderRadius: 6,
                border: 'none',
                background: 'transparent',
                color: palette.muted,
                cursor: 'pointer',
              }}
            >
              <X size={15} />
            </button>
          </div>
        </header>

        {!request ? (
          <div style={{ padding: 24, fontSize: 13, color: palette.muted }}>
            This question is no longer available in the active room.
          </div>
        ) : (
          <>
            {/* Scrollable Question + Discussion Thread */}
            <div
              style={{
                flex: 1,
                overflow: 'auto',
                padding: 16,
                display: 'flex',
                flexDirection: 'column',
                gap: 14,
              }}
            >
              {/* Original question */}
              <div
                style={{
                  padding: 12,
                  borderRadius: 10,
                  background: palette.surface,
                  border: `1px solid ${palette.border}`,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 12,
                    fontWeight: 600,
                    color: palette.text,
                    marginBottom: 6,
                  }}
                >
                  <Bot size={13} style={{ color: palette.accent }} />
                  <span>{request.requesterName}</span>
                  <span style={{ fontWeight: 400, color: palette.muted, fontSize: 11 }}>
                    requested input
                  </span>
                </div>
                <div
                  className="crew-markdown"
                  style={{ fontSize: 13.5, lineHeight: 1.55, color: palette.text }}
                  dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(request.question) }}
                />

                {request.state === 'resolved' && request.answerText && (
                  <div
                    style={{
                      marginTop: 10,
                      padding: '8px 10px',
                      borderRadius: 8,
                      background: palette.greenBg,
                      border: `1px solid ${isDark ? 'rgba(104,201,143,0.3)' : 'rgba(33,117,72,0.25)'}`,
                      fontSize: 12.5,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 5,
                        color: palette.green,
                        fontWeight: 600,
                        fontSize: 11.5,
                        marginBottom: 3,
                      }}
                    >
                      <CheckCircle2 size={12} />
                      Winning Answer
                      {resolverName ? ` · ${resolverName}` : ''}
                      {request.resolvedAt ? ` · ${formatTime(request.resolvedAt)}` : ''}
                    </div>
                    <div style={{ color: palette.text, whiteSpace: 'pre-wrap' }}>
                      {request.answerText}
                    </div>
                  </div>
                )}
              </div>

              {/* Thread discussion messages */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 11,
                    fontWeight: 600,
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                    color: palette.muted,
                  }}
                >
                  <MessageSquare size={12} />
                  Discussion ({threadReplies.length})
                </div>

                {threadReplies.length === 0 ? (
                  <div
                    style={{
                      padding: '14px 12px',
                      borderRadius: 8,
                      border: `1px dashed ${palette.border}`,
                      fontSize: 12,
                      color: palette.muted,
                      lineHeight: 1.5,
                    }}
                  >
                    No discussion replies yet. Teammates can discuss options below without resolving the
                    agent&apos;s question.
                  </div>
                ) : (
                  threadReplies.map((msg) => {
                    const isResolution =
                      msg.id === request.resolutionMessageId || msg.resolvesRequestId === request.id;
                    return (
                      <div
                        key={msg.id}
                        style={{
                          padding: '9px 11px',
                          borderRadius: 8,
                          background: isResolution ? palette.greenBg : palette.surface,
                          border: `1px solid ${isResolution ? palette.green : palette.border}`,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 6,
                            marginBottom: 4,
                            fontSize: 11.5,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span style={{ fontWeight: 600, color: palette.text }}>
                              {msg.authorName}
                            </span>
                            <span
                              style={{
                                fontSize: 10.5,
                                padding: '1px 6px',
                                borderRadius: 999,
                                background: isResolution
                                  ? palette.greenBg
                                  : isDark
                                    ? 'rgba(255,255,255,0.07)'
                                    : 'rgba(38,35,30,0.07)',
                                color: isResolution ? palette.green : palette.muted,
                                fontWeight: 500,
                              }}
                            >
                              {isResolution ? 'Answer' : 'Discussion'}
                            </span>
                          </div>
                          <span style={{ color: palette.muted, fontSize: 11 }}>
                            {formatTime(msg.createdAt)}
                          </span>
                        </div>
                        <div
                          className="crew-markdown"
                          style={{ fontSize: 13, lineHeight: 1.5, color: palette.text }}
                          dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(msg.text) }}
                        />
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* Footer: Two strictly distinct actions (Discussion vs Answer Question) */}
            <div
              style={{
                borderTop: `1px solid ${palette.border}`,
                padding: 14,
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
                background: palette.bg,
                flexShrink: 0,
              }}
            >
              {/* 1. Discussion-only reply (leaves question open) */}
              <form
                onSubmit={(e) => void handleSendDiscussion(e)}
                style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
              >
                <label
                  htmlFor={`thread-discuss-${request.id}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 5,
                    fontSize: 11.5,
                    fontWeight: 500,
                    color: palette.secondary,
                  }}
                >
                  <CornerDownRight size={12} />
                  Reply in thread (discussion only · leaves question open)
                </label>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    id={`thread-discuss-${request.id}`}
                    type="text"
                    value={discussionText}
                    onChange={(e) => setDiscussionText(e.target.value)}
                    placeholder="Discuss with teammates…"
                    style={{
                      flex: 1,
                      height: 32,
                      padding: '0 10px',
                      borderRadius: 7,
                      border: `1px solid ${palette.border}`,
                      background: palette.surface,
                      color: palette.text,
                      fontSize: 12.5,
                      outline: 'none',
                    }}
                  />
                  <button
                    type="submit"
                    disabled={!discussionText.trim() || sendingDiscussion}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      height: 32,
                      padding: '0 11px',
                      borderRadius: 7,
                      border: `1px solid ${palette.border}`,
                      background: palette.surface,
                      color: discussionText.trim() ? palette.text : palette.muted,
                      fontSize: 12,
                      fontWeight: 500,
                      cursor: discussionText.trim() && !sendingDiscussion ? 'pointer' : 'not-allowed',
                    }}
                  >
                    <Send size={12} />
                    Reply
                  </button>
                </div>
              </form>

              {/* 2. Explicit Answer question (resolves once) */}
              {request.state === 'open' ? (
                <div
                  style={{
                    padding: 10,
                    borderRadius: 9,
                    border: `1px solid ${palette.accent}`,
                    background: isDark
                      ? 'rgba(232, 141, 168, 0.06)'
                      : 'rgba(185, 56, 96, 0.05)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <div style={{ fontSize: 12, fontWeight: 600, color: palette.text }}>
                    Answer {request.requesterName}&apos;s question (resolves once)
                  </div>

                  {request.options && request.options.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {request.options.map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          disabled={submittingAnswer}
                          onClick={() => void handleSubmitAnswer(opt)}
                          style={{
                            padding: '4px 10px',
                            borderRadius: 999,
                            border: `1px solid ${palette.border}`,
                            background: palette.surface,
                            color: palette.text,
                            fontSize: 12,
                            cursor: submittingAnswer ? 'wait' : 'pointer',
                          }}
                        >
                          {opt}
                        </button>
                      ))}
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      type="text"
                      value={answerText}
                      onChange={(e) => setAnswerText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void handleSubmitAnswer();
                        }
                      }}
                      placeholder="Type final answer to resume agent…"
                      aria-label="Answer question"
                      style={{
                        flex: 1,
                        height: 34,
                        padding: '0 10px',
                        borderRadius: 7,
                        border: `1px solid ${palette.border}`,
                        background: palette.surface,
                        color: palette.text,
                        fontSize: 12.5,
                        outline: 'none',
                      }}
                    />
                    <button
                      type="button"
                      disabled={!answerText.trim() || submittingAnswer}
                      onClick={() => void handleSubmitAnswer()}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        height: 34,
                        padding: '0 12px',
                        borderRadius: 7,
                        border: 'none',
                        background: palette.accent,
                        color: '#fff',
                        fontSize: 12,
                        fontWeight: 600,
                        opacity: answerText.trim() && !submittingAnswer ? 1 : 0.5,
                        cursor: answerText.trim() && !submittingAnswer ? 'pointer' : 'not-allowed',
                        flexShrink: 0,
                      }}
                    >
                      {submittingAnswer ? 'Submitting…' : 'Answer question'}
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '8px 10px',
                    borderRadius: 8,
                    background: palette.greenBg,
                    color: palette.green,
                    fontSize: 12,
                    fontWeight: 500,
                  }}
                >
                  <CheckCircle2 size={14} />
                  This question has already been resolved.
                </div>
              )}
            </div>
          </>
        )}
      </aside>
    </div>
  );
}
