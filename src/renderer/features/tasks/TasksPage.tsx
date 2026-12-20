import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  Check,
  CheckSquare,
  ExternalLink,
  GitBranch,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { API_ROUTES, type CreateTaskRequest } from '../../../shared/api-contract';
import type { TaskItem, TaskPriority, TaskStatus, TaskSubtask } from '../../../shared/contracts';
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

const STATUS_META: Record<TaskStatus, { label: string }> = {
  todo: { label: 'To do' },
  in_progress: { label: 'In progress' },
  review: { label: 'Review' },
  done: { label: 'Done' },
};

const PRIORITY_META: Record<TaskPriority, { label: string }> = {
  low: { label: 'Low' },
  medium: { label: 'Medium' },
  high: { label: 'High' },
};

function statusColors(status: TaskStatus, p: Palette): { color: string; bg: string } {
  switch (status) {
    case 'done':
      return { color: p.green, bg: p.greenSoft };
    case 'in_progress':
      return { color: p.blue, bg: p.blueSoft };
    case 'review':
      return { color: p.amber, bg: p.amberSoft };
    default:
      return { color: p.textMuted, bg: p.surface2 };
  }
}

function priorityColors(priority: TaskPriority, p: Palette): { color: string; bg: string } {
  switch (priority) {
    case 'high':
      return { color: p.red, bg: p.redSoft };
    case 'medium':
      return { color: p.amber, bg: p.amberSoft };
    default:
      return { color: p.textMuted, bg: p.surface2 };
  }
}

function slugifyTaskTitle(title: string, fallbackId: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return slug || fallbackId.slice(0, 8);
}

function formatUpdated(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 14) return `${days}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function TasksPage(): JSX.Element {
  const {
    activeProject,
    tasks: storeTasks,
    rooms,
    prefs,
    apiFetch,
    refreshProjectData,
    createBranchSession,
    selectRoom,
    notify,
  } = useCrewStore();

  const p = useMemo(() => getPalette(prefs.theme), [prefs.theme]);
  const projectId = activeProject?.id;

  const [items, setItems] = useState<TaskItem[]>(storeTasks);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [statusFilter, setStatusFilter] = useState<'all' | TaskStatus>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const [quickTitle, setQuickTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const quickInputRef = useRef<HTMLInputElement | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [savingDetail, setSavingDetail] = useState(false);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState('');
  const [launchingSession, setLaunchingSession] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setItems(storeTasks);
  }, [storeTasks]);

  const loadTasks = useCallback(async () => {
    if (!projectId) {
      setItems([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<{ tasks: TaskItem[] }>(API_ROUTES.projectTasks(projectId));
      setItems(res.tasks ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load tasks.');
    } finally {
      setLoading(false);
    }
  }, [projectId, apiFetch]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  const selectedTask = useMemo(
    () => items.find((t) => t.id === selectedId) ?? null,
    [items, selectedId]
  );

  useEffect(() => {
    if (selectedTask) {
      setEditTitle(selectedTask.title);
      setEditDescription(selectedTask.description);
      setConfirmDelete(false);
      setNewSubtaskTitle('');
    }
  }, [selectedTask?.id, selectedTask?.updatedAt]);

  const counts = useMemo(() => {
    const map: Record<'all' | TaskStatus, number> = {
      all: items.length,
      todo: 0,
      in_progress: 0,
      review: 0,
      done: 0,
    };
    for (const t of items) {
      map[t.status] += 1;
    }
    return map;
  }, [items]);

  const filteredTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((t) => {
      if (statusFilter !== 'all' && t.status !== statusFilter) return false;
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        (t.linkedBranch?.toLowerCase().includes(q) ?? false) ||
        (t.assigneeName?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [items, statusFilter, searchQuery]);

  const handleQuickCreate = async () => {
    if (!projectId || !quickTitle.trim() || creating) return;
    setCreating(true);
    setError(null);
    try {
      const payload: CreateTaskRequest = {
        title: quickTitle.trim(),
        status: statusFilter === 'all' ? 'todo' : statusFilter,
        priority: 'medium',
      };
      const res = await apiFetch<{ task: TaskItem }>(API_ROUTES.projectTasks(projectId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      setQuickTitle('');
      setItems((prev) => [res.task, ...prev.filter((x) => x.id !== res.task.id)]);
      setSelectedId(res.task.id);
      notify('success', `Task "${res.task.title}" created`);
      await refreshProjectData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create task.';
      setError(msg);
      notify('error', msg);
    } finally {
      setCreating(false);
    }
  };

  const patchTask = async (taskId: string, patch: Partial<TaskItem>): Promise<TaskItem | null> => {
    setSavingDetail(true);
    setError(null);
    try {
      const res = await apiFetch<{ task: TaskItem }>(API_ROUTES.taskById(taskId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      setItems((prev) => prev.map((t) => (t.id === taskId ? res.task : t)));
      await refreshProjectData();
      return res.task;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update task.';
      setError(msg);
      notify('error', msg);
      return null;
    } finally {
      setSavingDetail(false);
    }
  };

  const handleSaveText = async () => {
    if (!selectedTask || !editTitle.trim()) return;
    const updated = await patchTask(selectedTask.id, {
      title: editTitle.trim(),
      description: editDescription,
    });
    if (updated) {
      notify('success', 'Task saved');
    }
  };

  const handleAddSubtask = async () => {
    if (!selectedTask || !newSubtaskTitle.trim()) return;
    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `sub_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const next: TaskSubtask[] = [
      ...selectedTask.subtasks,
      { id, title: newSubtaskTitle.trim(), done: false },
    ];
    const updated = await patchTask(selectedTask.id, { subtasks: next });
    if (updated) {
      setNewSubtaskTitle('');
    }
  };

  const handleToggleSubtask = async (subId: string) => {
    if (!selectedTask) return;
    const next = selectedTask.subtasks.map((s) => (s.id === subId ? { ...s, done: !s.done } : s));
    await patchTask(selectedTask.id, { subtasks: next });
  };

  const handleDeleteSubtask = async (subId: string) => {
    if (!selectedTask) return;
    const next = selectedTask.subtasks.filter((s) => s.id !== subId);
    await patchTask(selectedTask.id, { subtasks: next });
  };

  const handleDeleteTask = async (taskId: string) => {
    setSavingDetail(true);
    setError(null);
    try {
      await apiFetch<{ ok: boolean }>(API_ROUTES.taskById(taskId), { method: 'DELETE' });
      setItems((prev) => prev.filter((t) => t.id !== taskId));
      setSelectedId((cur) => (cur === taskId ? null : cur));
      setConfirmDelete(false);
      notify('info', 'Task deleted');
      await refreshProjectData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete task.';
      setError(msg);
      notify('error', msg);
    } finally {
      setSavingDetail(false);
    }
  };

  const handleLaunchBranchSession = async () => {
    if (!selectedTask || launchingSession) return;
    setLaunchingSession(true);
    setError(null);
    try {
      const slug = slugifyTaskTitle(selectedTask.title, selectedTask.id);
      const branchName = `task/${slug}`;
      const room = await createBranchSession(selectedTask.title, branchName);
      if (room) {
        const linkedBranch = room.branch || branchName;
        await patchTask(selectedTask.id, {
          linkedRoomId: room.id,
          linkedBranch,
        });
        notify('success', `Branch session "${room.name}" linked (${linkedBranch})`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to launch branch session.';
      setError(msg);
      notify('error', msg);
    } finally {
      setLaunchingSession(false);
    }
  };

  const detailDirty = Boolean(
    selectedTask &&
      (editTitle.trim() !== selectedTask.title || editDescription !== selectedTask.description)
  );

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
        Open a project to view and manage tasks.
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
            <CheckSquare size={16} style={{ color: p.accent }} />
            <span style={{ fontSize: 14, fontWeight: 650 }}>Tasks</span>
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
              {filteredTasks.length}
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
              placeholder="Search tasks…"
              aria-label="Search tasks"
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

          <button
            type="button"
            onClick={() => void loadTasks()}
            disabled={loading}
            title="Refresh tasks"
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
        </div>

        {/* Status Filter Pills */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'todo', label: 'To do' },
              { id: 'in_progress', label: 'In progress' },
              { id: 'review', label: 'Review' },
              { id: 'done', label: 'Done' },
            ] as const
          ).map((pill) => {
            const active = statusFilter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                onClick={() => setStatusFilter(pill.id)}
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

        {/* Inline Quick-Add Input */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '6px 10px',
            borderRadius: 8,
            border: `1px solid ${p.border}`,
            background: p.bg,
          }}
        >
          <Plus size={14} style={{ color: p.accent, flexShrink: 0 }} />
          <input
            ref={quickInputRef}
            value={quickTitle}
            onChange={(e) => setQuickTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleQuickCreate();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setQuickTitle('');
                quickInputRef.current?.blur();
              }
            }}
            placeholder="Quick-add a task… (Press Enter to create, Esc to cancel)"
            aria-label="Quick-add task title"
            disabled={creating}
            style={{
              flex: 1,
              minWidth: 0,
              border: 'none',
              outline: 'none',
              background: 'transparent',
              color: p.text,
              fontSize: 13,
            }}
          />
          {quickTitle.trim() && (
            <button
              type="button"
              onClick={() => void handleQuickCreate()}
              disabled={creating}
              style={{
                padding: '4px 10px',
                borderRadius: 6,
                border: 'none',
                background: p.accentSolid,
                color: p.accentText,
                fontSize: 11,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {creating ? 'Adding…' : 'Add'}
            </button>
          )}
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

      {/* Main Split View */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', overflow: 'hidden' }}>
        {/* Left Task List */}
        <div
          style={{
            flex: selectedTask ? '0 0 44%' : '1 1 auto',
            minWidth: selectedTask ? 240 : 0,
            borderRight: selectedTask ? `1px solid ${p.border}` : 'none',
            overflowY: 'auto',
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          {items.length === 0 && !loading ? (
            <div
              style={{
                margin: 'auto',
                textAlign: 'center',
                maxWidth: 360,
                padding: 28,
                color: p.textMuted,
              }}
            >
              <CheckSquare size={28} style={{ color: p.textDim, marginBottom: 10 }} />
              <div style={{ fontSize: 14, fontWeight: 600, color: p.text, marginBottom: 6 }}>
                No project tasks yet
              </div>
              <div style={{ fontSize: 12, lineHeight: 1.5, marginBottom: 14 }}>
                Type a task above and press <code style={{ fontFamily: MONO }}>Enter</code> to track work and spin up isolated branch sessions.
              </div>
              <button
                type="button"
                onClick={() => quickInputRef.current?.focus()}
                style={{
                  padding: '6px 12px',
                  borderRadius: 7,
                  border: 'none',
                  background: p.accentSolid,
                  color: p.accentText,
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Create first task
              </button>
            </div>
          ) : filteredTasks.length === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', color: p.textDim, fontSize: 12 }}>
              No tasks match the current filter.{' '}
              <button
                type="button"
                onClick={() => {
                  setStatusFilter('all');
                  setSearchQuery('');
                }}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: p.accent,
                  cursor: 'pointer',
                  textDecoration: 'underline',
                  fontSize: 12,
                }}
              >
                Clear filters
              </button>
            </div>
          ) : (
            filteredTasks.map((task) => {
              const active = task.id === selectedId;
              const sc = statusColors(task.status, p);
              const pc = priorityColors(task.priority, p);
              const doneSubs = task.subtasks.filter((s) => s.done).length;
              return (
                <button
                  key={task.id}
                  type="button"
                  onClick={() => setSelectedId(task.id)}
                  style={{
                    textAlign: 'left',
                    padding: '10px 12px',
                    borderRadius: 8,
                    border: `1px solid ${active ? p.accentBorder : p.borderSubtle}`,
                    background: active ? p.surface : p.bg,
                    color: p.text,
                    cursor: 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span
                      style={{
                        padding: '2px 7px',
                        borderRadius: 999,
                        background: sc.bg,
                        color: sc.color,
                        fontSize: 10,
                        fontWeight: 600,
                      }}
                    >
                      {STATUS_META[task.status].label}
                    </span>
                    <span
                      style={{
                        padding: '2px 6px',
                        borderRadius: 999,
                        background: pc.bg,
                        color: pc.color,
                        fontSize: 10,
                        fontWeight: 600,
                      }}
                    >
                      {PRIORITY_META[task.priority].label}
                    </span>
                    {task.subtasks.length > 0 && (
                      <span style={{ fontSize: 11, color: p.textDim, fontFamily: MONO }}>
                        {doneSubs}/{task.subtasks.length}
                      </span>
                    )}
                    <span style={{ marginLeft: 'auto', fontSize: 10, color: p.textDim }}>
                      {formatUpdated(task.updatedAt)}
                    </span>
                  </div>

                  <div
                    style={{
                      fontSize: 13,
                      fontWeight: 600,
                      lineHeight: 1.35,
                      textDecoration: task.status === 'done' ? 'line-through' : 'none',
                      color: task.status === 'done' ? p.textMuted : p.text,
                    }}
                  >
                    {task.title}
                  </div>

                  {task.linkedBranch && (
                    <div
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        fontSize: 11,
                        fontFamily: MONO,
                        color: p.accent,
                      }}
                    >
                      <GitBranch size={11} />
                      <span>{task.linkedBranch}</span>
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>

        {/* Right Detail Pane */}
        {selectedTask && (
          <section
            style={{
              flex: 1,
              minWidth: 0,
              overflowY: 'auto',
              padding: 18,
              background: p.surface,
              display: 'flex',
              flexDirection: 'column',
              gap: 16,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 11, color: p.textDim, fontFamily: MONO }}>
                Task · updated {formatUpdated(selectedTask.updatedAt)}
              </span>
              <button
                type="button"
                onClick={() => setSelectedId(null)}
                aria-label="Close task detail"
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: p.textMuted,
                  cursor: 'pointer',
                  padding: 4,
                  display: 'flex',
                }}
              >
                <X size={15} />
              </button>
            </div>

            {/* Editable Title & Description */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <input
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault();
                    void handleSaveText();
                  }
                }}
                aria-label="Task title"
                style={{
                  padding: '8px 10px',
                  borderRadius: 7,
                  border: `1px solid ${p.border}`,
                  background: p.bg,
                  color: p.text,
                  fontSize: 15,
                  fontWeight: 650,
                }}
              />
              <textarea
                value={editDescription}
                onChange={(e) => setEditDescription(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault();
                    void handleSaveText();
                  }
                }}
                rows={4}
                placeholder="Add implementation notes, acceptance criteria, or links…"
                aria-label="Task description"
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

              {detailDirty && (
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    disabled={!editTitle.trim() || savingDetail}
                    onClick={() => void handleSaveText()}
                    style={{
                      padding: '5px 11px',
                      borderRadius: 6,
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
                    <Save size={12} />
                    {savingDetail ? 'Saving…' : 'Save changes'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditTitle(selectedTask.title);
                      setEditDescription(selectedTask.description);
                    }}
                    style={{
                      padding: '5px 10px',
                      borderRadius: 6,
                      border: `1px solid ${p.border}`,
                      background: 'transparent',
                      color: p.textMuted,
                      fontSize: 12,
                      cursor: 'pointer',
                    }}
                  >
                    Revert
                  </button>
                </div>
              )}
            </div>

            {/* Status & Priority */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11, color: p.textMuted }}>
                <span>Status</span>
                <select
                  value={selectedTask.status}
                  disabled={savingDetail}
                  onChange={(e) => void patchTask(selectedTask.id, { status: e.target.value as TaskStatus })}
                  style={{
                    padding: '6px 8px',
                    borderRadius: 7,
                    border: `1px solid ${p.border}`,
                    background: p.bg,
                    color: p.text,
                    fontSize: 12,
                  }}
                >
                  <option value="todo">To do</option>
                  <option value="in_progress">In progress</option>
                  <option value="review">Review</option>
                  <option value="done">Done</option>
                </select>
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11, color: p.textMuted }}>
                <span>Priority</span>
                <select
                  value={selectedTask.priority}
                  disabled={savingDetail}
                  onChange={(e) => void patchTask(selectedTask.id, { priority: e.target.value as TaskPriority })}
                  style={{
                    padding: '6px 8px',
                    borderRadius: 7,
                    border: `1px solid ${p.border}`,
                    background: p.bg,
                    color: p.text,
                    fontSize: 12,
                  }}
                >
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                </select>
              </label>
            </div>

            {/* Branch Session Launcher */}
            <div
              style={{
                padding: 12,
                borderRadius: 9,
                border: `1px solid ${p.border}`,
                background: p.bg,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600 }}>
                  <GitBranch size={14} style={{ color: p.accent }} />
                  <span>Isolated Branch Session</span>
                </div>

                {selectedTask.linkedRoomId && rooms.some((r) => r.id === selectedTask.linkedRoomId) && (
                  <button
                    type="button"
                    onClick={() => void selectRoom(selectedTask.linkedRoomId!)}
                    style={{
                      padding: '4px 10px',
                      borderRadius: 6,
                      border: `1px solid ${p.accentBorder}`,
                      background: p.accentSoft,
                      color: p.accent,
                      fontSize: 11,
                      fontWeight: 600,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                    }}
                  >
                    <ExternalLink size={11} />
                    Open linked session
                  </button>
                )}
              </div>

              {selectedTask.linkedBranch ? (
                <div style={{ fontSize: 12, color: p.textMuted }}>
                  Linked branch:{' '}
                  <code style={{ fontFamily: MONO, color: p.text }}>{selectedTask.linkedBranch}</code>
                </div>
              ) : (
                <div style={{ fontSize: 12, color: p.textMuted, lineHeight: 1.45 }}>
                  Create a dedicated Git worktree and room on{' '}
                  <code style={{ fontFamily: MONO }}>
                    task/{slugifyTaskTitle(selectedTask.title, selectedTask.id)}
                  </code>{' '}
                  and link it directly to this task.
                </div>
              )}

              <div>
                <button
                  type="button"
                  disabled={launchingSession}
                  onClick={() => void handleLaunchBranchSession()}
                  style={{
                    padding: '6px 12px',
                    borderRadius: 7,
                    border: 'none',
                    background: p.accentSolid,
                    color: p.accentText,
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: launchingSession ? 'wait' : 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <Play size={12} />
                  {launchingSession ? 'Creating worktree & session…' : 'Launch branch session'}
                </button>
              </div>
            </div>

            {/* Subtasks Checklist */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 12, fontWeight: 600 }}>
                  Subtasks ({selectedTask.subtasks.filter((s) => s.done).length}/{selectedTask.subtasks.length})
                </span>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {selectedTask.subtasks.map((sub) => (
                  <div
                    key={sub.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '6px 8px',
                      borderRadius: 6,
                      border: `1px solid ${p.borderSubtle}`,
                      background: p.bg,
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => void handleToggleSubtask(sub.id)}
                      aria-label={sub.done ? `Mark "${sub.title}" incomplete` : `Mark "${sub.title}" complete`}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: sub.done ? p.green : p.textMuted,
                        cursor: 'pointer',
                        padding: 0,
                        display: 'flex',
                      }}
                    >
                      {sub.done ? <Check size={15} /> : <Square size={15} />}
                    </button>
                    <span
                      style={{
                        flex: 1,
                        fontSize: 12,
                        textDecoration: sub.done ? 'line-through' : 'none',
                        color: sub.done ? p.textDim : p.text,
                      }}
                    >
                      {sub.title}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleDeleteSubtask(sub.id)}
                      aria-label={`Delete subtask ${sub.title}`}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: p.textDim,
                        cursor: 'pointer',
                        padding: 2,
                        display: 'flex',
                      }}
                    >
                      <X size={13} />
                    </button>
                  </div>
                ))}
              </div>

              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  value={newSubtaskTitle}
                  onChange={(e) => setNewSubtaskTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleAddSubtask();
                    }
                  }}
                  placeholder="Add a subtask… (Enter)"
                  aria-label="New subtask title"
                  style={{
                    flex: 1,
                    padding: '6px 9px',
                    borderRadius: 6,
                    border: `1px solid ${p.border}`,
                    background: p.bg,
                    color: p.text,
                    fontSize: 12,
                  }}
                />
                <button
                  type="button"
                  disabled={!newSubtaskTitle.trim() || savingDetail}
                  onClick={() => void handleAddSubtask()}
                  style={{
                    padding: '6px 10px',
                    borderRadius: 6,
                    border: `1px solid ${p.border}`,
                    background: p.surface2,
                    color: p.text,
                    fontSize: 12,
                    cursor: newSubtaskTitle.trim() ? 'pointer' : 'not-allowed',
                  }}
                >
                  Add
                </button>
              </div>
            </div>

            {/* Delete Task */}
            <div
              style={{
                marginTop: 'auto',
                paddingTop: 12,
                borderTop: `1px solid ${p.borderSubtle}`,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              {!confirmDelete ? (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  style={{
                    padding: '6px 10px',
                    borderRadius: 6,
                    border: `1px solid ${p.border}`,
                    background: 'transparent',
                    color: p.red,
                    fontSize: 12,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                  }}
                >
                  <Trash2 size={13} />
                  Delete task
                </button>
              ) : (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 12, color: p.red, fontWeight: 500 }}>
                    Permanently delete this task?
                  </span>
                  <button
                    type="button"
                    disabled={savingDetail}
                    onClick={() => void handleDeleteTask(selectedTask.id)}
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
                    Confirm delete
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    style={{
                      padding: '5px 9px',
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
                </div>
              )}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
