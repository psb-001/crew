import React, { useEffect, useMemo, useRef } from 'react';
import type { JSX } from 'react';
import { Bot, User, Users } from 'lucide-react';
import type { AgentConfig, RoomKind, RoomMember, Team } from '../../../shared/contracts';

export type MentionOption =
  | {
      kind: 'team';
      id: string;
      label: string;
      handle: string;
      subtitle: string;
      badge?: string;
      team: Team;
    }
  | {
      kind: 'agent';
      id: string;
      label: string;
      handle: string;
      subtitle: string;
      badge?: string;
      badgeTone?: 'emerald' | 'amber' | 'crimson' | 'muted';
      agent: AgentConfig;
    }
  | {
      kind: 'human';
      id: string;
      label: string;
      handle: string;
      subtitle: string;
      badge?: string;
      member: RoomMember;
    };

export interface MentionMenuProps {
  query: string;
  roomKind: RoomKind;
  teams: readonly Team[];
  agents: readonly AgentConfig[];
  members: readonly RoomMember[];
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelect: (option: MentionOption) => void;
  onClose: () => void;
}

export function buildMentionOptions({
  query,
  roomKind,
  teams,
  agents,
  members,
}: {
  query: string;
  roomKind: RoomKind;
  teams: readonly Team[];
  agents: readonly AgentConfig[];
  members: readonly RoomMember[];
}): MentionOption[] {
  const q = query.trim().toLowerCase();
  const memberAgentIds = new Set(
    members.filter((m) => m.participantKind === 'agent').map((m) => m.participantId),
  );
  const agentsById = new Map(agents.map((a) => [a.id, a]));

  const matches = (fields: Array<string | undefined>): boolean => {
    if (!q) return true;
    return fields.some((f) => f && f.toLowerCase().includes(q));
  };

  const options: MentionOption[] = [];

  // 1. Saved Teams
  for (const team of teams) {
    if (team.archivedAt) continue;
    const slug = team.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
    if (!matches([team.name, slug, team.instructions])) continue;
    const memberNames = team.memberAgentIds
      .map((id) => agentsById.get(id)?.name)
      .filter(Boolean)
      .join(', ');
    options.push({
      kind: 'team',
      id: `team:${team.id}`,
      label: team.name,
      handle: slug,
      subtitle: memberNames || `${team.memberAgentIds.length} agents`,
      badge: `Team · r${team.revision}`,
      team,
    });
  }

  // 2. Active Agents
  for (const agent of agents) {
    if (!agent.active) continue;
    if (!matches([agent.name, agent.handle, agent.description, agent.model])) continue;
    const inRoom = memberAgentIds.has(agent.id);
    let badge = 'In room';
    let badgeTone: 'emerald' | 'amber' | 'crimson' | 'muted' = 'emerald';
    if (!inRoom) {
      if (roomKind === 'dm') {
        badge = 'DM excluded';
        badgeTone = 'crimson';
      } else {
        badge = 'Outside room';
        badgeTone = 'amber';
      }
    }
    options.push({
      kind: 'agent',
      id: `agent:${agent.id}`,
      label: agent.name,
      handle: agent.handle,
      subtitle: agent.description || `${agent.provider} · ${agent.model}`,
      badge,
      badgeTone,
      agent,
    });
  }

  // 3. Human Room Members
  for (const member of members) {
    if (member.participantKind !== 'human') continue;
    if (!matches([member.displayName, member.handle, member.role])) continue;
    options.push({
      kind: 'human',
      id: `human:${member.participantId}`,
      label: member.displayName,
      handle: member.handle,
      subtitle: `@${member.handle}`,
      badge: member.role,
      member,
    });
  }

  return options;
}

export function MentionMenu({
  query,
  roomKind,
  teams,
  agents,
  members,
  activeIndex,
  onActiveIndexChange,
  onSelect,
  onClose,
}: MentionMenuProps): JSX.Element {
  const listRef = useRef<HTMLDivElement | null>(null);

  const options = useMemo(
    () => buildMentionOptions({ query, roomKind, teams, agents, members }),
    [query, roomKind, teams, agents, members],
  );

  // Scroll highlighted option into view
  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const el = container.querySelector<HTMLElement>(`[data-mention-idx="${activeIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  // Group indices cleanly while keeping flat keyboard index
  const grouped = useMemo(() => {
    const groups: Array<{ title: string; items: Array<{ option: MentionOption; flatIndex: number }> }> = [];
    const teamItems: Array<{ option: MentionOption; flatIndex: number }> = [];
    const agentItems: Array<{ option: MentionOption; flatIndex: number }> = [];
    const humanItems: Array<{ option: MentionOption; flatIndex: number }> = [];

    options.forEach((option, flatIndex) => {
      if (option.kind === 'team') teamItems.push({ option, flatIndex });
      else if (option.kind === 'agent') agentItems.push({ option, flatIndex });
      else humanItems.push({ option, flatIndex });
    });

    if (teamItems.length > 0) groups.push({ title: 'Saved Teams', items: teamItems });
    if (agentItems.length > 0) groups.push({ title: 'Agents', items: agentItems });
    if (humanItems.length > 0) groups.push({ title: 'Room Members', items: humanItems });
    return groups;
  }, [options]);

  const badgeClassFor = (option: MentionOption): string => {
    if (option.kind === 'team') return 'badge badge-accent';
    if (option.kind === 'agent') {
      if (option.badgeTone === 'emerald') return 'badge badge-emerald';
      if (option.badgeTone === 'amber') return 'badge badge-amber';
      if (option.badgeTone === 'crimson') return 'badge badge-crimson';
    }
    return 'badge badge-muted';
  };

  return (
    <div
      role="listbox"
      aria-label="Mention teams, agents, or room members"
      onMouseDown={(e) => {
        // Keep composer textarea focused while clicking items
        e.preventDefault();
      }}
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 'calc(100% + 8px)',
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
          justifyContent: 'space-between',
          padding: '6px 10px',
          borderBottom: '1px solid var(--border-subtle)',
          fontSize: 11,
          color: 'var(--ink-muted)',
        }}
      >
        <span>
          Mention{query ? ` matching “${query}”` : ' a team, agent, or teammate'}
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span>↑↓ navigate · ↵ select · Esc close</span>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={onClose}
            aria-label="Close mention menu"
          >
            Esc
          </button>
        </span>
      </div>

      <div
        ref={listRef}
        style={{
          overflowY: 'auto',
          padding: 5,
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
        }}
      >
        {grouped.length === 0 ? (
          <div style={{ padding: '14px 10px', textAlign: 'center', fontSize: 12, color: 'var(--ink-muted)' }}>
            No teams, agents, or members match “{query}”.
          </div>
        ) : (
          grouped.map((group) => (
            <div key={group.title} style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
              <div
                style={{
                  padding: '5px 8px 3px',
                  fontSize: 10.5,
                  fontWeight: 600,
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                  color: 'var(--ink-faint)',
                }}
              >
                {group.title}
              </div>

              {group.items.map(({ option, flatIndex }) => {
                const isSelected = flatIndex === activeIndex;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-mention-idx={flatIndex}
                    onMouseEnter={() => onActiveIndexChange(flatIndex)}
                    onClick={() => onSelect(option)}
                    style={{
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      padding: '7px 9px',
                      borderRadius: 'var(--radius-sm)',
                      background: isSelected ? 'var(--accent-soft)' : 'transparent',
                      color: 'var(--ink)',
                      textAlign: 'left',
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: 24,
                          height: 24,
                          borderRadius: 'var(--radius-sm)',
                          background: 'var(--bg-surface)',
                          border: '1px solid var(--border-subtle)',
                          color: option.kind === 'team' ? 'var(--accent)' : 'var(--ink-secondary)',
                          flexShrink: 0,
                        }}
                      >
                        {option.kind === 'team' ? (
                          <Users size={13} />
                        ) : option.kind === 'agent' ? (
                          <Bot size={13} />
                        ) : (
                          <User size={13} />
                        )}
                      </span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                            fontSize: 12.5,
                            fontWeight: 500,
                          }}
                        >
                          <span className="truncate">{option.label}</span>
                          <span
                            className="mono"
                            style={{ fontSize: 11, color: 'var(--ink-faint)', flexShrink: 0 }}
                          >
                            @{option.handle}
                          </span>
                        </div>
                        <div
                          className="truncate"
                          style={{ fontSize: 11, color: 'var(--ink-muted)' }}
                        >
                          {option.subtitle}
                        </div>
                      </div>
                    </div>

                    {option.badge && (
                      <span className={badgeClassFor(option)} style={{ flexShrink: 0 }}>
                        {option.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
