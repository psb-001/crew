import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import {
  AlertTriangle,
  AtSign,
  Bot,
  FileCode2,
  ListChecks,
  Paperclip,
  RefreshCw,
  Search,
  Send,
  Users,
  X,
} from 'lucide-react';
import { useCrewStore } from '../../lib/store';
import { API_ROUTES } from '../../../shared/api-contract';
import { evaluateMentionAdmission } from '../../../shared/index';
import type {
  AgentConfig,
  ID,
  MentionAdmissionItem,
  MentionAdmissionStatus,
  MessageAttachment,
  RoomMember,
  Team,
  TeamSelectionRef,
} from '../../../shared/contracts';
import { MentionMenu, buildMentionOptions, type MentionOption } from './MentionMenu';
import { ComposerAgentPicker } from './ComposerAgentPicker';

function pinnedAgentStorageKey(accountId: ID, roomId: ID): string {
  return `crew:composerPinnedAgent:${accountId}:${roomId}`;
}

function readPinnedAgentChoice(accountId: ID, roomId: ID): ID | null | undefined {
  try {
    const raw = localStorage.getItem(pinnedAgentStorageKey(accountId, roomId));
    if (raw === null) return undefined;
    if (raw === 'none') return null;
    return raw || undefined;
  } catch {
    return undefined;
  }
}

function writePinnedAgentChoice(accountId: ID, roomId: ID, agentId: ID | null): void {
  try {
    localStorage.setItem(
      pinnedAgentStorageKey(accountId, roomId),
      agentId === null ? 'none' : agentId,
    );
  } catch {
    // Ignore storage quota / privacy errors
  }
}

export interface ComposerProps {
  onMessageSent?: () => void;
  onInputStateChange?: (isEmpty: boolean) => void;
}

interface MentionTrigger {
  start: number;
  end: number;
  query: string;
}

function detectMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const before = text.slice(0, caret);
  const match = /(^|[\s([{"'])@([A-Za-z0-9._-]{0,40})$/.exec(before);
  if (!match) return null;
  const atPos = caret - match[2].length - 1;
  return { start: atPos, end: caret, query: match[2] };
}

function admissionBadgeMeta(status: MentionAdmissionStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case 'will_receive':
      return { label: 'Will receive', className: 'badge badge-emerald' };
    case 'needs_invitation':
      return { label: 'Outside room', className: 'badge badge-amber' };
    case 'excluded_dm_outsider':
      return { label: 'DM excluded', className: 'badge badge-crimson' };
    case 'stale_team':
      return { label: 'Stale team', className: 'badge badge-crimson' };
    case 'reference_only':
      return { label: 'Reference only', className: 'badge badge-muted' };
    case 'unavailable':
    default:
      return { label: 'Unavailable', className: 'badge badge-muted' };
  }
}

export function Composer({ onMessageSent, onInputStateChange }: ComposerProps): JSX.Element {
  const {
    session,
    roomSnapshot,
    activeRoomId,
    activeCheckoutPath,
    activeProject,
    agents,
    teams,
    draft,
    prefs,
    sendMessage,
    saveDraft,
    apiFetch,
    refreshProjectData,
    notify,
  } = useCrewStore();

  const room = roomSnapshot?.room ?? null;

  // Immediate server-confirmed agent & room-member updates (bridges 1-5ms WS delivery lag cleanly)
  const [recentServerAgents, setRecentServerAgents] = useState<Record<ID, AgentConfig>>({});
  const [syncedMembers, setSyncedMembers] = useState<{
    roomId: ID;
    membershipVersion: number;
    members: RoomMember[];
  } | null>(null);

  // Prune server-confirmed local cache as soon as store/snapshot catches up
  useEffect(() => {
    setRecentServerAgents((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      const storeById = new Map<ID, AgentConfig>();
      for (const a of agents) storeById.set(a.id, a);
      for (const a of roomSnapshot?.agents ?? []) {
        const cur = storeById.get(a.id);
        if (!cur || a.version > cur.version || a.updatedAt > cur.updatedAt) {
          storeById.set(a.id, a);
        }
      }
      let changed = false;
      const next: Record<ID, AgentConfig> = {};
      for (const id of keys) {
        const cached = prev[id];
        const live = storeById.get(id);
        const caughtUp =
          Boolean(live) &&
          (live!.version >= cached.version && live!.updatedAt >= cached.updatedAt);
        const wrongProject = Boolean(activeProject && cached.projectId !== activeProject.id);
        if (caughtUp || wrongProject) {
          changed = true;
        } else {
          next[id] = cached;
        }
      }
      return changed ? next : prev;
    });
  }, [agents, roomSnapshot?.agents, activeProject]);

  useEffect(() => {
    setSyncedMembers((prev) => {
      if (!prev) return null;
      if (!room || prev.roomId !== room.id) return null;
      if ((roomSnapshot?.membershipVersion ?? -1) >= prev.membershipVersion) return null;
      return prev;
    });
  }, [room, roomSnapshot?.membershipVersion]);

  const members = useMemo(() => {
    const snapMembers = roomSnapshot?.members ?? [];
    if (
      room &&
      syncedMembers &&
      syncedMembers.roomId === room.id &&
      syncedMembers.membershipVersion > (roomSnapshot?.membershipVersion ?? -1)
    ) {
      return syncedMembers.members;
    }
    return snapMembers;
  }, [room, roomSnapshot, syncedMembers]);

  const effectiveAgents = useMemo(() => {
    const snapAgents = roomSnapshot?.agents ?? [];
    const projAgents = room ? agents.filter((a) => a.projectId === room.projectId) : agents;
    const base = projAgents.length > 0 ? projAgents : snapAgents;
    const byId = new Map<ID, AgentConfig>();
    for (const a of base) {
      byId.set(a.id, a);
    }
    for (const s of snapAgents) {
      const existing = byId.get(s.id);
      if (!existing && projAgents.length === 0) {
        byId.set(s.id, s);
      } else if (existing && (s.version > existing.version || s.updatedAt > existing.updatedAt)) {
        byId.set(s.id, s);
      }
    }
    for (const recent of Object.values(recentServerAgents)) {
      if (room && recent.projectId !== room.projectId) continue;
      const existing = byId.get(recent.id);
      if (!existing || recent.version > existing.version || recent.updatedAt > existing.updatedAt) {
        byId.set(recent.id, recent);
      }
    }
    return Array.from(byId.values());
  }, [roomSnapshot, agents, room, recentServerAgents]);

  const effectiveTeams = useMemo(
    () => (roomSnapshot?.teams?.length ? roomSnapshot.teams : teams),
    [roomSnapshot, teams],
  );
  const checkoutPath = activeCheckoutPath || room?.worktreePath || activeProject?.rootPath || null;

  const accountId = session?.account.id ?? null;
  const currentMember = useMemo(
    () => members.find((m) => m.participantKind === 'human' && m.participantId === accountId) ?? null,
    [members, accountId],
  );
  const canWrite = Boolean(room && !room.archived && (!currentMember || currentMember.canWrite));
  const canInvite = Boolean(room && room.kind !== 'dm' && (!currentMember || currentMember.canInvite));

  const [text, setText] = useState('');
  const [selectedAgentIds, setSelectedAgentIds] = useState<ID[]>([]);
  const [selectedTeams, setSelectedTeams] = useState<TeamSelectionRef[]>([]);
  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  const [allowInviteAgents, setAllowInviteAgents] = useState(false);
  const [sending, setSending] = useState(false);
  const [togglingPlan, setTogglingPlan] = useState(false);

  // T3-style persistent pinned composer agent per (accountId, activeRoomId):
  //   undefined -> unset (defaults to first active room agent member)
  //   null      -> explicitly '@mention only' ('none' persisted in localStorage)
  //   ID        -> explicitly pinned agent ID
  const [pinnedChoice, setPinnedChoice] = useState<ID | null | undefined>(undefined);

  useEffect(() => {
    if (!accountId || !activeRoomId) {
      setPinnedChoice(undefined);
      return;
    }
    setPinnedChoice(readPinnedAgentChoice(accountId, activeRoomId));
  }, [accountId, activeRoomId]);

  const memberAgentIds = useMemo(
    () => new Set(members.filter((m) => m.participantKind === 'agent').map((m) => m.participantId)),
    [members],
  );

  const defaultRoomAgent = useMemo(() => {
    for (const member of members) {
      if (member.participantKind !== 'agent') continue;
      const agent = effectiveAgents.find((a) => a.id === member.participantId && a.active);
      if (agent) return agent;
    }
    return null;
  }, [members, effectiveAgents]);

  const pinnedAgent = useMemo(() => {
    if (pinnedChoice === null) return null;
    if (typeof pinnedChoice === 'string') {
      return effectiveAgents.find((a) => a.id === pinnedChoice && a.active) ?? null;
    }
    return defaultRoomAgent;
  }, [pinnedChoice, effectiveAgents, defaultRoomAgent]);

  const pinnedAgentId = pinnedAgent?.id ?? null;
  const pinnedAgentInRoom = Boolean(pinnedAgent && memberAgentIds.has(pinnedAgent.id));

  const handleSelectPinnedAgent = useCallback(
    (agentId: ID | null, resolvedAgent?: AgentConfig) => {
      if (resolvedAgent) {
        setRecentServerAgents((prev) => ({ ...prev, [resolvedAgent.id]: resolvedAgent }));
      }
      setPinnedChoice(agentId);
      if (accountId && activeRoomId) {
        writePinnedAgentChoice(accountId, activeRoomId, agentId);
      }
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    },
    [accountId, activeRoomId],
  );

  const handleAgentUpdated = useCallback((updated: AgentConfig) => {
    setRecentServerAgents((prev) => ({ ...prev, [updated.id]: updated }));
  }, []);

  const handleRoomMembersSynced = useCallback(
    (roomId: ID, nextMembers: RoomMember[], membershipVersion: number) => {
      setSyncedMembers((prev) => {
        if (prev && prev.roomId === roomId && prev.membershipVersion > membershipVersion) {
          return prev;
        }
        return { roomId, membershipVersion, members: nextMembers };
      });
    },
    [],
  );

  // Mention popover state
  const [mentionTrigger, setMentionTrigger] = useState<MentionTrigger | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  // Attach file picker state
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [projectFiles, setProjectFiles] = useState<string[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [fileQuery, setFileQuery] = useState('');

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const hydratedScopeRef = useRef<string>('');
  const draftTimerRef = useRef<number | null>(null);

  // Hydrate composer draft cleanly when switching (accountId, roomId) — prevents cross-account leakage (A14/B12)
  const scopeKey = `${accountId ?? ''}::${activeRoomId ?? ''}`;
  useEffect(() => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }

    if (!accountId || !activeRoomId) {
      hydratedScopeRef.current = scopeKey;
      setText('');
      setSelectedAgentIds([]);
      setSelectedTeams([]);
      setAttachments([]);
      setMentionTrigger(null);
      setFilePickerOpen(false);
      return;
    }

    const matchingDraft =
      draft && draft.accountId === accountId && draft.roomId === activeRoomId ? draft : null;

    if (hydratedScopeRef.current !== scopeKey) {
      hydratedScopeRef.current = scopeKey;
      setText(matchingDraft?.text ?? '');
      setSelectedAgentIds(matchingDraft?.selectedAgentIds ?? []);
      setSelectedTeams(matchingDraft?.selectedTeams ?? []);
      setAttachments(matchingDraft?.attachments ?? []);
      setMentionTrigger(null);
      setFilePickerOpen(false);
      setAllowInviteAgents(false);
    } else if (matchingDraft && !text && selectedAgentIds.length === 0 && selectedTeams.length === 0 && attachments.length === 0) {
      // Late draft arrival for same scope while composer is still untouched
      if (
        matchingDraft.text ||
        matchingDraft.selectedAgentIds.length > 0 ||
        matchingDraft.selectedTeams.length > 0 ||
        matchingDraft.attachments.length > 0
      ) {
        setText(matchingDraft.text);
        setSelectedAgentIds(matchingDraft.selectedAgentIds);
        setSelectedTeams(matchingDraft.selectedTeams);
        setAttachments(matchingDraft.attachments);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, draft]);

  // Notify parent whether composer input is empty (for ProposalCard 600ms keyboard shortcut guard)
  useEffect(() => {
    onInputStateChange?.(text.trim().length === 0);
  }, [text, onInputStateChange]);

  // Auto-resize textarea cleanly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(180, Math.max(40, el.scrollHeight))}px`;
  }, [text]);

  // Debounced auto-save draft scoped to (accountId, roomId)
  const scheduleDraftSave = useCallback(
    (next: {
      text: string;
      selectedAgentIds: ID[];
      selectedTeams: TeamSelectionRef[];
      attachments: MessageAttachment[];
    }) => {
      if (!accountId || !activeRoomId) return;
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
      }
      draftTimerRef.current = window.setTimeout(() => {
        draftTimerRef.current = null;
        void saveDraft({
          accountId,
          roomId: activeRoomId,
          text: next.text,
          selectedAgentIds: next.selectedAgentIds,
          selectedTeams: next.selectedTeams,
          attachments: next.attachments,
        });
      }, 280);
    },
    [accountId, activeRoomId, saveDraft],
  );

  useEffect(() => {
    return () => {
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
      }
    };
  }, []);

  const effectiveExplicitAgentIds = useMemo(() => {
    if (!pinnedAgentId) return selectedAgentIds;
    if (selectedAgentIds.includes(pinnedAgentId)) return selectedAgentIds;
    return [...selectedAgentIds, pinnedAgentId];
  }, [selectedAgentIds, pinnedAgentId]);

  // Compute real live mention admission via shared pure helper
  const admission = useMemo(() => {
    if (!room) {
      return {
        items: [] as MentionAdmissionItem[],
        resolvedAgentIds: [] as ID[],
        errors: [] as string[],
        needsInvitationIds: [] as ID[],
        staleTeams: [],
      };
    }
    return evaluateMentionAdmission({
      roomKind: room.kind,
      archived: room.archived,
      readOnly: !canWrite,
      members,
      agents: effectiveAgents,
      teams: effectiveTeams,
      selectedTeams,
      explicitAgentIds: effectiveExplicitAgentIds,
      text,
      purpose: 'request',
      canInviteAgents: canInvite,
      allowInviteAgents,
    });
  }, [
    room,
    canWrite,
    members,
    effectiveAgents,
    effectiveTeams,
    selectedTeams,
    effectiveExplicitAgentIds,
    text,
    canInvite,
    allowInviteAgents,
  ]);

  const mentionOptions = useMemo(() => {
    if (!mentionTrigger || !room) return [];
    return buildMentionOptions({
      query: mentionTrigger.query,
      roomKind: room.kind,
      teams: effectiveTeams,
      agents: effectiveAgents,
      members,
    });
  }, [mentionTrigger, room, effectiveTeams, effectiveAgents, members]);

  useEffect(() => {
    setMentionIndex((idx) => (mentionOptions.length === 0 ? 0 : Math.min(idx, mentionOptions.length - 1)));
  }, [mentionOptions.length]);

  const handleSelectMention = useCallback(
    (option: MentionOption) => {
      const el = textareaRef.current;
      let nextText = text;
      let nextAgents = selectedAgentIds;
      let nextTeams = selectedTeams;

      if (mentionTrigger) {
        const before = text.slice(0, mentionTrigger.start);
        const after = text.slice(mentionTrigger.end);
        if (option.kind === 'human') {
          nextText = `${before}@${option.handle} ${after.replace(/^\s+/, '')}`;
        } else {
          // Teams and Agents become explicit admission chips cleanly
          nextText = `${before}${after}`.replace(/\s{2,}/g, ' ');
        }
      } else if (option.kind === 'human') {
        nextText = `${text}${text && !text.endsWith(' ') ? ' ' : ''}@${option.handle} `;
      }

      if (option.kind === 'team') {
        if (!nextTeams.some((t) => t.teamId === option.team.id)) {
          nextTeams = [...nextTeams, { teamId: option.team.id, revision: option.team.revision }];
        }
      } else if (option.kind === 'agent') {
        if (!nextAgents.includes(option.agent.id)) {
          nextAgents = [...nextAgents, option.agent.id];
        }
      }

      setText(nextText);
      setSelectedAgentIds(nextAgents);
      setSelectedTeams(nextTeams);
      setMentionTrigger(null);
      setMentionIndex(0);
      scheduleDraftSave({
        text: nextText,
        selectedAgentIds: nextAgents,
        selectedTeams: nextTeams,
        attachments,
      });

      requestAnimationFrame(() => {
        el?.focus();
      });
    },
    [text, selectedAgentIds, selectedTeams, attachments, mentionTrigger, scheduleDraftSave],
  );

  // W19 Stale team actions
  const handleReloadStaleTeams = useCallback(() => {
    const teamRevById = new Map(effectiveTeams.map((t) => [t.id, t.revision]));
    const updated = selectedTeams
      .filter((sel) => teamRevById.has(sel.teamId))
      .map((sel) => ({
        teamId: sel.teamId,
        revision: teamRevById.get(sel.teamId) ?? sel.revision,
      }));
    setSelectedTeams(updated);
    scheduleDraftSave({
      text,
      selectedAgentIds,
      selectedTeams: updated,
      attachments,
    });
  }, [effectiveTeams, selectedTeams, text, selectedAgentIds, attachments, scheduleDraftSave]);

  const handleDismissStaleTeams = useCallback(() => {
    const staleIds = new Set(admission.staleTeams.map((s) => s.teamId));
    const filtered = selectedTeams.filter((sel) => !staleIds.has(sel.teamId));
    setSelectedTeams(filtered);
    scheduleDraftSave({
      text,
      selectedAgentIds,
      selectedTeams: filtered,
      attachments,
    });
  }, [admission.staleTeams, selectedTeams, text, selectedAgentIds, attachments, scheduleDraftSave]);

  const handleRemoveTeam = (teamId: ID) => {
    const next = selectedTeams.filter((t) => t.teamId !== teamId);
    setSelectedTeams(next);
    scheduleDraftSave({ text, selectedAgentIds, selectedTeams: next, attachments });
  };

  const handleRemoveAgent = (agentId: ID) => {
    if (selectedAgentIds.includes(agentId)) {
      const next = selectedAgentIds.filter((id) => id !== agentId);
      setSelectedAgentIds(next);
      scheduleDraftSave({ text, selectedAgentIds: next, selectedTeams, attachments });
      return;
    }
    if (agentId === pinnedAgentId) {
      handleSelectPinnedAgent(null);
    }
  };

  const handleSelectTeamFromPicker = useCallback(
    (team: Team) => {
      const alreadySelected = selectedTeams.some((t) => t.teamId === team.id);
      const nextTeams = alreadySelected
        ? selectedTeams.filter((t) => t.teamId !== team.id)
        : [...selectedTeams, { teamId: team.id, revision: team.revision }];
      setSelectedTeams(nextTeams);
      scheduleDraftSave({
        text,
        selectedAgentIds,
        selectedTeams: nextTeams,
        attachments,
      });
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    },
    [selectedTeams, text, selectedAgentIds, attachments, scheduleDraftSave],
  );

  const handleRemoveAttachment = (attId: ID) => {
    const next = attachments.filter((a) => a.id !== attId);
    setAttachments(next);
    scheduleDraftSave({ text, selectedAgentIds, selectedTeams, attachments: next });
  };

  // Real project file picker for attachments
  const openFilePicker = async () => {
    if (filePickerOpen) {
      setFilePickerOpen(false);
      return;
    }
    if (!checkoutPath) {
      notify('warning', 'No local checkout path is attached to this room.');
      return;
    }
    setFilePickerOpen(true);
    setFileQuery('');
    setFilesLoading(true);
    try {
      const files = await window.crew.listFiles(checkoutPath);
      setProjectFiles(files);
    } catch (err) {
      notify('error', `Could not list files: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setFilesLoading(false);
    }
  };

  const handleAttachFile = async (relPath: string) => {
    if (!checkoutPath) return;
    if (attachments.some((a) => a.relativePath === relPath)) {
      setFilePickerOpen(false);
      return;
    }
    try {
      const read = await window.crew.readFile(checkoutPath, relPath);
      const name = relPath.split('/').pop() || relPath;
      const snippet =
        !read.isBinary && read.content !== undefined
          ? read.content.length > 6000
            ? `${read.content.slice(0, 6000)}\n…[truncated]`
            : read.content
          : undefined;
      const nextAtt: MessageAttachment = {
        id: crypto.randomUUID(),
        name,
        relativePath: relPath,
        mimeType: read.mimeType,
        size: read.size,
        contentSnippet: snippet,
      };
      const next = [...attachments, nextAtt];
      setAttachments(next);
      setFilePickerOpen(false);
      scheduleDraftSave({ text, selectedAgentIds, selectedTeams, attachments: next });
    } catch (err) {
      notify('error', `Could not attach ${relPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const filteredProjectFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    const list = q
      ? projectFiles.filter((p) => p.toLowerCase().includes(q))
      : projectFiles;
    return list.slice(0, 40);
  }, [projectFiles, fileQuery]);

  // Toggle Plan Mode on main session
  const handleTogglePlanMode = async () => {
    if (!room || !room.isMain || room.kind !== 'session' || togglingPlan) return;
    setTogglingPlan(true);
    try {
      await apiFetch(API_ROUTES.roomById(room.id), {
        method: 'PATCH',
        body: JSON.stringify({ planOnly: !room.planOnly }),
      });
      await refreshProjectData();
    } catch (err) {
      notify(
        'error',
        `Failed to update plan mode: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setTogglingPlan(false);
    }
  };

  const hasStaleTeam = admission.staleTeams.length > 0;
  const hasBlockingError = hasStaleTeam || admission.errors.length > 0;
  const canSend =
    Boolean(room) &&
    canWrite &&
    !sending &&
    !hasBlockingError &&
    (text.trim().length > 0 || attachments.length > 0);

  const handleSend = useCallback(async () => {
    if (!canSend || !room || !accountId) return;
    setSending(true);
    const payloadText = text.trim();
    const payloadTeams = [...selectedTeams];
    const includePinnedOnSend = Boolean(
      pinnedAgentId &&
        (pinnedAgentInRoom || (allowInviteAgents && canInvite && room.kind !== 'dm')),
    );
    const payloadAgents =
      includePinnedOnSend && pinnedAgentId
        ? Array.from(new Set([...selectedAgentIds, pinnedAgentId]))
        : [...selectedAgentIds];
    const payloadAttachments = [...attachments];

    try {
      await sendMessage({
        clientMessageId: crypto.randomUUID(),
        text: payloadText,
        purpose: 'request',
        teamSelections: payloadTeams.length > 0 ? payloadTeams : undefined,
        individualAgentIds: payloadAgents.length > 0 ? payloadAgents : undefined,
        attachments: payloadAttachments.length > 0 ? payloadAttachments : undefined,
        allowInviteAgents: allowInviteAgents && canInvite,
      });

      // Keep pinnedAgentId pinned across turns; clear only one-shot draft fields & chips
      setText('');
      setSelectedAgentIds([]);
      setSelectedTeams([]);
      setAttachments([]);
      setMentionTrigger(null);
      setAllowInviteAgents(false);
      onMessageSent?.();

      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      void saveDraft({
        accountId,
        roomId: room.id,
        text: '',
        selectedAgentIds: [],
        selectedTeams: [],
        attachments: [],
      });
    } finally {
      setSending(false);
    }
  }, [
    canSend,
    room,
    accountId,
    text,
    selectedTeams,
    selectedAgentIds,
    pinnedAgentId,
    pinnedAgentInRoom,
    attachments,
    allowInviteAgents,
    canInvite,
    sendMessage,
    onMessageSent,
    saveDraft,
  ]);

  const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    const caret = e.target.selectionStart ?? val.length;
    setText(val);
    const trigger = detectMentionTrigger(val, caret);
    setMentionTrigger(trigger);
    if (trigger) setMentionIndex(0);
    scheduleDraftSave({ text: val, selectedAgentIds, selectedTeams, attachments });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Handle MentionMenu navigation first
    if (mentionTrigger && mentionOptions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % mentionOptions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + mentionOptions.length) % mentionOptions.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const opt = mentionOptions[mentionIndex];
        if (opt) handleSelectMention(opt);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionTrigger(null);
        return;
      }
    } else if (mentionTrigger && e.key === 'Escape') {
      e.preventDefault();
      setMentionTrigger(null);
      return;
    }

    // Send shortcuts obeying prefs.sendOnEnter
    const mod = e.metaKey || e.ctrlKey;
    if (prefs.sendOnEnter) {
      if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleSend();
      }
    } else if (e.key === 'Enter' && mod) {
      e.preventDefault();
      void handleSend();
    }
  };

  // Admission chips to display (explicit selections + inline @mentions resolved)
  const explicitTeamIds = useMemo(() => new Set(selectedTeams.map((t) => t.teamId)), [selectedTeams]);
  const explicitAgentSet = useMemo(() => new Set(selectedAgentIds), [selectedAgentIds]);

  const displayChips = useMemo(() => {
    return admission.items.filter((item) => {
      if (
        item.kind === 'agent' &&
        pinnedAgentId &&
        item.id === pinnedAgentId &&
        !explicitAgentSet.has(item.id) &&
        item.status === 'will_receive'
      ) {
        // Already shown cleanly in the T3-style composer agent pill;
        // still render if there is an admission warning/error or explicit chip.
        return false;
      }
      return (
        item.kind === 'team' ||
        item.kind === 'agent' ||
        (item.kind === 'human' && item.status !== 'unavailable')
      );
    });
  }, [admission.items, pinnedAgentId, explicitAgentSet]);

  if (!room) {
    return <div />;
  }

  return (
    <div
      style={{
        position: 'relative',
        width: '100%',
        maxWidth: 780,
        minWidth: 0,
        margin: '0 auto',
        padding: '0 16px 14px',
        flexShrink: 0,
      }}
    >
      {/* W19 Stale team mismatch banner */}
      {hasStaleTeam && (
        <div
          role="alert"
          className="banner banner-amber"
          style={{
            marginBottom: 8,
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
            <AlertTriangle size={15} style={{ color: 'var(--amber)', flexShrink: 0 }} />
            <div style={{ fontSize: 12 }}>
              <strong>Team roster changed since selection.</strong>{' '}
              {admission.staleTeams
                .map((s) => {
                  const t = effectiveTeams.find((tm) => tm.id === s.teamId);
                  return `${t?.name ?? s.teamId} (r${s.expectedRevision} → r${s.currentRevision})`;
                })
                .join(', ')}
              . Review before sending.
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="btn btn-primary btn-xs"
              onClick={handleReloadStaleTeams}
            >
              <RefreshCw size={11} />
              Reload current roster
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={handleDismissStaleTeams}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Non-stale admission errors (e.g., >32 agents or empty team) */}
      {!hasStaleTeam && admission.errors.length > 0 && (
        <div role="alert" className="banner banner-crimson" style={{ marginBottom: 8 }}>
          <AlertTriangle size={14} style={{ color: 'var(--crimson)', flexShrink: 0, marginTop: 1 }} />
          <div style={{ fontSize: 12 }}>{admission.errors[0]}</div>
        </div>
      )}

      {/* Main floating composer deck */}
      <div
        data-crew-composer-deck="true"
        style={{
          position: 'relative',
          background: 'var(--bg-elevated)',
          border: `1px solid ${hasBlockingError ? 'var(--amber-border)' : 'var(--border)'}`,
          borderRadius: 16,
          boxShadow: 'var(--shadow-sm)',
          padding: '10px 12px 8px',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          minWidth: 0,
          maxWidth: '100%',
        }}
      >
        {/* Mention popover */}
        {mentionTrigger && (
          <MentionMenu
            query={mentionTrigger.query}
            roomKind={room.kind}
            teams={effectiveTeams}
            agents={effectiveAgents}
            members={members}
            activeIndex={mentionIndex}
            onActiveIndexChange={setMentionIndex}
            onSelect={handleSelectMention}
            onClose={() => setMentionTrigger(null)}
          />
        )}

        {/* File attachment picker popover */}
        {filePickerOpen && (
          <div
            style={{
              position: 'absolute',
              left: 0,
              bottom: 'calc(100% + 8px)',
              width: 'min(420px, 100%)',
              maxHeight: 280,
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius-md)',
              boxShadow: 'var(--shadow-md)',
              zIndex: 45,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '7px 10px',
                borderBottom: '1px solid var(--border-subtle)',
              }}
            >
              <Search size={13} style={{ color: 'var(--ink-faint)' }} />
              <input
                type="text"
                value={fileQuery}
                onChange={(e) => setFileQuery(e.target.value)}
                placeholder="Attach project file snippet…"
                autoFocus
                style={{
                  flex: 1,
                  background: 'transparent',
                  border: 'none',
                  outline: 'none',
                  fontSize: 12.5,
                  color: 'var(--ink)',
                }}
              />
              <button
                type="button"
                className="btn btn-ghost btn-icon btn-xs"
                onClick={() => setFilePickerOpen(false)}
                aria-label="Close file picker"
              >
                <X size={12} />
              </button>
            </div>
            <div style={{ overflowY: 'auto', padding: 4 }}>
              {filesLoading ? (
                <div style={{ padding: 12, fontSize: 12, color: 'var(--ink-muted)' }}>
                  Scanning project files…
                </div>
              ) : filteredProjectFiles.length === 0 ? (
                <div style={{ padding: 12, fontSize: 12, color: 'var(--ink-muted)' }}>
                  No matching files found.
                </div>
              ) : (
                filteredProjectFiles.map((filePath) => (
                  <button
                    key={filePath}
                    type="button"
                    className="dropdown-item"
                    onClick={() => void handleAttachFile(filePath)}
                  >
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 7,
                        minWidth: 0,
                        flex: 1,
                      }}
                    >
                      <FileCode2 size={13} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
                      <span className="mono truncate" style={{ fontSize: 12 }}>
                        {filePath}
                      </span>
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {/* Selected Recipients & Admission Chips */}
        {displayChips.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            {displayChips.map((item) => {
              const badge = admissionBadgeMeta(item.status);
              const removableTeam = item.kind === 'team' && explicitTeamIds.has(item.id);
              const removableAgent =
                item.kind === 'agent' && (explicitAgentSet.has(item.id) || item.id === pinnedAgentId);
              return (
                <span
                  key={`${item.kind}:${item.id}`}
                  title={item.reason || `${item.displayName} (${badge.label})`}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '2px 7px',
                    borderRadius: 'var(--radius-full)',
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    fontSize: 11.5,
                    color: 'var(--ink)',
                    maxWidth: '100%',
                    minWidth: 0,
                  }}
                >
                  {item.kind === 'team' ? (
                    <Users size={11} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                  ) : item.kind === 'agent' ? (
                    <Bot size={11} style={{ color: 'var(--ink-secondary)', flexShrink: 0 }} />
                  ) : (
                    <AtSign size={11} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
                  )}
                  <span className="truncate" style={{ fontWeight: 500, maxWidth: 160 }}>
                    {item.kind === 'team' ? `Team: ${item.displayName}` : `@${item.handle}`}
                  </span>
                  <span className={badge.className} style={{ height: 17, fontSize: 10 }}>
                    {badge.label}
                  </span>
                  {(removableTeam || removableAgent) && (
                    <button
                      type="button"
                      aria-label={`Remove ${item.displayName}`}
                      onClick={() =>
                        removableTeam ? handleRemoveTeam(item.id) : handleRemoveAgent(item.id)
                      }
                      style={{
                        display: 'inline-flex',
                        color: 'var(--ink-muted)',
                        padding: 1,
                      }}
                    >
                      <X size={11} />
                    </button>
                  )}
                </span>
              );
            })}

            {admission.needsInvitationIds.length > 0 && canInvite && (
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 11.5,
                  color: 'var(--amber)',
                  cursor: 'pointer',
                  marginLeft: 4,
                }}
              >
                <input
                  type="checkbox"
                  checked={allowInviteAgents}
                  onChange={(e) => setAllowInviteAgents(e.target.checked)}
                />
                Invite {admission.needsInvitationIds.length} outside{' '}
                {admission.needsInvitationIds.length === 1 ? 'agent' : 'agents'} on send
              </label>
            )}
          </div>
        )}

        {/* Attached real file chips */}
        {attachments.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {attachments.map((att) => (
              <span
                key={att.id}
                title={att.relativePath || att.name}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  padding: '3px 8px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border-subtle)',
                  fontSize: 11.5,
                  color: 'var(--ink-secondary)',
                  maxWidth: '100%',
                  minWidth: 0,
                }}
              >
                <FileCode2 size={12} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                <span className="mono truncate" style={{ maxWidth: 220 }}>
                  {att.relativePath || att.name}
                </span>
                <button
                  type="button"
                  aria-label={`Remove attachment ${att.name}`}
                  onClick={() => handleRemoveAttachment(att.id)}
                  style={{ display: 'inline-flex', color: 'var(--ink-muted)' }}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Textarea */}
        <textarea
          ref={textareaRef}
          data-crew-composer="true"
          rows={1}
          value={text}
          disabled={!canWrite || sending}
          onChange={handleTextChange}
          onKeyDown={handleKeyDown}
          onClick={(e) => {
            const caret = e.currentTarget.selectionStart ?? text.length;
            setMentionTrigger(detectMentionTrigger(text, caret));
          }}
          placeholder={
            !canWrite
              ? room.archived
                ? 'This room is archived (read-only).'
                : 'You have read-only access in this room.'
              : room.planOnly
                ? pinnedAgent
                  ? `Ask ${pinnedAgent.name} to draft a numbered plan…`
                  : 'Ask an @agent to draft a numbered implementation plan…'
                : pinnedAgent
                  ? `Ask ${pinnedAgent.name}… (switch agent below or @mention others)`
                  : 'Message teammates or @mention an agent or team…'
          }
          aria-label="Room message composer"
          style={{
            width: '100%',
            resize: 'none',
            border: 'none',
            outline: 'none',
            background: 'transparent',
            color: 'var(--ink)',
            fontSize: 13.5,
            lineHeight: 1.5,
            minHeight: 40,
            maxHeight: 180,
            padding: '2px 2px',
          }}
        />

        {/* Bottom action toolbar */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '6px 8px',
            paddingTop: 6,
            borderTop: '1px solid var(--border-subtle)',
            minWidth: 0,
            maxWidth: '100%',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              flexWrap: 'wrap',
              minWidth: 0,
              maxWidth: '100%',
              flex: '1 1 auto',
            }}
          >
            <ComposerAgentPicker
              room={room}
              members={members}
              agents={effectiveAgents}
              teams={effectiveTeams}
              pinnedAgentId={pinnedAgentId}
              selectedTeams={selectedTeams}
              canWrite={canWrite}
              canInvite={canInvite}
              onSelectPinnedAgent={handleSelectPinnedAgent}
              onAgentUpdated={handleAgentUpdated}
              onRoomMembersSynced={handleRoomMembersSynced}
              onSelectTeam={handleSelectTeamFromPicker}
            />

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={!canWrite}
              onClick={() => {
                const el = textareaRef.current;
                if (!el) return;
                const pos = el.selectionStart ?? text.length;
                const prefix = pos > 0 && !/\s/.test(text[pos - 1]) ? ' @' : '@';
                const nextText = `${text.slice(0, pos)}${prefix}${text.slice(pos)}`;
                const nextCaret = pos + prefix.length;
                setText(nextText);
                setMentionTrigger({ start: nextCaret - 1, end: nextCaret, query: '' });
                setMentionIndex(0);
                requestAnimationFrame(() => {
                  el.focus();
                  el.selectionStart = el.selectionEnd = nextCaret;
                });
              }}
              title="Mention a team, agent, or teammate"
            >
              <AtSign size={13} />
              Mention
            </button>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={!canWrite || !checkoutPath}
              onClick={() => void openFilePicker()}
              title="Attach a real project file snippet as context"
            >
              <Paperclip size={13} />
              Attach file
            </button>

            {room.isMain && room.kind === 'session' && (
              <button
                type="button"
                className={`btn btn-sm ${room.planOnly ? 'btn-ghost is-active' : 'btn-ghost'}`}
                disabled={!canWrite || togglingPlan}
                onClick={() => void handleTogglePlanMode()}
                title="Plan Mode: agents propose numbered plans ready for branch handoff"
              >
                <ListChecks size={13} />
                Plan mode {room.planOnly ? 'on' : 'off'}
              </button>
            )}
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexShrink: 0,
              marginLeft: 'auto',
              maxWidth: '100%',
            }}
          >
            <span style={{ fontSize: 11, color: 'var(--ink-faint)', whiteSpace: 'nowrap' }}>
              {prefs.sendOnEnter ? 'Enter to send' : '⌘Enter to send'}
            </span>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!canSend}
              onClick={() => void handleSend()}
              aria-label="Send message"
            >
              <Send size={13} />
              {sending ? 'Sending…' : 'Send'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
