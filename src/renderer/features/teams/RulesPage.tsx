import React, { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import {
  Edit3,
  ExternalLink,
  KeyRound,
  Lock,
  PauseCircle,
  PlayCircle,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Scale,
  Search,
  Sparkles,
  Trash2,
  User,
  Users,
  X,
} from 'lucide-react';
import {
  API_ROUTES,
  type CreateConnectorRequest,
  type CreateRuleRequest,
} from '../../../shared/api-contract';
import type { ConnectorConfig, ProjectRule } from '../../../shared/contracts';
import { useCrewStore } from '../../lib/store';

function formatTime(ts: number): string {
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

function parseList(raw: string): string[] {
  return raw
    .split(/[,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

interface RuleFormState {
  id: string | null;
  title: string;
  body: string;
  scope: 'project' | 'personal';
  held: boolean;
  linkCurrentRoom: boolean;
}

interface ConnectorFormState {
  id: string | null;
  kind: 'mcp' | 'skill';
  scope: 'project' | 'personal';
  name: string;
  commandOrUrl: string;
  argsText: string;
  envKeysText: string;
  enabled: boolean;
}

export function RulesPage(): JSX.Element {
  const {
    activeProject,
    activeRoomId,
    rooms,
    rules: storeRules,
    connectors: storeConnectors,
    apiFetch,
    refreshProjectData,
    selectRoom,
    notify,
  } = useCrewStore();

  const projectId = activeProject?.id;

  const [tab, setTab] = useState<'rules' | 'connectors'>('rules');
  const [rules, setRules] = useState<ProjectRule[]>(storeRules);
  const [connectors, setConnectors] = useState<ConnectorConfig[]>(storeConnectors);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  const [ruleFilter, setRuleFilter] = useState<'all' | 'project' | 'personal' | 'held'>('all');
  const [connFilter, setConnFilter] = useState<'all' | 'mcp' | 'skill'>('all');

  const [ruleForm, setRuleForm] = useState<RuleFormState | null>(null);
  const [savingRule, setSavingRule] = useState(false);
  const [confirmDeleteRuleId, setConfirmDeleteRuleId] = useState<string | null>(null);

  const [connForm, setConnForm] = useState<ConnectorFormState | null>(null);
  const [savingConn, setSavingConn] = useState(false);
  const [confirmDeleteConnId, setConfirmDeleteConnId] = useState<string | null>(null);

  useEffect(() => {
    setRules(storeRules);
  }, [storeRules]);

  useEffect(() => {
    setConnectors(storeConnectors);
  }, [storeConnectors]);

  const loadData = useCallback(async () => {
    if (!projectId) {
      setRules([]);
      setConnectors([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [rRes, cRes] = await Promise.all([
        apiFetch<{ rules: ProjectRule[] }>(API_ROUTES.projectRules(projectId)),
        apiFetch<{ connectors: ConnectorConfig[] }>(API_ROUTES.projectConnectors(projectId)),
      ]);
      setRules(rRes.rules ?? []);
      setConnectors(cRes.connectors ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load rules and connectors.');
    } finally {
      setLoading(false);
    }
  }, [projectId, apiFetch]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const roomById = useMemo(() => {
    const map = new Map<string, (typeof rooms)[number]>();
    for (const r of rooms) map.set(r.id, r);
    return map;
  }, [rooms]);

  const activeRoom = activeRoomId ? roomById.get(activeRoomId) ?? null : null;

  const filteredRules = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return rules.filter((r) => {
      if (ruleFilter === 'project' && r.scope !== 'project') return false;
      if (ruleFilter === 'personal' && r.scope !== 'personal') return false;
      if (ruleFilter === 'held' && !r.held) return false;
      if (!q) return true;
      return (
        r.title.toLowerCase().includes(q) ||
        r.body.toLowerCase().includes(q) ||
        r.authorName.toLowerCase().includes(q)
      );
    });
  }, [rules, ruleFilter, searchQuery]);

  const filteredConnectors = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return connectors.filter((c) => {
      if (connFilter !== 'all' && c.kind !== connFilter) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.commandOrUrl.toLowerCase().includes(q) ||
        (c.envKeys ?? []).some((k) => k.toLowerCase().includes(q))
      );
    });
  }, [connectors, connFilter, searchQuery]);

  // --- Rule CRUD ---
  const openNewRule = () => {
    setRuleForm({
      id: null,
      title: '',
      body: '',
      scope: 'project',
      held: false,
      linkCurrentRoom: Boolean(activeRoomId),
    });
  };

  const openEditRule = (rule: ProjectRule) => {
    setRuleForm({
      id: rule.id,
      title: rule.title,
      body: rule.body,
      scope: rule.scope,
      held: rule.held,
      linkCurrentRoom: Boolean(rule.provenanceRoomId),
    });
  };

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId || !ruleForm || !ruleForm.title.trim() || !ruleForm.body.trim() || savingRule) {
      return;
    }
    setSavingRule(true);
    setError(null);
    try {
      if (ruleForm.id) {
        const res = await apiFetch<{ rule: ProjectRule }>(API_ROUTES.ruleById(ruleForm.id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: ruleForm.title.trim(),
            body: ruleForm.body.trim(),
            scope: ruleForm.scope,
            held: ruleForm.held,
          }),
        });
        setRules((prev) => prev.map((r) => (r.id === res.rule.id ? res.rule : r)));
        notify('success', `Rule "${res.rule.title}" updated`);
      } else {
        const payload: CreateRuleRequest = {
          title: ruleForm.title.trim(),
          body: ruleForm.body.trim(),
          scope: ruleForm.scope,
          held: ruleForm.held,
          provenanceRoomId: ruleForm.linkCurrentRoom && activeRoomId ? activeRoomId : undefined,
        };
        const res = await apiFetch<{ rule: ProjectRule }>(API_ROUTES.projectRules(projectId), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        setRules((prev) => [res.rule, ...prev.filter((r) => r.id !== res.rule.id)]);
        notify('success', `Rule "${res.rule.title}" saved`);
      }
      setRuleForm(null);
      await refreshProjectData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save rule.';
      setError(msg);
      notify('error', msg);
    } finally {
      setSavingRule(false);
    }
  };

  const handleToggleRuleHeld = async (rule: ProjectRule) => {
    try {
      const res = await apiFetch<{ rule: ProjectRule }>(API_ROUTES.ruleById(rule.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ held: !rule.held }),
      });
      setRules((prev) => prev.map((r) => (r.id === res.rule.id ? res.rule : r)));
      notify('info', res.rule.held ? `Rule "${res.rule.title}" placed on hold` : `Rule "${res.rule.title}" active`);
      await refreshProjectData();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to toggle rule state.');
    }
  };

  const handleDeleteRule = async (ruleId: string) => {
    try {
      await apiFetch<{ ok: boolean }>(API_ROUTES.ruleById(ruleId), { method: 'DELETE' });
      setRules((prev) => prev.filter((r) => r.id !== ruleId));
      setConfirmDeleteRuleId(null);
      notify('info', 'Rule deleted');
      await refreshProjectData();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to delete rule.');
    }
  };

  // --- Connector CRUD ---
  const openNewConnector = () => {
    setConnForm({
      id: null,
      kind: 'mcp',
      scope: 'project',
      name: '',
      commandOrUrl: '',
      argsText: '',
      envKeysText: '',
      enabled: true,
    });
  };

  const openEditConnector = (conn: ConnectorConfig) => {
    setConnForm({
      id: conn.id,
      kind: conn.kind,
      scope: conn.scope,
      name: conn.name,
      commandOrUrl: conn.commandOrUrl,
      argsText: (conn.args ?? []).join(', '),
      envKeysText: (conn.envKeys ?? []).join(', '),
      enabled: conn.enabled,
    });
  };

  const handleSaveConnector = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId || !connForm || !connForm.name.trim() || !connForm.commandOrUrl.trim() || savingConn) {
      return;
    }
    setSavingConn(true);
    setError(null);
    try {
      const args = parseList(connForm.argsText);
      const envKeys = parseList(connForm.envKeysText).map((k) =>
        k.replace(/=.*$/, '').trim().replace(/[^A-Za-z0-9_]/g, '_')
      ).filter(Boolean);

      if (connForm.id) {
        const res = await apiFetch<{ connector: ConnectorConfig }>(
          API_ROUTES.connectorById(connForm.id),
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              kind: connForm.kind,
              scope: connForm.scope,
              name: connForm.name.trim(),
              commandOrUrl: connForm.commandOrUrl.trim(),
              args,
              envKeys,
              enabled: connForm.enabled,
            }),
          }
        );
        setConnectors((prev) => prev.map((c) => (c.id === res.connector.id ? res.connector : c)));
        notify('success', `Updated ${res.connector.name}`);
      } else {
        const payload: CreateConnectorRequest = {
          kind: connForm.kind,
          scope: connForm.scope,
          name: connForm.name.trim(),
          commandOrUrl: connForm.commandOrUrl.trim(),
          args: args.length > 0 ? args : undefined,
          envKeys: envKeys.length > 0 ? envKeys : undefined,
          enabled: connForm.enabled,
        };
        const res = await apiFetch<{ connector: ConnectorConfig }>(
          API_ROUTES.projectConnectors(projectId),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }
        );
        setConnectors((prev) => [res.connector, ...prev.filter((c) => c.id !== res.connector.id)]);
        notify('success', `Added ${res.connector.name}`);
      }
      setConnForm(null);
      await refreshProjectData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save connector.';
      setError(msg);
      notify('error', msg);
    } finally {
      setSavingConn(false);
    }
  };

  const handleToggleConnector = async (conn: ConnectorConfig) => {
    try {
      const res = await apiFetch<{ connector: ConnectorConfig }>(
        API_ROUTES.connectorById(conn.id),
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !conn.enabled }),
        }
      );
      setConnectors((prev) => prev.map((c) => (c.id === res.connector.id ? res.connector : c)));
      await refreshProjectData();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to toggle connector.');
    }
  };

  const handleDeleteConnector = async (connId: string) => {
    try {
      await apiFetch<{ ok: boolean }>(API_ROUTES.connectorById(connId), { method: 'DELETE' });
      setConnectors((prev) => prev.filter((c) => c.id !== connId));
      setConfirmDeleteConnId(null);
      notify('info', 'Connector removed');
      await refreshProjectData();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to remove connector.');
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
          color: 'var(--ink-muted)',
          background: 'var(--bg-canvas)',
        }}
      >
        Open a project to manage workspace rules, MCP connectors, and skills.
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
        background: 'var(--bg-canvas)',
        color: 'var(--ink)',
        overflow: 'hidden',
      }}
    >
      {/* Header */}
      <header
        style={{
          padding: '12px 16px',
          borderBottom: '1px solid var(--border)',
          background: 'var(--bg-surface)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div
            style={{
              display: 'inline-flex',
              padding: 2,
              borderRadius: 8,
              background: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
            }}
          >
            <button
              type="button"
              onClick={() => setTab('rules')}
              style={{
                padding: '5px 12px',
                borderRadius: 6,
                background: tab === 'rules' ? 'var(--bg-elevated)' : 'transparent',
                color: tab === 'rules' ? 'var(--ink)' : 'var(--ink-muted)',
                fontSize: 12,
                fontWeight: tab === 'rules' ? 600 : 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <Scale size={14} />
              Rules
              <span style={{ fontSize: 11, opacity: 0.75 }}>{rules.length}</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('connectors')}
              style={{
                padding: '5px 12px',
                borderRadius: 6,
                background: tab === 'connectors' ? 'var(--bg-elevated)' : 'transparent',
                color: tab === 'connectors' ? 'var(--ink)' : 'var(--ink-muted)',
                fontSize: 12,
                fontWeight: tab === 'connectors' ? 600 : 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <Plug size={14} />
              Connectors & Skills
              <span style={{ fontSize: 11, opacity: 0.75 }}>{connectors.length}</span>
            </button>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '4px 9px',
              borderRadius: 7,
              border: '1px solid var(--border)',
              background: 'var(--bg-input)',
              minWidth: 180,
              flex: '0 1 250px',
              marginLeft: 'auto',
            }}
          >
            <Search size={13} style={{ color: 'var(--ink-faint)', flexShrink: 0 }} />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={tab === 'rules' ? 'Search rules…' : 'Search connectors & skills…'}
              aria-label="Search rules or connectors"
              style={{ flex: 1, minWidth: 0, border: 'none', background: 'transparent', fontSize: 12 }}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                style={{ color: 'var(--ink-faint)', display: 'flex' }}
              >
                <X size={12} />
              </button>
            )}
          </div>

          <button type="button" onClick={() => void loadData()} disabled={loading} className="btn btn-secondary btn-sm">
            <RefreshCw size={12} />
            Refresh
          </button>

          {tab === 'rules' ? (
            <button type="button" onClick={openNewRule} className="btn btn-primary btn-sm">
              <Plus size={14} />
              New Rule
            </button>
          ) : (
            <button type="button" onClick={openNewConnector} className="btn btn-primary btn-sm">
              <Plus size={14} />
              Add Connector / Skill
            </button>
          )}
        </div>

        {/* Filter Pills */}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {tab === 'rules'
            ? (
                [
                  { id: 'all', label: 'All' },
                  { id: 'project', label: 'Project' },
                  { id: 'personal', label: 'Personal' },
                  { id: 'held', label: 'Held' },
                ] as const
              ).map((pill) => {
                const active = ruleFilter === pill.id;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setRuleFilter(pill.id)}
                    style={{
                      padding: '4px 10px',
                      borderRadius: 999,
                      border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border)'}`,
                      background: active ? 'var(--accent-soft)' : 'transparent',
                      color: active ? 'var(--accent)' : 'var(--ink-muted)',
                      fontSize: 12,
                      fontWeight: active ? 600 : 500,
                    }}
                  >
                    {pill.label}
                  </button>
                );
              })
            : (
                [
                  { id: 'all', label: 'All' },
                  { id: 'mcp', label: 'MCP Servers' },
                  { id: 'skill', label: 'Skills' },
                ] as const
              ).map((pill) => {
                const active = connFilter === pill.id;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setConnFilter(pill.id)}
                    style={{
                      padding: '4px 10px',
                      borderRadius: 999,
                      border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border)'}`,
                      background: active ? 'var(--accent-soft)' : 'transparent',
                      color: active ? 'var(--accent)' : 'var(--ink-muted)',
                      fontSize: 12,
                      fontWeight: active ? 600 : 500,
                    }}
                  >
                    {pill.label}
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
              background: 'var(--crimson-soft)',
              border: '1px solid var(--crimson-border)',
              color: 'var(--crimson)',
              fontSize: 12,
            }}
          >
            {error}
          </div>
        )}
      </header>

      {/* Scrollable Body */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 16 }}>
        <div style={{ maxWidth: 900, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
          {tab === 'rules' ? (
            <>
              {/* Rule Form */}
              {ruleForm && (
                <form
                  onSubmit={(e) => void handleSaveRule(e)}
                  style={{
                    padding: 16,
                    borderRadius: 10,
                    border: '1px solid var(--accent-border)',
                    background: 'var(--bg-surface)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 11,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ fontSize: 14, fontWeight: 650 }}>
                      {ruleForm.id ? 'Edit rule' : 'New project or personal rule'}
                    </span>
                    <button
                      type="button"
                      onClick={() => setRuleForm(null)}
                      aria-label="Close rule form"
                      style={{ color: 'var(--ink-muted)' }}
                    >
                      <X size={15} />
                    </button>
                  </div>

                  <input
                    required
                    autoFocus
                    value={ruleForm.title}
                    onChange={(e) => setRuleForm((prev) => (prev ? { ...prev, title: e.target.value } : null))}
                    placeholder="Rule title (e.g. Always run typecheck before proposing edits)"
                    style={{
                      padding: '8px 10px',
                      borderRadius: 7,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-input)',
                      fontWeight: 600,
                    }}
                  />

                  <textarea
                    required
                    rows={4}
                    value={ruleForm.body}
                    onChange={(e) => setRuleForm((prev) => (prev ? { ...prev, body: e.target.value } : null))}
                    placeholder="Write explicit guidance applied to agent runs…"
                    style={{
                      padding: '8px 10px',
                      borderRadius: 7,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-input)',
                      resize: 'vertical',
                    }}
                  />

                  <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                      <span style={{ color: 'var(--ink-muted)' }}>Scope:</span>
                      <select
                        value={ruleForm.scope}
                        onChange={(e) =>
                          setRuleForm((prev) =>
                            prev ? { ...prev, scope: e.target.value as 'project' | 'personal' } : null
                          )
                        }
                        style={{
                          padding: '5px 8px',
                          borderRadius: 6,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-input)',
                        }}
                      >
                        <option value="project">Project (team-wide)</option>
                        <option value="personal">Personal (only me)</option>
                      </select>
                    </label>

                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={ruleForm.held}
                        onChange={(e) => setRuleForm((prev) => (prev ? { ...prev, held: e.target.checked } : null))}
                      />
                      <span>Hold rule (awaiting owner approval)</span>
                    </label>

                    {!ruleForm.id && activeRoom && (
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={ruleForm.linkCurrentRoom}
                          onChange={(e) =>
                            setRuleForm((prev) => (prev ? { ...prev, linkCurrentRoom: e.target.checked } : null))
                          }
                        />
                        <span>Link provenance to {activeRoom.name}</span>
                      </label>
                    )}
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" onClick={() => setRuleForm(null)} className="btn btn-secondary btn-sm">
                      Cancel
                    </button>
                    <button type="submit" disabled={savingRule} className="btn btn-primary btn-sm">
                      <Save size={13} />
                      {savingRule ? 'Saving…' : 'Save rule'}
                    </button>
                  </div>
                </form>
              )}

              {/* Rules List */}
              {rules.length === 0 && !loading ? (
                <div
                  style={{
                    padding: 40,
                    textAlign: 'center',
                    borderRadius: 10,
                    border: '1px dashed var(--border)',
                    background: 'var(--bg-surface)',
                    color: 'var(--ink-muted)',
                  }}
                >
                  <Scale size={28} style={{ color: 'var(--ink-faint)', marginBottom: 10 }} />
                  <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)', marginBottom: 6 }}>
                    No workspace rules configured
                  </div>
                  <div style={{ fontSize: 12, maxWidth: 420, margin: '0 auto 14px', lineHeight: 1.5 }}>
                    Add project-wide or personal rules with explicit provenance so agents follow your repository conventions consistently.
                  </div>
                  <button type="button" onClick={openNewRule} className="btn btn-primary btn-sm">
                    <Plus size={14} />
                    Create first rule
                  </button>
                </div>
              ) : filteredRules.length === 0 ? (
                <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-faint)', fontSize: 12 }}>
                  No rules match your current filter.
                </div>
              ) : (
                filteredRules.map((rule) => {
                  const provRoom = rule.provenanceRoomId ? roomById.get(rule.provenanceRoomId) : undefined;
                  const confirming = confirmDeleteRuleId === rule.id;
                  return (
                    <article
                      key={rule.id}
                      style={{
                        padding: 15,
                        borderRadius: 10,
                        border: `1px solid ${rule.held ? 'var(--amber-border)' : 'var(--border)'}`,
                        background: 'var(--bg-surface)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 9,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                padding: '2px 7px',
                                borderRadius: 999,
                                background: rule.scope === 'project' ? 'var(--sky-soft)' : 'var(--bg-elevated)',
                                border: `1px solid ${rule.scope === 'project' ? 'var(--sky-border)' : 'var(--border)'}`,
                                color: rule.scope === 'project' ? 'var(--sky)' : 'var(--ink-muted)',
                                fontSize: 11,
                                fontWeight: 600,
                              }}
                            >
                              {rule.scope === 'project' ? <Users size={11} /> : <User size={11} />}
                              {rule.scope === 'project' ? 'Project' : 'Personal'}
                            </span>
                            {rule.held && (
                              <span
                                style={{
                                  padding: '2px 8px',
                                  borderRadius: 999,
                                  background: 'var(--amber-soft)',
                                  border: '1px solid var(--amber-border)',
                                  color: 'var(--amber)',
                                  fontSize: 11,
                                  fontWeight: 600,
                                }}
                              >
                                Held · awaiting approval
                              </span>
                            )}
                          </div>
                          <h3 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>{rule.title}</h3>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <button
                            type="button"
                            onClick={() => void handleToggleRuleHeld(rule)}
                            className="btn btn-secondary btn-xs"
                            title={rule.held ? 'Release rule to become active' : 'Place rule on hold'}
                          >
                            {rule.held ? <PlayCircle size={12} /> : <PauseCircle size={12} />}
                            {rule.held ? 'Approve & activate' : 'Hold'}
                          </button>
                          <button type="button" onClick={() => openEditRule(rule)} className="btn btn-secondary btn-xs">
                            <Edit3 size={12} />
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteRuleId(confirming ? null : rule.id)}
                            aria-label={`Delete rule ${rule.title}`}
                            className="btn btn-ghost btn-xs"
                            style={{ color: 'var(--crimson)' }}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>

                      <div style={{ fontSize: 13, lineHeight: 1.5, whiteSpace: 'pre-wrap', color: 'var(--ink-secondary)' }}>
                        {rule.body}
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 12,
                          flexWrap: 'wrap',
                          paddingTop: 8,
                          borderTop: '1px solid var(--border-subtle)',
                          fontSize: 11,
                          color: 'var(--ink-muted)',
                        }}
                      >
                        <span>By {rule.authorName}</span>
                        <span>Updated {formatTime(rule.updatedAt)}</span>
                        {rule.provenanceRoomId && (
                          provRoom ? (
                            <button
                              type="button"
                              onClick={() => void selectRoom(provRoom.id)}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                padding: '2px 7px',
                                borderRadius: 5,
                                background: 'var(--accent-soft)',
                                border: '1px solid var(--accent-border)',
                                color: 'var(--accent)',
                                fontSize: 11,
                              }}
                            >
                              <ExternalLink size={11} />
                              Source: {provRoom.name}
                            </button>
                          ) : (
                            <span style={{ color: 'var(--ink-faint)' }}>Provenance room unavailable</span>
                          )
                        )}
                      </div>

                      {confirming && (
                        <div
                          style={{
                            padding: '8px 10px',
                            borderRadius: 7,
                            background: 'var(--crimson-soft)',
                            border: '1px solid var(--crimson-border)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            fontSize: 12,
                          }}
                        >
                          <span style={{ color: 'var(--crimson)' }}>Delete rule "{rule.title}"?</span>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              onClick={() => void handleDeleteRule(rule.id)}
                              className="btn btn-danger btn-xs"
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteRuleId(null)}
                              className="btn btn-secondary btn-xs"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </article>
                  );
                })
              )}
            </>
          ) : (
            /* Connectors & Skills Tab */
            <>
              {connForm && (
                <form
                  onSubmit={(e) => void handleSaveConnector(e)}
                  style={{
                    padding: 16,
                    borderRadius: 10,
                    border: '1px solid var(--accent-border)',
                    background: 'var(--bg-surface)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 11,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ fontSize: 14, fontWeight: 650 }}>
                      {connForm.id ? 'Edit connector / skill' : 'Add MCP connector or skill'}
                    </span>
                    <button
                      type="button"
                      onClick={() => setConnForm(null)}
                      aria-label="Close connector form"
                      style={{ color: 'var(--ink-muted)' }}
                    >
                      <X size={15} />
                    </button>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                      <span style={{ fontWeight: 600 }}>Kind</span>
                      <select
                        value={connForm.kind}
                        onChange={(e) =>
                          setConnForm((prev) => (prev ? { ...prev, kind: e.target.value as 'mcp' | 'skill' } : null))
                        }
                        style={{
                          padding: '6px 8px',
                          borderRadius: 6,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-input)',
                        }}
                      >
                        <option value="mcp">MCP Server</option>
                        <option value="skill">Skill</option>
                      </select>
                    </label>

                    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                      <span style={{ fontWeight: 600 }}>Scope</span>
                      <select
                        value={connForm.scope}
                        onChange={(e) =>
                          setConnForm((prev) =>
                            prev ? { ...prev, scope: e.target.value as 'project' | 'personal' } : null
                          )
                        }
                        style={{
                          padding: '6px 8px',
                          borderRadius: 6,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-input)',
                        }}
                      >
                        <option value="project">Project</option>
                        <option value="personal">Personal</option>
                      </select>
                    </label>

                    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                      <span style={{ fontWeight: 600 }}>Name</span>
                      <input
                        required
                        autoFocus
                        value={connForm.name}
                        onChange={(e) => setConnForm((prev) => (prev ? { ...prev, name: e.target.value } : null))}
                        placeholder="e.g. filesystem-mcp"
                        style={{
                          padding: '6px 9px',
                          borderRadius: 6,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-input)',
                        }}
                      />
                    </label>
                  </div>

                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                    <span style={{ fontWeight: 600 }}>Command or Endpoint URL</span>
                    <input
                      required
                      value={connForm.commandOrUrl}
                      onChange={(e) => setConnForm((prev) => (prev ? { ...prev, commandOrUrl: e.target.value } : null))}
                      placeholder={
                        connForm.kind === 'mcp'
                          ? 'e.g. npx or https://mcp.example.com/sse'
                          : 'e.g. ./skills/review/SKILL.md or https://…'
                      }
                      className="mono"
                      style={{
                        padding: '7px 10px',
                        borderRadius: 7,
                        border: '1px solid var(--border)',
                        background: 'var(--bg-input)',
                      }}
                    />
                  </label>

                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                    <span style={{ fontWeight: 600 }}>Arguments (optional, comma-separated)</span>
                    <input
                      value={connForm.argsText}
                      onChange={(e) => setConnForm((prev) => (prev ? { ...prev, argsText: e.target.value } : null))}
                      placeholder="e.g. -y, @modelcontextprotocol/server-filesystem, ."
                      className="mono"
                      style={{
                        padding: '7px 10px',
                        borderRadius: 7,
                        border: '1px solid var(--border)',
                        background: 'var(--bg-input)',
                      }}
                    />
                  </label>

                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                    <span style={{ fontWeight: 600 }}>Required Env Variable Names (names only, comma-separated)</span>
                    <input
                      value={connForm.envKeysText}
                      onChange={(e) => setConnForm((prev) => (prev ? { ...prev, envKeysText: e.target.value } : null))}
                      placeholder="e.g. GITHUB_TOKEN, LINEAR_API_KEY"
                      className="mono"
                      style={{
                        padding: '7px 10px',
                        borderRadius: 7,
                        border: '1px solid var(--border)',
                        background: 'var(--bg-input)',
                      }}
                    />
                    <span style={{ fontSize: 11, color: 'var(--ink-faint)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <Lock size={11} />
                      Only variable names are stored in project config. Never enter secret values in plaintext.
                    </span>
                  </label>

                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={connForm.enabled}
                      onChange={(e) => setConnForm((prev) => (prev ? { ...prev, enabled: e.target.checked } : null))}
                    />
                    <span>Enabled</span>
                  </label>

                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" onClick={() => setConnForm(null)} className="btn btn-secondary btn-sm">
                      Cancel
                    </button>
                    <button type="submit" disabled={savingConn} className="btn btn-primary btn-sm">
                      <Save size={13} />
                      {savingConn ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                </form>
              )}

              {connectors.length === 0 && !loading ? (
                <div
                  style={{
                    padding: 40,
                    textAlign: 'center',
                    borderRadius: 10,
                    border: '1px dashed var(--border)',
                    background: 'var(--bg-surface)',
                    color: 'var(--ink-muted)',
                  }}
                >
                  <Plug size={28} style={{ color: 'var(--ink-faint)', marginBottom: 10 }} />
                  <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)', marginBottom: 6 }}>
                    No MCP connectors or skills registered
                  </div>
                  <div style={{ fontSize: 12, maxWidth: 440, margin: '0 auto 14px', lineHeight: 1.5 }}>
                    Register local MCP servers or reusable skills here. Project membership stays cleanly separated from local environment credentials.
                  </div>
                  <button type="button" onClick={openNewConnector} className="btn btn-primary btn-sm">
                    <Plus size={14} />
                    Add first connector
                  </button>
                </div>
              ) : filteredConnectors.length === 0 ? (
                <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-faint)', fontSize: 12 }}>
                  No connectors or skills match your current filter.
                </div>
              ) : (
                filteredConnectors.map((conn) => {
                  const confirming = confirmDeleteConnId === conn.id;
                  return (
                    <article
                      key={conn.id}
                      style={{
                        padding: 15,
                        borderRadius: 10,
                        border: '1px solid var(--border)',
                        background: 'var(--bg-surface)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 9,
                        opacity: conn.enabled ? 1 : 0.65,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                padding: '2px 7px',
                                borderRadius: 999,
                                background: conn.kind === 'mcp' ? 'var(--accent-soft)' : 'var(--sky-soft)',
                                border: `1px solid ${conn.kind === 'mcp' ? 'var(--accent-border)' : 'var(--sky-border)'}`,
                                color: conn.kind === 'mcp' ? 'var(--accent)' : 'var(--sky)',
                                fontSize: 10,
                                fontWeight: 700,
                                textTransform: 'uppercase',
                              }}
                            >
                              {conn.kind === 'mcp' ? <Plug size={10} /> : <Sparkles size={10} />}
                              {conn.kind}
                            </span>
                            <span
                              style={{
                                padding: '2px 7px',
                                borderRadius: 999,
                                background: 'var(--bg-elevated)',
                                color: 'var(--ink-muted)',
                                fontSize: 10,
                                textTransform: 'capitalize',
                              }}
                            >
                              {conn.scope}
                            </span>
                            <span style={{ fontSize: 14, fontWeight: 650 }}>{conn.name}</span>
                          </div>

                          <code
                            className="mono"
                            style={{
                              fontSize: 12,
                              color: 'var(--ink-secondary)',
                              background: 'var(--bg-canvas)',
                              padding: '5px 8px',
                              borderRadius: 6,
                              border: '1px solid var(--border-subtle)',
                              wordBreak: 'break-all',
                            }}
                          >
                            {conn.commandOrUrl}
                            {conn.args && conn.args.length > 0 ? ` ${conn.args.join(' ')}` : ''}
                          </code>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <label
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                              fontSize: 11,
                              color: conn.enabled ? 'var(--emerald)' : 'var(--ink-faint)',
                              cursor: 'pointer',
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={conn.enabled}
                              onChange={() => void handleToggleConnector(conn)}
                            />
                            {conn.enabled ? 'Enabled' : 'Disabled'}
                          </label>
                          <button type="button" onClick={() => openEditConnector(conn)} className="btn btn-secondary btn-xs">
                            <Edit3 size={12} />
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteConnId(confirming ? null : conn.id)}
                            aria-label={`Delete ${conn.name}`}
                            className="btn btn-ghost btn-xs"
                            style={{ color: 'var(--crimson)' }}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>

                      {conn.envKeys && conn.envKeys.length > 0 && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 11, color: 'var(--ink-faint)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <KeyRound size={11} />
                            Env keys:
                          </span>
                          {conn.envKeys.map((keyName) => (
                            <code
                              key={keyName}
                              className="mono"
                              style={{
                                padding: '2px 7px',
                                borderRadius: 5,
                                background: 'var(--bg-elevated)',
                                border: '1px solid var(--border-subtle)',
                                fontSize: 11,
                                color: 'var(--ink-secondary)',
                              }}
                            >
                              ${keyName}
                            </code>
                          ))}
                        </div>
                      )}

                      {confirming && (
                        <div
                          style={{
                            padding: '8px 10px',
                            borderRadius: 7,
                            background: 'var(--crimson-soft)',
                            border: '1px solid var(--crimson-border)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            fontSize: 12,
                          }}
                        >
                          <span style={{ color: 'var(--crimson)' }}>Remove "{conn.name}"?</span>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              onClick={() => void handleDeleteConnector(conn.id)}
                              className="btn btn-danger btn-xs"
                            >
                              Remove
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteConnId(null)}
                              className="btn btn-secondary btn-xs"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </article>
                  );
                })
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
