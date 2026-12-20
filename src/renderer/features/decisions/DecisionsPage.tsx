import React, { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import {
  AlertTriangle,
  Archive,
  BookOpen,
  Edit3,
  ExternalLink,
  Eye,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  API_ROUTES,
  type CreateDecisionRequest,
  type UpdateDecisionRequest,
} from '../../../shared/api-contract';
import type { DecisionReviewerStatus, ProjectDecision } from '../../../shared/contracts';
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
}

function getPalette(_theme: 'dark' | 'light'): Palette {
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
  };
}

const MONO = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

const STATUS_LABELS: Record<DecisionReviewerStatus, string> = {
  published: 'Published',
  in_review: 'In review',
  blocked: 'Blocked',
  superseded: 'Superseded',
};

function statusStyle(status: DecisionReviewerStatus, p: Palette): { color: string; bg: string } {
  switch (status) {
    case 'published':
      return { color: p.green, bg: p.greenSoft };
    case 'in_review':
      return { color: p.blue, bg: p.blueSoft };
    case 'blocked':
      return { color: p.red, bg: p.redSoft };
    case 'superseded':
      return { color: p.textDim, bg: p.surface2 };
  }
}

function formatTime(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 14) return `${days}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function extractConflictDecision(err: unknown): { isConflict: boolean; serverDecision?: ProjectDecision } {
  const obj = err as Record<string, unknown> | null;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const status = typeof obj?.status === 'number' ? obj.status : undefined;
  const data = (obj?.data ?? obj?.body ?? obj) as Record<string, unknown> | undefined;
  const code = String(data?.error ?? data?.code ?? obj?.code ?? '');
  const isConflict =
    status === 409 ||
    /conflict|revision/i.test(code) ||
    /\b409\b|conflict|revision/i.test(msg);

  const candidate = (data?.current ?? data?.decision ?? obj?.current) as ProjectDecision | undefined;
  return {
    isConflict,
    serverDecision: candidate && typeof candidate.id === 'string' ? candidate : undefined,
  };
}

interface DecisionEditState {
  id: string;
  baseRevision: number;
  title: string;
  body: string;
  audience: 'project' | 'room';
  reviewerStatus: DecisionReviewerStatus;
  conflictServer: ProjectDecision | null;
}

export function DecisionsPage(): JSX.Element {
  const {
    activeProject,
    activeRoomId,
    rooms,
    decisions: storeDecisions,
    prefs,
    apiFetch,
    refreshProjectData,
    selectRoom,
    notify,
  } = useCrewStore();

  const p = useMemo(() => getPalette(prefs.theme), [prefs.theme]);
  const projectId = activeProject?.id;

  const [items, setItems] = useState<ProjectDecision[]>(() =>
    storeDecisions.filter((d) => !d.deleted)
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [filter, setFilter] = useState<'all' | DecisionReviewerStatus>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Create form state (W16)
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newBody, setNewBody] = useState('');
  const [newAudience, setNewAudience] = useState<'project' | 'room'>('project');
  const [newStatus, setNewStatus] = useState<DecisionReviewerStatus>('published');
  const [linkActiveRoom, setLinkActiveRoom] = useState(true);
  const [creating, setCreating] = useState(false);

  // Edit & Conflict state
  const [editing, setEditing] = useState<DecisionEditState | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  // Supersede state
  const [superseding, setSuperseding] = useState<ProjectDecision | null>(null);
  const [replacementTitle, setReplacementTitle] = useState('');
  const [replacementBody, setReplacementBody] = useState('');
  const [submittingSupersede, setSubmittingSupersede] = useState(false);

  // Delete confirm state
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    setItems(storeDecisions.filter((d) => !d.deleted));
  }, [storeDecisions]);

  const loadDecisions = useCallback(async (): Promise<ProjectDecision[]> => {
    if (!projectId) {
      setItems([]);
      return [];
    }
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<{ decisions: ProjectDecision[] }>(
        API_ROUTES.projectDecisions(projectId)
      );
      const live = (res.decisions ?? []).filter((d) => !d.deleted);
      setItems(live);
      return live;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load decisions.');
      return [];
    } finally {
      setLoading(false);
    }
  }, [projectId, apiFetch]);

  useEffect(() => {
    void loadDecisions();
  }, [loadDecisions]);

  const roomById = useMemo(() => {
    const map = new Map<string, (typeof rooms)[number]>();
    for (const r of rooms) map.set(r.id, r);
    return map;
  }, [rooms]);

  const activeRoom = activeRoomId ? roomById.get(activeRoomId) ?? null : null;

  const counts = useMemo(() => {
    const map: Record<'all' | DecisionReviewerStatus, number> = {
      all: items.length,
      published: 0,
      in_review: 0,
      blocked: 0,
      superseded: 0,
    };
    for (const d of items) {
      map[d.reviewerStatus] += 1;
    }
    return map;
  }, [items]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((d) => {
      if (filter !== 'all' && d.reviewerStatus !== filter) return false;
      if (!q) return true;
      return (
        d.title.toLowerCase().includes(q) ||
        d.body.toLowerCase().includes(q) ||
        d.authorName.toLowerCase().includes(q)
      );
    });
  }, [items, filter, searchQuery]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId || !newTitle.trim() || !newBody.trim() || creating) return;
    setCreating(true);
    setError(null);
    try {
      const payload: CreateDecisionRequest = {
        title: newTitle.trim(),
        body: newBody.trim(),
        audience: newAudience,
        reviewerStatus: newStatus,
        sourceRoomId: linkActiveRoom && activeRoomId ? activeRoomId : undefined,
      };
      const res = await apiFetch<{ decision: ProjectDecision }>(
        API_ROUTES.projectDecisions(projectId),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      setItems((prev) => [res.decision, ...prev.filter((x) => x.id !== res.decision.id)]);
      setNewTitle('');
      setNewBody('');
      setNewAudience('project');
      setNewStatus('published');
      setCreateOpen(false);
      notify('success', `Saved decision "${res.decision.title}" (rev ${res.decision.revision})`);
      await refreshProjectData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save decision.';
      setError(msg);
      notify('error', msg);
    } finally {
      setCreating(false);
    }
  };

  const startEdit = (decision: ProjectDecision) => {
    setSuperseding(null);
    setConfirmDeleteId(null);
    setEditing({
      id: decision.id,
      baseRevision: decision.revision,
      title: decision.title,
      body: decision.body,
      audience: decision.audience,
      reviewerStatus: decision.reviewerStatus,
      conflictServer: null,
    });
  };

  const submitEdit = async (overrideExpectedRevision?: number) => {
    if (!editing || !editing.title.trim() || !editing.body.trim() || savingEdit) return;
    setSavingEdit(true);
    setError(null);
    try {
      const payload: UpdateDecisionRequest = {
        title: editing.title.trim(),
        body: editing.body.trim(),
        audience: editing.audience,
        reviewerStatus: editing.reviewerStatus,
        expectedRevision: overrideExpectedRevision ?? editing.baseRevision,
      };
      const res = await apiFetch<{ decision: ProjectDecision }>(
        API_ROUTES.decisionById(editing.id),
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      setItems((prev) => prev.map((d) => (d.id === res.decision.id ? res.decision : d)));
      setEditing(null);
      notify('success', `Decision updated to rev ${res.decision.revision}`);
      await refreshProjectData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update decision.';
      if (/deleted/i.test(msg)) {
        setEditing(null);
        setError(msg);
        notify('warning', msg);
        await loadDecisions();
        await refreshProjectData();
        return;
      }
      const { isConflict, serverDecision } = extractConflictDecision(err);
      if (isConflict) {
        let latest = serverDecision;
        if (!latest) {
          const fresh = await loadDecisions();
          latest = fresh.find((d) => d.id === editing.id);
        }
        if (latest) {
          setEditing((prev) => (prev ? { ...prev, conflictServer: latest ?? null } : null));
          notify('warning', `Revision conflict: server is now at rev ${latest.revision}`);
        } else {
          setError('This decision was modified or deleted on the server. Reloaded latest memory.');
          setEditing(null);
          await refreshProjectData();
        }
      } else {
        setError(msg);
        notify('error', msg);
      }
    } finally {
      setSavingEdit(false);
    }
  };

  const handleSupersede = async (createReplacement: boolean) => {
    if (!projectId || !superseding || submittingSupersede) return;
    setSubmittingSupersede(true);
    setError(null);
    try {
      let supersededById: string | undefined;
      if (createReplacement) {
        if (!replacementTitle.trim() || !replacementBody.trim()) {
          setSubmittingSupersede(false);
          return;
        }
        const created = await apiFetch<{ decision: ProjectDecision }>(
          API_ROUTES.projectDecisions(projectId),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: replacementTitle.trim(),
              body: replacementBody.trim(),
              audience: superseding.audience,
              reviewerStatus: 'published',
              sourceRoomId: activeRoomId || superseding.sourceRoomId,
            } satisfies CreateDecisionRequest),
          }
        );
        supersededById = created.decision.id;
      }

      const payload: UpdateDecisionRequest = {
        reviewerStatus: 'superseded',
        supersededById,
        expectedRevision: superseding.revision,
      };
      await apiFetch<{ decision: ProjectDecision }>(API_ROUTES.decisionById(superseding.id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      setSuperseding(null);
      setReplacementTitle('');
      setReplacementBody('');
      notify('info', `Decision "${superseding.title}" marked as superseded`);
      await loadDecisions();
      await refreshProjectData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to supersede decision.';
      setError(msg);
      notify('error', msg);
      await loadDecisions();
    } finally {
      setSubmittingSupersede(false);
    }
  };

  const handleDelete = async (decisionId: string) => {
    setDeletingId(decisionId);
    setError(null);
    try {
      await apiFetch<{ ok: boolean }>(API_ROUTES.decisionById(decisionId), {
        method: 'DELETE',
      });
      setItems((prev) => prev.filter((d) => d.id !== decisionId));
      setConfirmDeleteId(null);
      if (editing?.id === decisionId) setEditing(null);
      notify('info', 'Decision deleted (tombstone recorded)');
      await refreshProjectData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete decision.';
      setError(msg);
      notify('error', msg);
    } finally {
      setDeletingId(null);
    }
  };

  if (!projectId) {
    return (
      <div
        style={{
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: p.textMuted,
          background: p.bg,
          fontSize: 13,
        }}
      >
        Open a project to inspect and publish project decisions.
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
      {/* Header */}
      <header
        style={{
          padding: '12px 16px',
          borderBottom: `1px solid ${p.border}`,
          background: p.surface,
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <BookOpen size={16} style={{ color: p.accent }} />
            <span style={{ fontSize: 14, fontWeight: 650 }}>Decisions & Memory</span>
            <span
              style={{
                padding: '1px 7px',
                borderRadius: 999,
                background: p.surface2,
                border: `1px solid ${p.borderSubtle}`,
                fontSize: 11,
                color: p.textMuted,
              }}
            >
              {items.length}
            </span>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '4px 9px',
              borderRadius: 7,
              border: `1px solid ${p.border}`,
              background: p.bg,
              minWidth: 180,
              flex: '0 1 260px',
              marginLeft: 'auto',
            }}
          >
            <Search size={13} style={{ color: p.textDim, flexShrink: 0 }} />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search decisions…"
              aria-label="Search decisions"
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
                aria-label="Clear search"
                style={{ border: 'none', background: 'transparent', color: p.textDim, cursor: 'pointer', padding: 0, display: 'flex' }}
              >
                <X size={12} />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => void loadDecisions()}
            disabled={loading}
            style={{
              padding: '5px 9px',
              borderRadius: 7,
              border: `1px solid ${p.border}`,
              background: p.surface2,
              color: p.text,
              fontSize: 12,
              cursor: loading ? 'wait' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <RefreshCw size={12} />
            Refresh
          </button>

          <button
            type="button"
            onClick={() => {
              setCreateOpen((v) => !v);
              setEditing(null);
            }}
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
            New decision
          </button>
        </div>

        {/* Filter Pills */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'published', label: 'Published' },
              { id: 'in_review', label: 'In review' },
              { id: 'blocked', label: 'Blocked' },
              { id: 'superseded', label: 'Superseded' },
            ] as const
          ).map((pill) => {
            const active = filter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                onClick={() => setFilter(pill.id)}
                style={{
                  padding: '4px 10px',
                  borderRadius: 999,
                  border: `1px solid ${active ? p.accentBorder : p.border}`,
                  background: active ? p.accentSoft : 'transparent',
                  color: active ? p.accent : p.textMuted,
                  fontSize: 12,
                  fontWeight: active ? 600 : 500,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <span>{pill.label}</span>
                <span style={{ fontSize: 10, opacity: 0.8 }}>{counts[pill.id]}</span>
              </button>
            );
          })}
        </div>

        {error && (
          <div
            role="alert"
            style={{
              padding: '7px 10px',
              borderRadius: 7,
              background: p.redSoft,
              border: `1px solid ${p.red}`,
              color: p.red,
              fontSize: 12,
            }}
          >
            {error}
          </div>
        )}
      </header>

      {/* Body */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 16 }}>
        <div style={{ maxWidth: 880, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* New Decision Form (W16) */}
          {createOpen && (
            <form
              onSubmit={(e) => void handleCreate(e)}
              style={{
                padding: 16,
                borderRadius: 10,
                border: `1px solid ${p.accentBorder}`,
                background: p.surface,
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 14, fontWeight: 650 }}>Record project decision</span>
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  aria-label="Close new decision form"
                  style={{ border: 'none', background: 'transparent', color: p.textMuted, cursor: 'pointer', padding: 4 }}
                >
                  <X size={15} />
                </button>
              </div>

              <input
                required
                autoFocus
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Decision title (e.g. Use WAL-mode SQLite for local service persistence)"
                aria-label="Decision title"
                style={{
                  padding: '8px 10px',
                  borderRadius: 7,
                  border: `1px solid ${p.border}`,
                  background: p.bg,
                  color: p.text,
                  fontSize: 13,
                  fontWeight: 600,
                }}
              />

              <textarea
                required
                value={newBody}
                onChange={(e) => setNewBody(e.target.value)}
                rows={4}
                placeholder="Document the decision, rationale, trade-offs, and scope…"
                aria-label="Decision body"
                style={{
                  padding: '8px 10px',
                  borderRadius: 7,
                  border: `1px solid ${p.border}`,
                  background: p.bg,
                  color: p.text,
                  fontSize: 13,
                  fontFamily: 'inherit',
                  lineHeight: 1.5,
                  resize: 'vertical',
                }}
              />

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11, color: p.textMuted }}>
                  <span>Audience & Visibility</span>
                  <select
                    value={newAudience}
                    onChange={(e) => setNewAudience(e.target.value as 'project' | 'room')}
                    style={{
                      padding: '6px 8px',
                      borderRadius: 7,
                      border: `1px solid ${p.border}`,
                      background: p.bg,
                      color: p.text,
                      fontSize: 12,
                    }}
                  >
                    <option value="project">Project — visible to project members</option>
                    <option value="room">Room — scoped to source room only</option>
                  </select>
                </label>

                <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11, color: p.textMuted }}>
                  <span>Reviewer Status</span>
                  <select
                    value={newStatus}
                    onChange={(e) => setNewStatus(e.target.value as DecisionReviewerStatus)}
                    style={{
                      padding: '6px 8px',
                      borderRadius: 7,
                      border: `1px solid ${p.border}`,
                      background: p.bg,
                      color: p.text,
                      fontSize: 12,
                    }}
                  >
                    <option value="published">Published</option>
                    <option value="in_review">In review</option>
                    <option value="blocked">Blocked</option>
                  </select>
                </label>
              </div>

              {activeRoom && (
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12, color: p.textMuted, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={linkActiveRoom}
                    onChange={(e) => setLinkActiveRoom(e.target.checked)}
                  />
                  <span>
                    Link provenance to current room (<strong style={{ color: p.text }}>{activeRoom.name}</strong>)
                  </span>
                </label>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  style={{
                    padding: '6px 12px',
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
                  disabled={!newTitle.trim() || !newBody.trim() || creating}
                  style={{
                    padding: '6px 14px',
                    borderRadius: 7,
                    border: 'none',
                    background: newTitle.trim() && newBody.trim() && !creating ? p.accentSolid : p.surface2,
                    color: newTitle.trim() && newBody.trim() && !creating ? p.accentText : p.textDim,
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: newTitle.trim() && newBody.trim() && !creating ? 'pointer' : 'not-allowed',
                  }}
                >
                  {creating ? 'Saving…' : 'Save decision'}
                </button>
              </div>
            </form>
          )}

          {/* Decision List (W23) */}
          {items.length === 0 && !loading ? (
            <div
              style={{
                padding: 40,
                textAlign: 'center',
                borderRadius: 10,
                border: `1px dashed ${p.border}`,
                background: p.surface,
                color: p.textMuted,
              }}
            >
              <BookOpen size={28} style={{ color: p.textDim, marginBottom: 10 }} />
              <div style={{ fontSize: 14, fontWeight: 600, color: p.text, marginBottom: 6 }}>
                No project decisions recorded yet
              </div>
              <div style={{ fontSize: 12, maxWidth: 420, margin: '0 auto 14px', lineHeight: 1.5 }}>
                Capture architecture choices, constraints, and reviewed answers here so people and agents share versioned, auditable project memory.
              </div>
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                style={{
                  padding: '6px 13px',
                  borderRadius: 7,
                  border: 'none',
                  background: p.accentSolid,
                  color: p.accentText,
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                + New decision
              </button>
            </div>
          ) : filtered.length === 0 ? (
            <div style={{ padding: 28, textAlign: 'center', color: p.textDim, fontSize: 12 }}>
              No decisions match your current filter.
            </div>
          ) : (
            filtered.map((decision) => {
              const isEditingThis = editing?.id === decision.id;
              const isSupersedingThis = superseding?.id === decision.id;
              const isConfirmDelete = confirmDeleteId === decision.id;
              const st = statusStyle(decision.reviewerStatus, p);
              const sourceRoom = decision.sourceRoomId ? roomById.get(decision.sourceRoomId) : undefined;
              const supersededBy = decision.supersededById
                ? items.find((d) => d.id === decision.supersededById)
                : undefined;

              return (
                <article
                  key={decision.id}
                  style={{
                    padding: 16,
                    borderRadius: 10,
                    border: `1px solid ${isEditingThis ? p.accentBorder : p.border}`,
                    background: p.surface,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                    opacity: decision.reviewerStatus === 'superseded' && !isEditingThis ? 0.78 : 1,
                  }}
                >
                  {isEditingThis && editing ? (
                    /* Inline Edit + 409 Conflict Resolution */
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <span style={{ fontSize: 12, fontWeight: 650, color: p.accent }}>
                          Editing decision · base rev {editing.baseRevision}
                        </span>
                        <button
                          type="button"
                          onClick={() => setEditing(null)}
                          style={{ border: 'none', background: 'transparent', color: p.textMuted, cursor: 'pointer', padding: 2 }}
                        >
                          <X size={15} />
                        </button>
                      </div>

                      {editing.conflictServer && (
                        <div
                          role="alert"
                          style={{
                            padding: 12,
                            borderRadius: 8,
                            background: p.amberSoft,
                            border: `1px solid ${p.amber}`,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 10,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: p.amber, fontWeight: 650, fontSize: 12 }}>
                            <AlertTriangle size={15} />
                            <span>
                              Revision conflict (409): server is at rev {editing.conflictServer.revision} (updated by {editing.conflictServer.authorName}), while your draft started from rev {editing.baseRevision}.
                            </span>
                          </div>

                          <div
                            style={{
                              display: 'grid',
                              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                              gap: 10,
                            }}
                          >
                            <div
                              style={{
                                padding: 10,
                                borderRadius: 7,
                                background: p.bg,
                                border: `1px solid ${p.border}`,
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 5,
                              }}
                            >
                              <div style={{ fontSize: 11, fontWeight: 650, color: p.blue }}>
                                Server latest (rev {editing.conflictServer.revision})
                              </div>
                              <div style={{ fontSize: 12, fontWeight: 600 }}>{editing.conflictServer.title}</div>
                              <div style={{ fontSize: 12, color: p.textMuted, whiteSpace: 'pre-wrap' }}>
                                {editing.conflictServer.body}
                              </div>
                            </div>

                            <div
                              style={{
                                padding: 10,
                                borderRadius: 7,
                                background: p.bg,
                                border: `1px solid ${p.border}`,
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 5,
                              }}
                            >
                              <div style={{ fontSize: 11, fontWeight: 650, color: p.accent }}>
                                Your local edits (from rev {editing.baseRevision})
                              </div>
                              <div style={{ fontSize: 12, fontWeight: 600 }}>{editing.title}</div>
                              <div style={{ fontSize: 12, color: p.textMuted, whiteSpace: 'pre-wrap' }}>
                                {editing.body}
                              </div>
                            </div>
                          </div>

                          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              onClick={() => {
                                const srv = editing.conflictServer!;
                                setEditing({
                                  id: srv.id,
                                  baseRevision: srv.revision,
                                  title: srv.title,
                                  body: srv.body,
                                  audience: srv.audience,
                                  reviewerStatus: srv.reviewerStatus,
                                  conflictServer: null,
                                });
                              }}
                              style={{
                                padding: '5px 10px',
                                borderRadius: 6,
                                border: `1px solid ${p.border}`,
                                background: p.surface2,
                                color: p.text,
                                fontSize: 12,
                                fontWeight: 600,
                                cursor: 'pointer',
                              }}
                            >
                              Load server rev {editing.conflictServer.revision}
                            </button>
                            <button
                              type="button"
                              disabled={savingEdit}
                              onClick={() => void submitEdit(editing.conflictServer!.revision)}
                              style={{
                                padding: '5px 10px',
                                borderRadius: 6,
                                border: 'none',
                                background: p.accentSolid,
                                color: p.accentText,
                                fontSize: 12,
                                fontWeight: 600,
                                cursor: 'pointer',
                              }}
                            >
                              Save my edits over rev {editing.conflictServer.revision}
                            </button>
                          </div>
                        </div>
                      )}

                      <input
                        value={editing.title}
                        onChange={(e) => setEditing((prev) => (prev ? { ...prev, title: e.target.value } : null))}
                        aria-label="Edit decision title"
                        style={{
                          padding: '7px 10px',
                          borderRadius: 7,
                          border: `1px solid ${p.border}`,
                          background: p.bg,
                          color: p.text,
                          fontSize: 13,
                          fontWeight: 600,
                        }}
                      />

                      <textarea
                        value={editing.body}
                        onChange={(e) => setEditing((prev) => (prev ? { ...prev, body: e.target.value } : null))}
                        rows={4}
                        aria-label="Edit decision body"
                        style={{
                          padding: '7px 10px',
                          borderRadius: 7,
                          border: `1px solid ${p.border}`,
                          background: p.bg,
                          color: p.text,
                          fontSize: 13,
                          fontFamily: 'inherit',
                          lineHeight: 1.5,
                          resize: 'vertical',
                        }}
                      />

                      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                        <select
                          value={editing.audience}
                          onChange={(e) =>
                            setEditing((prev) =>
                              prev ? { ...prev, audience: e.target.value as 'project' | 'room' } : null
                            )
                          }
                          aria-label="Edit decision audience"
                          style={{
                            padding: '5px 8px',
                            borderRadius: 6,
                            border: `1px solid ${p.border}`,
                            background: p.bg,
                            color: p.text,
                            fontSize: 12,
                          }}
                        >
                          <option value="project">Audience: Project</option>
                          {(decision.sourceRoomId || editing.audience === 'room') && (
                            <option value="room">Audience: Room</option>
                          )}
                        </select>

                        <select
                          value={editing.reviewerStatus}
                          onChange={(e) =>
                            setEditing((prev) =>
                              prev
                                ? { ...prev, reviewerStatus: e.target.value as DecisionReviewerStatus }
                                : null
                            )
                          }
                          aria-label="Edit reviewer status"
                          style={{
                            padding: '5px 8px',
                            borderRadius: 6,
                            border: `1px solid ${p.border}`,
                            background: p.bg,
                            color: p.text,
                            fontSize: 12,
                          }}
                        >
                          <option value="published">Published</option>
                          <option value="in_review">In review</option>
                          <option value="blocked">Blocked</option>
                          <option value="superseded">Superseded</option>
                        </select>

                        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
                          <button
                            type="button"
                            onClick={() => setEditing(null)}
                            style={{
                              padding: '5px 10px',
                              borderRadius: 6,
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
                            type="button"
                            disabled={!editing.title.trim() || !editing.body.trim() || savingEdit}
                            onClick={() => void submitEdit()}
                            style={{
                              padding: '5px 12px',
                              borderRadius: 6,
                              border: 'none',
                              background: p.accentSolid,
                              color: p.accentText,
                              fontSize: 12,
                              fontWeight: 600,
                              cursor: savingEdit ? 'wait' : 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                            }}
                          >
                            <Save size={12} />
                            {savingEdit ? 'Saving…' : 'Save revision'}
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    /* Read View */
                    <>
                      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                            <span
                              style={{
                                padding: '2px 8px',
                                borderRadius: 999,
                                background: st.bg,
                                color: st.color,
                                fontSize: 11,
                                fontWeight: 600,
                              }}
                            >
                              {STATUS_LABELS[decision.reviewerStatus]}
                            </span>
                            <span
                              style={{
                                padding: '2px 7px',
                                borderRadius: 999,
                                background: p.surface2,
                                border: `1px solid ${p.borderSubtle}`,
                                color: p.textMuted,
                                fontSize: 11,
                                fontFamily: MONO,
                              }}
                            >
                              rev {decision.revision}
                            </span>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                padding: '2px 7px',
                                borderRadius: 999,
                                background: p.surface2,
                                color: p.textMuted,
                                fontSize: 11,
                              }}
                            >
                              {decision.audience === 'project' ? <Eye size={11} /> : <Lock size={11} />}
                              {decision.audience === 'project' ? 'Project' : 'Room only'}
                            </span>
                          </div>
                          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 650, lineHeight: 1.35 }}>
                            {decision.title}
                          </h3>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <button
                            type="button"
                            onClick={() => startEdit(decision)}
                            style={{
                              padding: '4px 9px',
                              borderRadius: 6,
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
                            <Edit3 size={12} />
                            Edit
                          </button>

                          {decision.reviewerStatus !== 'superseded' && (
                            <button
                              type="button"
                              onClick={() => {
                                setSuperseding(isSupersedingThis ? null : decision);
                                setReplacementTitle(`${decision.title} (updated)`);
                                setReplacementBody(decision.body);
                                setConfirmDeleteId(null);
                              }}
                              style={{
                                padding: '4px 9px',
                                borderRadius: 6,
                                border: `1px solid ${p.border}`,
                                background: 'transparent',
                                color: p.textMuted,
                                fontSize: 11,
                                cursor: 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                              }}
                            >
                              <Archive size={12} />
                              Supersede
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => {
                              setConfirmDeleteId(isConfirmDelete ? null : decision.id);
                              setSuperseding(null);
                            }}
                            aria-label={`Delete decision ${decision.title}`}
                            style={{
                              padding: '4px 8px',
                              borderRadius: 6,
                              border: `1px solid ${p.border}`,
                              background: 'transparent',
                              color: p.red,
                              fontSize: 11,
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                            }}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>

                      <div style={{ fontSize: 13, lineHeight: 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                        {decision.body}
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 12,
                          flexWrap: 'wrap',
                          paddingTop: 8,
                          borderTop: `1px solid ${p.borderSubtle}`,
                          fontSize: 11,
                          color: p.textMuted,
                        }}
                      >
                        <span>By {decision.authorName}</span>
                        <span>Updated {formatTime(decision.updatedAt)}</span>

                        {decision.sourceRoomId && (
                          sourceRoom ? (
                            <button
                              type="button"
                              onClick={() => void selectRoom(sourceRoom.id)}
                              style={{
                                padding: '2px 8px',
                                borderRadius: 5,
                                border: `1px solid ${p.accentBorder}`,
                                background: p.accentSoft,
                                color: p.accent,
                                fontSize: 11,
                                fontWeight: 500,
                                cursor: 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                              }}
                            >
                              <ExternalLink size={11} />
                              Open source ({sourceRoom.name})
                            </button>
                          ) : (
                            <span style={{ color: p.textDim }}>Source room restricted or archived</span>
                          )
                        )}

                        {supersededBy && (
                          <span style={{ color: p.amber }}>
                            Superseded by: <strong>{supersededBy.title}</strong> (rev {supersededBy.revision})
                          </span>
                        )}
                      </div>

                      {/* Supersede Panel */}
                      {isSupersedingThis && (
                        <div
                          style={{
                            padding: 12,
                            borderRadius: 8,
                            border: `1px solid ${p.border}`,
                            background: p.bg,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 8,
                          }}
                        >
                          <div style={{ fontSize: 12, fontWeight: 600 }}>
                            Supersede "{decision.title}"
                          </div>
                          <div style={{ fontSize: 11, color: p.textMuted }}>
                            Mark this decision as superseded, or publish a linked replacement decision below.
                          </div>
                          <input
                            value={replacementTitle}
                            onChange={(e) => setReplacementTitle(e.target.value)}
                            placeholder="Replacement decision title"
                            style={{
                              padding: '6px 9px',
                              borderRadius: 6,
                              border: `1px solid ${p.border}`,
                              background: p.surface,
                              color: p.text,
                              fontSize: 12,
                            }}
                          />
                          <textarea
                            value={replacementBody}
                            onChange={(e) => setReplacementBody(e.target.value)}
                            rows={3}
                            placeholder="Replacement decision body"
                            style={{
                              padding: '6px 9px',
                              borderRadius: 6,
                              border: `1px solid ${p.border}`,
                              background: p.surface,
                              color: p.text,
                              fontSize: 12,
                              fontFamily: 'inherit',
                            }}
                          />
                          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              disabled={submittingSupersede || !replacementTitle.trim() || !replacementBody.trim()}
                              onClick={() => void handleSupersede(true)}
                              style={{
                                padding: '5px 10px',
                                borderRadius: 6,
                                border: 'none',
                                background: p.accentSolid,
                                color: p.accentText,
                                fontSize: 12,
                                fontWeight: 600,
                                cursor: 'pointer',
                              }}
                            >
                              Publish replacement & supersede
                            </button>
                            <button
                              type="button"
                              disabled={submittingSupersede}
                              onClick={() => void handleSupersede(false)}
                              style={{
                                padding: '5px 10px',
                                borderRadius: 6,
                                border: `1px solid ${p.border}`,
                                background: p.surface2,
                                color: p.text,
                                fontSize: 12,
                                cursor: 'pointer',
                              }}
                            >
                              Mark superseded only
                            </button>
                            <button
                              type="button"
                              onClick={() => setSuperseding(null)}
                              style={{
                                padding: '5px 9px',
                                borderRadius: 6,
                                border: 'none',
                                background: 'transparent',
                                color: p.textMuted,
                                fontSize: 12,
                                cursor: 'pointer',
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}

                      {/* Tombstone Delete Confirm */}
                      {isConfirmDelete && (
                        <div
                          style={{
                            padding: 10,
                            borderRadius: 8,
                            background: p.redSoft,
                            border: `1px solid ${p.red}`,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 8,
                            fontSize: 12,
                          }}
                        >
                          <div style={{ color: p.red, lineHeight: 1.45 }}>
                            <strong>Delete decision?</strong> A tombstone will be persisted so stale caches cannot resurrect this entry. Original room messages remain untouched.
                          </div>
                          <div style={{ display: 'flex', gap: 8 }}>
                            <button
                              type="button"
                              disabled={deletingId === decision.id}
                              onClick={() => void handleDelete(decision.id)}
                              style={{
                                padding: '5px 10px',
                                borderRadius: 6,
                                border: 'none',
                                background: p.red,
                                color: '#fff',
                                fontSize: 12,
                                fontWeight: 600,
                                cursor: 'pointer',
                              }}
                            >
                              {deletingId === decision.id ? 'Deleting…' : 'Confirm tombstone delete'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              style={{
                                padding: '5px 9px',
                                borderRadius: 6,
                                border: `1px solid ${p.border}`,
                                background: p.surface,
                                color: p.text,
                                fontSize: 12,
                                cursor: 'pointer',
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </article>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
