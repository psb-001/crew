import type {
  AgentConfig,
  ID,
  MentionAdmissionItem,
  MentionAdmissionStatus,
  MessagePurpose,
  RoomKind,
  RoomMember,
  Team,
  TeamSelectionRef,
} from './contracts';

export const MAX_RESOLVED_MENTION_AGENTS = 32;

export interface StaleTeamMismatch {
  teamId: ID;
  expectedRevision: number;
  currentRevision: number;
}

export interface EvaluateMentionAdmissionInput {
  roomKind: RoomKind;
  archived: boolean;
  readOnly?: boolean;
  members: readonly RoomMember[];
  agents: readonly AgentConfig[];
  teams: readonly Team[];
  selectedTeams?: readonly TeamSelectionRef[];
  explicitAgentIds?: readonly ID[];
  text?: string;
  purpose?: MessagePurpose;
  canInviteAgents?: boolean;
  allowInviteAgents?: boolean;
}

export interface MentionAdmissionResult {
  items: MentionAdmissionItem[];
  resolvedAgentIds: ID[];
  errors: string[];
  needsInvitationIds: ID[];
  staleTeams: StaleTeamMismatch[];
}

function slugifyHandle(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Strips Markdown fenced code blocks (```...``` and ~~~...~~~) and inline code spans
 * (`...`, ``...``, etc.) so pasted code containing `@Reviewer` never triggers an agent.
 */
export function stripCodeSpans(text: string): string {
  if (!text) return '';

  // Pass 1: Remove fenced code blocks line-by-line (CommonMark-compatible).
  const lines = text.split('\n');
  const outsideFenceLines: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    if (!inFence) {
      const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const marker = openMatch[1];
        const rest = openMatch[2];
        // Backtick fence info strings cannot contain backticks (CommonMark §4.5).
        if (marker[0] === '~' || !rest.includes('`')) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
          outsideFenceLines.push('');
          continue;
        }
      }
      outsideFenceLines.push(rawLine);
    } else {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      outsideFenceLines.push('');
    }
  }

  const withoutFences = outsideFenceLines.join('\n');

  // Pass 2: Remove inline code spans (`...`, ``...``, etc.) while preserving non-code boundaries.
  let result = '';
  let idx = 0;
  const len = withoutFences.length;

  while (idx < len) {
    if (withoutFences[idx] === '`') {
      let tickCount = 0;
      while (idx + tickCount < len && withoutFences[idx + tickCount] === '`') {
        tickCount++;
      }

      // Search for a matching closing run of the exact same number of backticks.
      let search = idx + tickCount;
      let closeStart = -1;

      while (search < len) {
        if (withoutFences[search] === '`') {
          let runLen = 0;
          while (search + runLen < len && withoutFences[search + runLen] === '`') {
            runLen++;
          }
          if (runLen === tickCount) {
            closeStart = search;
            break;
          }
          search += runLen;
        } else {
          search++;
        }
      }

      if (closeStart !== -1) {
        result += ' ';
        idx = closeStart + tickCount;
        continue;
      }

      // Unmatched backtick run: keep verbatim as literal text.
      result += withoutFences.slice(idx, idx + tickCount);
      idx += tickCount;
      continue;
    }

    result += withoutFences[idx];
    idx++;
  }

  return result;
}

const PRECEDING_EMAIL_OR_WORD_CHAR = /[A-Za-z0-9._%+-]/;
const MENTION_HANDLE_RE = /@([A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9_-])?)/g;

/**
 * Extracts unique lowercase `@handle` tokens outside fenced and inline code spans.
 * Ignores email addresses (e.g. `maya@example.com`) and trailing sentence punctuation.
 */
export function extractMentionTokens(text: string): string[] {
  const cleaned = stripCodeSpans(text);
  const seen = new Set<string>();
  const tokens: string[] = [];

  MENTION_HANDLE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_HANDLE_RE.exec(cleaned)) !== null) {
    const atIndex = match.index;
    if (atIndex > 0 && PRECEDING_EMAIL_OR_WORD_CHAR.test(cleaned[atIndex - 1])) {
      continue;
    }
    const token = match[1].toLowerCase();
    if (!seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  }

  return tokens;
}

/**
 * Implements Buzz + First Tree mention and team admission rules for a room:
 * - Archived / read-only rooms admit nobody.
 * - Final / system messages do not trigger agent work assignments (`reference_only`).
 * - Fixed DMs reject non-member agents with `excluded_dm_outsider` and never auto-invite.
 * - Selected teams verify `expectedRevision === currentTeam.revision`; mismatch flags `stale_team`.
 * - Rejects empty teams and selections resolving to >32 distinct agents.
 * - Deduplicates agents selected both directly and through multiple teams.
 */
export function evaluateMentionAdmission(
  input: EvaluateMentionAdmissionInput,
): MentionAdmissionResult {
  const {
    roomKind,
    archived,
    readOnly = false,
    members,
    agents,
    teams,
    selectedTeams = [],
    explicitAgentIds = [],
    text,
    purpose = 'request',
    canInviteAgents = roomKind !== 'dm',
    allowInviteAgents = false,
  } = input;

  const items: MentionAdmissionItem[] = [];
  const errors: string[] = [];
  const staleTeams: StaleTeamMismatch[] = [];
  const needsInvitationSet = new Set<ID>();
  const needsInvitationIds: ID[] = [];

  const agentsById = new Map<ID, AgentConfig>();
  const agentsByHandle = new Map<string, AgentConfig>();
  for (const agent of agents) {
    agentsById.set(agent.id, agent);
    agentsByHandle.set(agent.handle.toLowerCase(), agent);
  }

  const teamsById = new Map<ID, Team>();
  const teamsByToken = new Map<string, Team>();
  for (const team of teams) {
    teamsById.set(team.id, team);
    const nameKey = team.name.trim().toLowerCase();
    if (nameKey && !teamsByToken.has(nameKey)) {
      teamsByToken.set(nameKey, team);
    }
    const slugKey = slugifyHandle(team.name);
    if (slugKey && !teamsByToken.has(slugKey)) {
      teamsByToken.set(slugKey, team);
    }
  }

  const memberAgentIds = new Set<ID>();
  const humanMembersByHandle = new Map<string, RoomMember>();
  for (const member of members) {
    if (member.participantKind === 'agent') {
      memberAgentIds.add(member.participantId);
    } else if (member.participantKind === 'human') {
      humanMembersByHandle.set(member.handle.toLowerCase(), member);
    }
  }

  // Parse @tokens from message text (outside code spans) if text was supplied.
  const textAgentIds: ID[] = [];
  const textTeams: TeamSelectionRef[] = [];
  const textHumanMembers: RoomMember[] = [];
  const explicitTeamIds = new Set(selectedTeams.map((t) => t.teamId));

  if (text && text.length > 0) {
    const tokens = extractMentionTokens(text);
    for (const token of tokens) {
      // Buzz rule: protect matching active team names before individual handles.
      const matchedTeam = teamsByToken.get(token);
      if (matchedTeam && !matchedTeam.archivedAt) {
        if (!explicitTeamIds.has(matchedTeam.id)) {
          explicitTeamIds.add(matchedTeam.id);
          textTeams.push({ teamId: matchedTeam.id, revision: matchedTeam.revision });
        }
        continue;
      }

      const matchedAgent = agentsByHandle.get(token);
      if (matchedAgent) {
        textAgentIds.push(matchedAgent.id);
        continue;
      }

      const matchedHuman = humanMembersByHandle.get(token);
      if (matchedHuman) {
        textHumanMembers.push(matchedHuman);
      }
    }
  }

  const allTeamSelections: TeamSelectionRef[] = [...selectedTeams, ...textTeams];
  const allDirectAgentIds: ID[] = [...explicitAgentIds, ...textAgentIds];

  // Rule 1: Archived or read-only rooms admit nobody.
  if (archived || readOnly) {
    const reason = archived
      ? 'Room is archived and admits no mentions.'
      : 'Room is read-only and admits no mentions.';

    const seenTeamIds = new Set<ID>();
    for (const sel of allTeamSelections) {
      if (seenTeamIds.has(sel.teamId)) continue;
      seenTeamIds.add(sel.teamId);
      const team = teamsById.get(sel.teamId);
      items.push({
        id: sel.teamId,
        kind: 'team',
        displayName: team?.name ?? sel.teamId,
        handle: team ? slugifyHandle(team.name) : sel.teamId,
        status: 'unavailable',
        reason,
        teamRevision: team?.revision ?? sel.revision,
        resolvedAgentIds: [],
      });
    }

    const seenAgentIds = new Set<ID>();
    for (const agentId of allDirectAgentIds) {
      if (seenAgentIds.has(agentId)) continue;
      seenAgentIds.add(agentId);
      const agent = agentsById.get(agentId);
      items.push({
        id: agentId,
        kind: 'agent',
        displayName: agent?.name ?? agentId,
        handle: agent?.handle ?? agentId,
        status: 'unavailable',
        reason,
      });
    }

    for (const human of textHumanMembers) {
      items.push({
        id: human.participantId,
        kind: 'human',
        displayName: human.displayName,
        handle: human.handle,
        status: 'unavailable',
        reason,
      });
    }

    errors.push(reason);
    return {
      items,
      resolvedAgentIds: [],
      errors,
      needsInvitationIds: [],
      staleTeams: [],
    };
  }

  // Rule 2: Final / system messages never trigger follow-on agent assignments (First Tree B11).
  if (purpose === 'final' || purpose === 'system') {
    const refReason = 'Final and system messages are reference-only and do not start agent runs.';
    const seenAgentIds = new Set<ID>();
    const seenTeamIds = new Set<ID>();

    for (const sel of allTeamSelections) {
      if (seenTeamIds.has(sel.teamId)) continue;
      seenTeamIds.add(sel.teamId);
      const team = teamsById.get(sel.teamId);
      items.push({
        id: sel.teamId,
        kind: 'team',
        displayName: team?.name ?? sel.teamId,
        handle: team ? slugifyHandle(team.name) : sel.teamId,
        status: 'reference_only',
        reason: refReason,
        teamRevision: team?.revision ?? sel.revision,
        resolvedAgentIds: [],
      });
    }

    for (const agentId of allDirectAgentIds) {
      if (seenAgentIds.has(agentId)) continue;
      seenAgentIds.add(agentId);
      const agent = agentsById.get(agentId);
      items.push({
        id: agentId,
        kind: 'agent',
        displayName: agent?.name ?? agentId,
        handle: agent?.handle ?? agentId,
        status: 'reference_only',
        reason: refReason,
      });
    }

    for (const human of textHumanMembers) {
      items.push({
        id: human.participantId,
        kind: 'human',
        displayName: human.displayName,
        handle: human.handle,
        status: 'will_receive',
      });
    }

    return {
      items,
      resolvedAgentIds: [],
      errors: [],
      needsInvitationIds: [],
      staleTeams: [],
    };
  }

  // Rule 3: Evaluate selected teams (checking existence, archive state, revision, empty roster).
  const candidateAgentIds: ID[] = [];
  const candidateAgentSet = new Set<ID>();
  const pendingTeamEntries: Array<{ team: Team; uniqueMemberIds: ID[] }> = [];
  const seenTeamSelectionKeys = new Set<string>();
  const seenStaleTeamIds = new Set<ID>();

  const enqueueCandidateAgent = (agentId: ID): void => {
    if (!candidateAgentSet.has(agentId)) {
      candidateAgentSet.add(agentId);
      candidateAgentIds.push(agentId);
    }
  };

  for (const sel of allTeamSelections) {
    const dedupeKey = `${sel.teamId}@${sel.revision}`;
    if (seenTeamSelectionKeys.has(dedupeKey)) continue;
    seenTeamSelectionKeys.add(dedupeKey);

    const team = teamsById.get(sel.teamId);
    if (!team) {
      const msg = `Team "${sel.teamId}" was not found.`;
      errors.push(msg);
      items.push({
        id: sel.teamId,
        kind: 'team',
        displayName: sel.teamId,
        handle: sel.teamId,
        status: 'unavailable',
        reason: msg,
        teamRevision: sel.revision,
        resolvedAgentIds: [],
      });
      continue;
    }

    const handle = slugifyHandle(team.name) || team.id;

    if (team.archivedAt !== undefined && team.archivedAt !== null) {
      const msg = `Team "${team.name}" is archived and cannot be addressed.`;
      errors.push(msg);
      items.push({
        id: team.id,
        kind: 'team',
        displayName: team.name,
        handle,
        status: 'unavailable',
        reason: msg,
        teamRevision: team.revision,
        resolvedAgentIds: [],
      });
      continue;
    }

    if (sel.revision !== team.revision) {
      if (!seenStaleTeamIds.has(team.id)) {
        seenStaleTeamIds.add(team.id);
        staleTeams.push({
          teamId: team.id,
          expectedRevision: sel.revision,
          currentRevision: team.revision,
        });
      }
      const msg = `Team "${team.name}" changed from revision ${sel.revision} to ${team.revision}. Review the updated roster before sending.`;
      errors.push(msg);
      items.push({
        id: team.id,
        kind: 'team',
        displayName: team.name,
        handle,
        status: 'stale_team',
        reason: msg,
        teamRevision: team.revision,
        resolvedAgentIds: [...new Set(team.memberAgentIds)],
      });
      continue;
    }

    const uniqueMemberIds = [...new Set(team.memberAgentIds)];
    if (uniqueMemberIds.length === 0) {
      const msg = `Team "${team.name}" is empty and has no member agents.`;
      errors.push(msg);
      items.push({
        id: team.id,
        kind: 'team',
        displayName: team.name,
        handle,
        status: 'unavailable',
        reason: msg,
        teamRevision: team.revision,
        resolvedAgentIds: [],
      });
      continue;
    }

    pendingTeamEntries.push({ team, uniqueMemberIds });
    for (const memberId of uniqueMemberIds) {
      enqueueCandidateAgent(memberId);
    }
  }

  for (const agentId of allDirectAgentIds) {
    enqueueCandidateAgent(agentId);
  }

  // Rule 4: Evaluate each distinct candidate agent against room membership and DM constraints.
  const agentOutcomeById = new Map<ID, MentionAdmissionItem>();
  const admittedAgentIds: ID[] = [];
  const totalEligibleAgentIds = new Set<ID>();

  for (const agentId of candidateAgentIds) {
    const agent = agentsById.get(agentId);
    if (!agent) {
      const msg = `Agent "${agentId}" was not found.`;
      errors.push(msg);
      agentOutcomeById.set(agentId, {
        id: agentId,
        kind: 'agent',
        displayName: agentId,
        handle: agentId,
        status: 'unavailable',
        reason: msg,
      });
      continue;
    }

    if (!agent.active) {
      agentOutcomeById.set(agentId, {
        id: agent.id,
        kind: 'agent',
        displayName: agent.name,
        handle: agent.handle,
        status: 'unavailable',
        reason: `Agent "${agent.name}" is inactive.`,
      });
      continue;
    }

    const isRoomMember = memberAgentIds.has(agent.id);
    if (isRoomMember) {
      admittedAgentIds.push(agent.id);
      totalEligibleAgentIds.add(agent.id);
      agentOutcomeById.set(agentId, {
        id: agent.id,
        kind: 'agent',
        displayName: agent.name,
        handle: agent.handle,
        status: 'will_receive',
      });
      continue;
    }

    // Non-member agent: fixed DMs reject outsiders with excluded_dm_outsider and never invite.
    if (roomKind === 'dm') {
      agentOutcomeById.set(agentId, {
        id: agent.id,
        kind: 'agent',
        displayName: agent.name,
        handle: agent.handle,
        status: 'excluded_dm_outsider',
        reason: 'Fixed DMs do not allow inviting outside agents. Start a new conversation instead.',
      });
      continue;
    }

    // Channel or Session: check whether sender may invite outside agents.
    if (!canInviteAgents) {
      agentOutcomeById.set(agentId, {
        id: agent.id,
        kind: 'agent',
        displayName: agent.name,
        handle: agent.handle,
        status: 'reference_only',
        reason: 'You do not have permission to invite outside agents to this room.',
      });
      continue;
    }

    if (!needsInvitationSet.has(agent.id)) {
      needsInvitationSet.add(agent.id);
      needsInvitationIds.push(agent.id);
    }
    totalEligibleAgentIds.add(agent.id);

    if (allowInviteAgents) {
      admittedAgentIds.push(agent.id);
      agentOutcomeById.set(agentId, {
        id: agent.id,
        kind: 'agent',
        displayName: agent.name,
        handle: agent.handle,
        status: 'will_receive',
        reason: 'Will be invited to this room on send.',
      });
    } else {
      agentOutcomeById.set(agentId, {
        id: agent.id,
        kind: 'agent',
        displayName: agent.name,
        handle: agent.handle,
        status: 'needs_invitation',
        reason: 'Agent is outside this room and requires an invitation before receiving work.',
      });
    }
  }

  // Emit team summary items now that member statuses are known.
  for (const { team, uniqueMemberIds } of pendingTeamEntries) {
    const handle = slugifyHandle(team.name) || team.id;
    const teamResolvedIds: ID[] = [];
    let inviteCount = 0;
    let dmOutsiderCount = 0;
    let unavailableCount = 0;

    for (const memberId of uniqueMemberIds) {
      const outcome = agentOutcomeById.get(memberId);
      if (!outcome) continue;
      if (outcome.status === 'will_receive') {
        teamResolvedIds.push(memberId);
      } else if (outcome.status === 'needs_invitation') {
        inviteCount++;
      } else if (outcome.status === 'excluded_dm_outsider') {
        dmOutsiderCount++;
      } else {
        unavailableCount++;
      }
    }

    let teamStatus: MentionAdmissionStatus;
    let teamReason: string | undefined;

    if (teamResolvedIds.length > 0) {
      if (inviteCount > 0) {
        teamStatus = 'needs_invitation';
        teamReason = `${inviteCount} agent(s) in "${team.name}" need an invitation to join this room.`;
      } else if (dmOutsiderCount > 0) {
        teamStatus = 'will_receive';
        teamReason = `${dmOutsiderCount} outsider agent(s) excluded from this fixed DM.`;
      } else {
        teamStatus = 'will_receive';
      }
    } else if (inviteCount > 0) {
      teamStatus = 'needs_invitation';
      teamReason = `${inviteCount} agent(s) in "${team.name}" need an invitation to join this room.`;
    } else if (dmOutsiderCount > 0) {
      teamStatus = 'excluded_dm_outsider';
      teamReason = `No members of "${team.name}" belong to this fixed DM.`;
    } else {
      teamStatus = 'unavailable';
      teamReason =
        unavailableCount > 0
          ? `No active agents in "${team.name}" are available to receive work.`
          : `Team "${team.name}" has no eligible recipients.`;
    }

    items.push({
      id: team.id,
      kind: 'team',
      displayName: team.name,
      handle,
      status: teamStatus,
      reason: teamReason,
      teamRevision: team.revision,
      resolvedAgentIds: teamResolvedIds,
    });
  }

  // Emit deduplicated individual agent items in deterministic order.
  for (const agentId of candidateAgentIds) {
    const outcome = agentOutcomeById.get(agentId);
    if (outcome) {
      items.push(outcome);
    }
  }

  // Emit mentioned human room members (humans are never added to resolvedAgentIds).
  for (const human of textHumanMembers) {
    items.push({
      id: human.participantId,
      kind: 'human',
      displayName: human.displayName,
      handle: human.handle,
      status: 'will_receive',
    });
  }

  // Rule 5: Enforce Buzz 32-agent maximum per message.
  if (totalEligibleAgentIds.size > MAX_RESOLVED_MENTION_AGENTS) {
    errors.push(
      `Selection resolves to ${totalEligibleAgentIds.size} agents, exceeding the maximum of ${MAX_RESOLVED_MENTION_AGENTS} agents per message.`,
    );
  }

  // Rule 6: Any blocking error (stale team, empty team, >32 agents, unknown target)
  // prevents silent partial dispatch (SCENARIOS.md B02).
  const resolvedAgentIds = errors.length > 0 || staleTeams.length > 0 ? [] : admittedAgentIds;

  return {
    items,
    resolvedAgentIds,
    errors,
    needsInvitationIds,
    staleTeams,
  };
}
