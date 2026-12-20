import React, { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import {
  Bot,
  Check,
  Copy,
  Eye,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { API_ROUTES } from '../../../shared/api-contract';
import type { Invitation, RoomMember } from '../../../shared/contracts';
import { useCrewStore } from '../../lib/store';

function formatRelative(ts: number): string {
  const diff = ts - Date.now();
  if (diff > 0) {
    const hrs = Math.ceil(diff / 3600000);
    if (hrs < 24) return `expires in ${hrs}h`;
    const days = Math.ceil(hrs / 24);
    return `expires in ${days}d`;
  }
  return 'expired';
}

export function PeopleDrawer({ onClose }: { onClose: () => void }): JSX.Element {
  const {
    session,
    activeProject,
    activeRoomId,
    roomSnapshot,
    agents,
    invitations: storeInvitations,
    apiFetch,
    openSpecialTab,
    refreshHome,
    notify,
  } = useCrewStore();

  const [members, setMembers] = useState<RoomMember[]>(roomSnapshot?.members ?? []);
  const [invitations, setInvitations] = useState<Invitation[]>(() =>
    storeInvitations.filter((i) => !activeProject || i.projectId === activeProject.id)
  );
  const [loadingInvites, setLoadingInvites] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Create invitation form
  const [offeredRole, setOfferedRole] = useState<'member' | 'observer'>('member');
  const [targetHandle, setTargetHandle] = useState('');
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [latestInvite, setLatestInvite] = useState<Invitation | null>(null);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  // Add agent to room
  const [selectedAgentId, setSelectedAgentId] = useState('');
  const [addingAgent, setAddingAgent] = useState(false);

  // Confirm member removal
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  useEffect(() => {
    setMembers(roomSnapshot?.members ?? []);
  }, [roomSnapshot?.members]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const loadInvitations = useCallback(async () => {
    if (!activeProject) return;
    setLoadingInvites(true);
    try {
      const res = await apiFetch<{ invitations: Invitation[] }>(API_ROUTES.invitations);
      setInvitations((res.invitations ?? []).filter((i) => i.projectId === activeProject.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load invitations.');
    } finally {
      setLoadingInvites(false);
    }
  }, [activeProject, apiFetch]);

  useEffect(() => {
    void loadInvitations();
  }, [loadInvitations]);

  const currentAccountId = session?.account.id;
  const currentMember = useMemo(
    () => members.find((m) => m.participantId === currentAccountId && m.participantKind === 'human'),
    [members, currentAccountId]
  );

  const isOwner = Boolean(
    (activeProject && currentAccountId && activeProject.ownerAccountId === currentAccountId) ||
      currentMember?.role === 'owner'
  );
  const canInvite = Boolean(isOwner || currentMember?.canInvite);

  const onlineIds = useMemo(() => {
    const set = new Set<string>();
    for (const pr of roomSnapshot?.presence ?? []) {
      if (pr.status === 'online') set.add(pr.accountId);
    }
    return set;
  }, [roomSnapshot?.presence]);

  const humanMembers = useMemo(
    () => members.filter((m) => m.participantKind === 'human'),
    [members]
  );

  const roomAgents = useMemo(
    () => members.filter((m) => m.participantKind === 'agent'),
    [members]
  );

  const agentConfigById = useMemo(() => {
    const map = new Map<string, (typeof agents)[number]>();
    for (const a of agents) map.set(a.id, a);
    return map;
  }, [agents]);

  const availableAgentsToAdd = useMemo(() => {
    const inRoom = new Set(roomAgents.map((a) => a.participantId));
    return agents.filter((a) => !inRoom.has(a.id));
  }, [agents, roomAgents]);

  const handleAddAgent = async () => {
    if (!activeRoomId || !selectedAgentId || addingAgent) return;
    setAddingAgent(true);
    setError(null);
    try {
      const res = await apiFetch<{ members: RoomMember[]; membershipVersion: number }>(
        API_ROUTES.roomMembers(activeRoomId),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            participantId: selectedAgentId,
            participantKind: 'agent',
            role: 'agent',
          }),
        }
      );
      setMembers(res.members);
      setSelectedAgentId('');
      notify('success', 'Agent added to room');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to add agent to room.';
      setError(msg);
      notify('error', msg);
    } finally {
      setAddingAgent(false);
    }
  };

  const handleRemoveParticipant = async (member: RoomMember) => {
    if (!activeRoomId) return;
    setBusyId(member.participantId);
    setError(null);
    try {
      const res = await apiFetch<{ members: RoomMember[]; membershipVersion: number }>(
        API_ROUTES.roomMemberDelete(activeRoomId, member.participantId),
        { method: 'DELETE' }
      );
      setMembers(res.members);
      setConfirmRemoveId(null);
      notify(
        'info',
        member.participantKind === 'human'
          ? `Removed @${member.handle} and revoked active room access`
          : `Removed agent @${member.handle} from room`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to remove participant.';
      setError(msg);
      notify('error', msg);
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateInvitation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeProject || creatingInvite) return;
    setCreatingInvite(true);
    setError(null);
    try {
      const cleanHandle = targetHandle.trim().replace(/^@+/, '');
      const res = await apiFetch<{ invitation: Invitation }>(API_ROUTES.invitations, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: activeProject.id,
          roomId: activeRoomId || undefined,
          offeredRole,
          targetHandle: cleanHandle || undefined,
        }),
      });
      setLatestInvite(res.invitation);
      setTargetHandle('');
      setInvitations((prev) => [res.invitation, ...prev.filter((i) => i.id !== res.invitation.id)]);
      notify('success', `Invitation code created (${res.invitation.code})`);
      await refreshHome();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create invitation.';
      setError(msg);
      notify('error', msg);
    } finally {
      setCreatingInvite(false);
    }
  };

  const handleRevokeInvitation = async (inv: Invitation) => {
    setBusyId(inv.id);
    setError(null);
    try {
      const res = await apiFetch<{ invitation: Invitation }>(API_ROUTES.invitationRevoke(inv.id), {
        method: 'POST',
      });
      setInvitations((prev) => prev.map((i) => (i.id === inv.id ? res.invitation : i)));
      if (latestInvite?.id === inv.id) {
        setLatestInvite(null);
      }
      notify('info', `Invitation ${inv.code} revoked`);
      await refreshHome();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to revoke invitation.';
      setError(msg);
      notify('error', msg);
    } finally {
      setBusyId(null);
    }
  };

  const handleCopyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
      notify('info', `Copied invite code ${code}`);
      window.setTimeout(() => setCopiedCode((cur) => (cur === code ? null : cur)), 1600);
    } catch {
      notify('error', 'Failed to copy invite code');
    }
  };

  const activeInvitations = useMemo(
    () => invitations.filter((i) => i.status === 'pending'),
    [invitations]
  );

  const pastInvitations = useMemo(
    () => invitations.filter((i) => i.status !== 'pending'),
    [invitations]
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="People, Agents, and Invitations"
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'var(--bg-overlay)',
        display: 'flex',
        justifyContent: 'flex-end',
        zIndex: 50,
      }}
    >
      <aside
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 'min(420px, 92vw)',
          height: '100%',
          background: 'var(--bg-surface)',
          borderLeft: '1px solid var(--border)',
          boxShadow: 'var(--shadow-lg)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          color: 'var(--ink)',
        }}
      >
        {/* Drawer Header */}
        <header
          style={{
            padding: '12px 16px',
            borderBottom: '1px solid var(--border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <Users size={16} style={{ color: 'var(--accent)', flexShrink: 0 }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 650 }}>People & Agents</div>
              <div className="truncate" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                {roomSnapshot?.room.name || activeProject?.name || 'Active room'}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close people drawer"
            className="btn btn-ghost btn-icon btn-sm"
          >
            <X size={16} />
          </button>
        </header>

        {/* Drawer Body */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            padding: 16,
            display: 'flex',
            flexDirection: 'column',
            gap: 20,
          }}
        >
          {error && (
            <div
              role="alert"
              style={{
                padding: '8px 10px',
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

          {/* Section 1: People */}
          <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: '0.04em',
                  color: 'var(--ink-muted)',
                }}
              >
                People ({humanMembers.length})
              </span>
            </div>

            {humanMembers.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--ink-faint)' }}>
                No people in this room snapshot.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {humanMembers.map((m) => {
                  const isSelf = m.participantId === currentAccountId;
                  const online = onlineIds.has(m.participantId) || isSelf;
                  const isObserver = m.role === 'observer';
                  const canRemove = isOwner && !isSelf && m.role !== 'owner';
                  const confirming = confirmRemoveId === m.participantId;

                  const roleStyle =
                    m.role === 'owner'
                      ? { color: 'var(--accent)', bg: 'var(--accent-soft)', border: 'var(--accent-border)' }
                      : isObserver
                        ? { color: 'var(--ink-muted)', bg: 'var(--bg-canvas)', border: 'var(--border)' }
                        : { color: 'var(--sky)', bg: 'var(--sky-soft)', border: 'var(--sky-border)' };

                  return (
                    <div
                      key={m.participantId}
                      style={{
                        padding: '9px 10px',
                        borderRadius: 8,
                        border: `1px ${isObserver ? 'dashed' : 'solid'} var(--border)`,
                        background: isObserver ? 'var(--bg-subtle)' : 'var(--bg-canvas)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span
                            title={online ? 'Online' : 'Offline'}
                            style={{
                              width: 8,
                              height: 8,
                              borderRadius: '50%',
                              background: online ? 'var(--emerald)' : 'var(--ink-faint)',
                              flexShrink: 0,
                            }}
                          />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <span style={{ fontSize: 13, fontWeight: 600 }}>
                                {m.displayName}
                                {isSelf ? ' (you)' : ''}
                              </span>
                              <code className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                                @{m.handle}
                              </code>
                            </div>
                            <div style={{ fontSize: 11, color: 'var(--ink-faint)', display: 'flex', alignItems: 'center', gap: 6, marginTop: 2 }}>
                              {isObserver ? (
                                <>
                                  <Eye size={11} />
                                  <span>Read-only observer</span>
                                </>
                              ) : (
                                <>
                                  <Shield size={11} />
                                  <span>
                                    {m.canWrite ? 'Can write' : 'Read-only'}
                                    {m.canApprove ? ' · Can approve edits' : ''}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <span
                            style={{
                              padding: '2px 7px',
                              borderRadius: 999,
                              background: roleStyle.bg,
                              border: `1px solid ${roleStyle.border}`,
                              color: roleStyle.color,
                              fontSize: 10,
                              fontWeight: 600,
                              textTransform: 'capitalize',
                            }}
                          >
                            {m.role}
                          </span>
                          {canRemove && (
                            <button
                              type="button"
                              onClick={() => setConfirmRemoveId(confirming ? null : m.participantId)}
                              title={`Remove @${m.handle}`}
                              aria-label={`Remove @${m.handle} from room`}
                              className="btn btn-ghost btn-icon btn-xs"
                              style={{ color: 'var(--crimson)' }}
                            >
                              <UserMinus size={13} />
                            </button>
                          )}
                        </div>
                      </div>

                      {confirming && (
                        <div
                          style={{
                            padding: '7px 9px',
                            borderRadius: 6,
                            background: 'var(--crimson-soft)',
                            border: '1px solid var(--crimson-border)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 6,
                            fontSize: 11,
                          }}
                        >
                          <div style={{ color: 'var(--crimson)' }}>
                            Remove <strong>@{m.handle}</strong>? Their live connection will be revoked immediately and future room updates will stop.
                          </div>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              disabled={busyId === m.participantId}
                              onClick={() => void handleRemoveParticipant(m)}
                              className="btn btn-danger btn-xs"
                            >
                              {busyId === m.participantId ? 'Revoking…' : 'Remove & revoke'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRemoveId(null)}
                              className="btn btn-secondary btn-xs"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Section 2: Agents in Room */}
          <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: '0.04em',
                  color: 'var(--ink-muted)',
                }}
              >
                Agents in Room ({roomAgents.length})
              </span>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  openSpecialTab('teams');
                }}
                style={{ fontSize: 11, color: 'var(--accent)', fontWeight: 500 }}
              >
                Manage agents →
              </button>
            </div>

            {roomAgents.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--ink-faint)' }}>
                No agents assigned to this room yet.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {roomAgents.map((m) => {
                  const cfg = agentConfigById.get(m.participantId);
                  return (
                    <div
                      key={m.participantId}
                      style={{
                        padding: '8px 10px',
                        borderRadius: 8,
                        border: '1px solid var(--border)',
                        background: 'var(--bg-canvas)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                        <Bot size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 13, fontWeight: 600 }}>{m.displayName}</span>
                            <code className="mono" style={{ fontSize: 11, color: 'var(--accent)' }}>
                              @{m.handle}
                            </code>
                          </div>
                          {cfg && (
                            <div className="mono truncate" style={{ fontSize: 10, color: 'var(--ink-faint)' }}>
                              {cfg.provider} · {cfg.model}
                            </div>
                          )}
                        </div>
                      </div>

                      {canInvite && (
                        <button
                          type="button"
                          disabled={busyId === m.participantId}
                          onClick={() => void handleRemoveParticipant(m)}
                          title={`Remove @${m.handle} from room`}
                          aria-label={`Remove agent @${m.handle} from room`}
                          className="btn btn-ghost btn-icon btn-xs"
                          style={{ color: 'var(--crimson)' }}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Add Agent to Room */}
            {canInvite && activeRoomId && (
              availableAgentsToAdd.length > 0 ? (
                <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
                  <select
                    value={selectedAgentId}
                    onChange={(e) => setSelectedAgentId(e.target.value)}
                    aria-label="Select agent to add to room"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      padding: '6px 8px',
                      borderRadius: 7,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-input)',
                      fontSize: 12,
                    }}
                  >
                    <option value="">Add project agent to room…</option>
                    {availableAgentsToAdd.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name} (@{a.handle}) · {a.model}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={!selectedAgentId || addingAgent}
                    onClick={() => void handleAddAgent()}
                    className="btn btn-secondary btn-sm"
                  >
                    <Plus size={13} />
                    Add
                  </button>
                </div>
              ) : agents.length === 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    openSpecialTab('teams');
                  }}
                  className="btn btn-secondary btn-sm"
                  style={{ alignSelf: 'flex-start' }}
                >
                  <Plus size={13} />
                  Create your first AI agent
                </button>
              ) : null
            )}
          </section>

          {/* Section 3: Project Invitations */}
          {activeProject && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    letterSpacing: '0.04em',
                    color: 'var(--ink-muted)',
                  }}
                >
                  Project Invitations ({activeInvitations.length} active)
                </span>
                <button
                  type="button"
                  onClick={() => void loadInvitations()}
                  disabled={loadingInvites}
                  aria-label="Refresh invitations"
                  className="btn btn-ghost btn-icon btn-xs"
                >
                  <RefreshCw size={12} />
                </button>
              </div>

              {canInvite && (
                <form
                  onSubmit={(e) => void handleCreateInvitation(e)}
                  style={{
                    padding: 12,
                    borderRadius: 9,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-canvas)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <div style={{ fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
                    <UserPlus size={14} style={{ color: 'var(--accent)' }} />
                    Create Invitation
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11, color: 'var(--ink-muted)' }}>
                      <span>Offered Role</span>
                      <select
                        value={offeredRole}
                        onChange={(e) => setOfferedRole(e.target.value as 'member' | 'observer')}
                        style={{
                          padding: '6px 8px',
                          borderRadius: 6,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-input)',
                          color: 'var(--ink)',
                          fontSize: 12,
                        }}
                      >
                        <option value="member">Member (read & write)</option>
                        <option value="observer">Observer (read-only)</option>
                      </select>
                    </label>

                    <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11, color: 'var(--ink-muted)' }}>
                      <span>Target Handle (optional)</span>
                      <input
                        value={targetHandle}
                        onChange={(e) => setTargetHandle(e.target.value)}
                        placeholder="@teammate"
                        style={{
                          padding: '6px 8px',
                          borderRadius: 6,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-input)',
                          color: 'var(--ink)',
                          fontSize: 12,
                        }}
                      />
                    </label>
                  </div>

                  <div style={{ fontSize: 11, color: 'var(--ink-faint)', lineHeight: 1.4 }}>
                    Invitations grant room access only — never arbitrary filesystem access on your machine.
                  </div>

                  <button
                    type="submit"
                    disabled={creatingInvite}
                    className="btn btn-primary btn-sm"
                    style={{ alignSelf: 'flex-start' }}
                  >
                    <Plus size={13} />
                    {creatingInvite ? 'Generating…' : 'Create invite code'}
                  </button>
                </form>
              )}

              {/* Newly Created Invite Code Highlight */}
              {latestInvite && latestInvite.status === 'pending' && (
                <div
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    background: 'var(--emerald-soft)',
                    border: '1px solid var(--emerald-border)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--emerald)' }}>
                    Invite code ready — share with your teammate to join {activeProject.name}:
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <code
                      className="mono"
                      style={{
                        fontSize: 13,
                        fontWeight: 700,
                        color: 'var(--ink)',
                        background: 'var(--bg-surface)',
                        padding: '4px 8px',
                        borderRadius: 6,
                        border: '1px solid var(--border)',
                      }}
                    >
                      {latestInvite.code}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopyCode(latestInvite.code)}
                      className="btn btn-secondary btn-xs"
                    >
                      {copiedCode === latestInvite.code ? (
                        <Check size={12} style={{ color: 'var(--emerald)' }} />
                      ) : (
                        <Copy size={12} />
                      )}
                      {copiedCode === latestInvite.code ? 'Copied' : 'Copy code'}
                    </button>
                  </div>
                </div>
              )}

              {/* Active Invitations List */}
              {activeInvitations.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--ink-faint)' }}>
                  No active pending invitations for this project.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {activeInvitations.map((inv) => (
                    <div
                      key={inv.id}
                      style={{
                        padding: '8px 10px',
                        borderRadius: 8,
                        border: '1px solid var(--border)',
                        background: 'var(--bg-canvas)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <code className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
                            {inv.code}
                          </code>
                          <span
                            style={{
                              padding: '1px 6px',
                              borderRadius: 999,
                              background: 'var(--bg-elevated)',
                              border: '1px solid var(--border-subtle)',
                              fontSize: 10,
                              color: 'var(--ink-muted)',
                              textTransform: 'capitalize',
                            }}
                          >
                            {inv.offeredRole}
                          </span>
                          {inv.targetHandle && (
                            <code className="mono" style={{ fontSize: 10, color: 'var(--accent)' }}>
                              @{inv.targetHandle}
                            </code>
                          )}
                        </div>
                        <div style={{ fontSize: 10, color: 'var(--ink-faint)', marginTop: 2 }}>
                          by {inv.invitedByName} · {formatRelative(inv.expiresAt)}
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                        <button
                          type="button"
                          onClick={() => void handleCopyCode(inv.code)}
                          title="Copy invite code"
                          aria-label={`Copy invite code ${inv.code}`}
                          className="btn btn-ghost btn-icon btn-xs"
                        >
                          {copiedCode === inv.code ? (
                            <Check size={12} style={{ color: 'var(--emerald)' }} />
                          ) : (
                            <Copy size={12} />
                          )}
                        </button>
                        {canInvite && (
                          <button
                            type="button"
                            disabled={busyId === inv.id}
                            onClick={() => void handleRevokeInvitation(inv)}
                            className="btn btn-danger btn-xs"
                          >
                            Revoke
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {pastInvitations.length > 0 && (
                <details style={{ fontSize: 11, color: 'var(--ink-faint)' }}>
                  <summary style={{ cursor: 'pointer', userSelect: 'none' }}>
                    Past invitations ({pastInvitations.length})
                  </summary>
                  <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {pastInvitations.map((inv) => (
                      <div
                        key={inv.id}
                        style={{
                          padding: '5px 8px',
                          borderRadius: 6,
                          background: 'var(--bg-canvas)',
                          border: '1px solid var(--border-subtle)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                        }}
                      >
                        <code className="mono">{inv.code}</code>
                        <span style={{ textTransform: 'capitalize' }}>{inv.status}</span>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </section>
          )}
        </div>
      </aside>
    </div>
  );
}
