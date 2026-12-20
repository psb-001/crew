import React, { useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  GitBranch,
  Layers,
  ListChecks,
  Loader2,
} from 'lucide-react';
import { useCrewStore } from '../../lib/store';
import type { ParsedPlan } from '../../../shared/contracts';

export interface PlanCardProps {
  planKey: string;
  plan: ParsedPlan;
  planText: string;
  disabled?: boolean;
}

function sanitizeBranchInput(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-zA-Z0-9._/-]/g, '')
    .replace(/\/{2,}/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

export function PlanCard({ planKey, plan, planText, disabled }: PlanCardProps): JSX.Element {
  const { rooms, implementPlan, selectRoom } = useCrewStore();

  const [sessionName, setSessionName] = useState<string>(plan.suggestedSessionName);
  const [branchName, setBranchName] = useState<string>(plan.suggestedBranchName);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef<boolean>(false);

  const normalizedBranch = useMemo(() => sanitizeBranchInput(branchName), [branchName]);

  const existingSession = useMemo(() => {
    if (!normalizedBranch) return null;
    return (
      rooms.find(
        (r) =>
          r.kind === 'session' &&
          !r.archived &&
          r.branch?.toLowerCase() === normalizedBranch.toLowerCase(),
      ) ?? null
    );
  }, [rooms, normalizedBranch]);

  const handleImplement = async () => {
    if (disabled || inFlightRef.current || submitting) return;
    const cleanName = sessionName.trim() || plan.suggestedSessionName;
    const cleanBranch = sanitizeBranchInput(branchName) || plan.suggestedBranchName;
    if (!cleanBranch) {
      setError('Enter a valid Git branch name.');
      return;
    }

    inFlightRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await implementPlan(planKey, cleanName, cleanBranch, planText);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <section
      aria-label="Implementation Plan"
      className="card-elevated"
      style={{
        marginTop: 10,
        borderColor: 'var(--accent-border)',
        overflow: 'hidden',
      }}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          padding: '10px 14px',
          background: 'var(--accent-soft)',
          borderBottom: '1px solid var(--accent-border)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <ListChecks size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          <span style={{ fontWeight: 600, fontSize: 13, color: 'var(--ink)' }}>
            {plan.heading || 'Implementation Plan'}
          </span>
          <span className="badge badge-accent">
            {plan.steps.length} {plan.steps.length === 1 ? 'step' : 'steps'}
          </span>
        </div>
        <span style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
          Isolated Git worktree handoff
        </span>
      </div>

      {/* Numbered Steps */}
      <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 12 }}>
        <ol
          style={{
            margin: 0,
            padding: 0,
            listStyle: 'none',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          {plan.steps.map((step, i) => (
            <li
              key={`${step.index}-${i}`}
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 9,
                fontSize: 13,
                lineHeight: 1.45,
                color: 'var(--ink)',
              }}
            >
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  minWidth: 20,
                  height: 20,
                  borderRadius: 'var(--radius-full)',
                  background: 'var(--bg-hover)',
                  border: '1px solid var(--border-subtle)',
                  fontSize: 11,
                  fontWeight: 600,
                  fontFamily: 'var(--font-mono)',
                  color: 'var(--ink-secondary)',
                  flexShrink: 0,
                  marginTop: 1,
                }}
              >
                {step.index}
              </span>
              <span style={{ flex: 1, wordBreak: 'break-word' }}>{step.title}</span>
            </li>
          ))}
        </ol>

        {/* Editable Session & Branch Fields */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
            gap: 10,
            paddingTop: 10,
            borderTop: '1px solid var(--border-subtle)',
          }}
        >
          <label className="field" style={{ gap: 4 }}>
            <span className="field-label" style={{ fontSize: 11.5 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Layers size={12} style={{ color: 'var(--ink-muted)' }} />
                Session name
              </span>
            </span>
            <input
              type="text"
              className="input input-sm"
              value={sessionName}
              onChange={(e) => setSessionName(e.target.value)}
              disabled={submitting || disabled}
              placeholder="New branch session"
            />
          </label>

          <label className="field" style={{ gap: 4 }}>
            <span className="field-label" style={{ fontSize: 11.5 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <GitBranch size={12} style={{ color: 'var(--ink-muted)' }} />
                Git branch
              </span>
            </span>
            <input
              type="text"
              className="input input-sm mono"
              value={branchName}
              onChange={(e) => {
                setBranchName(e.target.value);
                if (error) setError(null);
              }}
              disabled={submitting || disabled}
              placeholder="feat/new-branch"
            />
          </label>
        </div>

        {error && (
          <div className="field-error" role="alert">
            {error}
          </div>
        )}

        {/* Action Row */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
          }}
        >
          <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
            Creates a child session with its own worktree; main branch stays untouched.
          </span>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {existingSession && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void selectRoom(existingSession.id)}
              >
                <CheckCircle2 size={13} style={{ color: 'var(--emerald)' }} />
                Open existing session
              </button>
            )}

            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={disabled || submitting || !normalizedBranch}
              onClick={() => void handleImplement()}
            >
              {submitting ? (
                <>
                  <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                  Creating branch…
                </>
              ) : (
                <>
                  Implement in new branch
                  <ArrowRight size={13} />
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
