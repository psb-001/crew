import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  CheckSquare,
  Command,
  Cpu,
  FileCode2,
  FolderPlus,
  FolderTree,
  GitBranch,
  GitPullRequest,
  Hash,
  Home,
  MessageCircle,
  Moon,
  PanelLeft,
  PanelRight,
  RefreshCw,
  ScrollText,
  Search,
  Settings,
  Sun,
  Terminal as TerminalIcon,
  Users,
} from 'lucide-react';
import { useCrewStore } from '../lib/store';

interface FuzzyMatch {
  score: number;
  indices: number[];
}

function fuzzyScore(text: string, query: string): FuzzyMatch | null {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, indices: [] };

  const lower = text.toLowerCase();
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  const indices: number[] = [];

  for (let i = 0; i < lower.length && qi < q.length; i++) {
    if (lower[i] === q[qi]) {
      indices.push(i);
      consecutive += 1;
      score += 10 + consecutive * 4;

      // Bonus for start, path boundary, or camelCase boundary
      if (i === 0) score += 16;
      else {
        const prev = text[i - 1];
        if (prev === '/' || prev === '-' || prev === '_' || prev === '.' || prev === ' ') {
          score += 14;
        } else if (prev >= 'a' && prev <= 'z' && text[i] >= 'A' && text[i] <= 'Z') {
          score += 10;
        }
      }
      qi += 1;
    } else {
      consecutive = 0;
    }
  }

  if (qi < q.length) return null;
  // Slightly prefer shorter paths
  score -= Math.min(text.length, 100) * 0.1;
  return { score, indices };
}

function HighlightText({ text, indices }: { text: string; indices: number[] }) {
  if (indices.length === 0) return <>{text}</>;
  const set = new Set(indices);
  return (
    <>
      {Array.from(text).map((ch, idx) =>
        set.has(idx) ? (
          <span key={idx} className="palette-match">
            {ch}
          </span>
        ) : (
          <React.Fragment key={idx}>{ch}</React.Fragment>
        ),
      )}
    </>
  );
}

interface PaletteEntry {
  id: string;
  group: 'Rooms' | 'Files' | 'Commands';
  title: string;
  subtitle?: string;
  shortcut?: string;
  icon: React.ReactNode;
  matchIndices: number[];
  score: number;
  action: () => void;
}

export const CommandPalette: React.FC = () => {
  const {
    commandPaletteMode,
    setCommandPaletteMode,
    activeCheckoutPath,
    rooms,
    sidebarOpen,
    dockOpen,
    terminalOpen,
    prefs,
    setSidebarOpen,
    setDockOpen,
    setTerminalOpen,
    setRailSection,
    setPeopleDrawerOpen,
    setNewProjectOpen,
    setView,
    selectRoom,
    openFileTab,
    startHostForActiveRoom,
    refreshFilesAndGit,
    updatePrefs,
  } = useCrewStore();

  const [query, setQuery] = useState('');
  const [files, setFiles] = useState<string[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!commandPaletteMode) {
      setQuery('');
      setSelectedIndex(0);
      return;
    }
    setQuery('');
    setSelectedIndex(0);
    window.setTimeout(() => inputRef.current?.focus(), 0);

    if (activeCheckoutPath && window.crew?.listFiles) {
      setLoadingFiles(true);
      void window.crew
        .listFiles(activeCheckoutPath)
        .then((list) => setFiles(list))
        .catch(() => setFiles([]))
        .finally(() => setLoadingFiles(false));
    } else {
      setFiles([]);
    }
  }, [commandPaletteMode, activeCheckoutPath]);

  const items = useMemo<PaletteEntry[]>(() => {
    if (!commandPaletteMode) return [];
    const results: PaletteEntry[] = [];

    if (commandPaletteMode === 'files') {
      for (const relPath of files) {
        const match = fuzzyScore(relPath, query);
        if (!match) continue;
        results.push({
          id: `file:${relPath}`,
          group: 'Files',
          title: relPath.split('/').pop() || relPath,
          subtitle: relPath,
          icon: <FileCode2 size={14} style={{ color: 'var(--ink-muted)' }} />,
          matchIndices: match.indices,
          score: match.score,
          action: () => openFileTab(relPath, activeCheckoutPath ?? undefined),
        });
      }
      return results.sort((a, b) => b.score - a.score).slice(0, 60);
    }

    // Commands mode: Rooms + Workbench Commands + Matching Files
    for (const room of rooms.filter((r) => !r.archived)) {
      const searchStr = `${room.name} ${room.branch ?? ''} ${room.kind}`;
      const match = fuzzyScore(searchStr, query);
      if (!match) continue;
      const titleMatch = fuzzyScore(room.name, query);
      results.push({
        id: `room:${room.id}`,
        group: 'Rooms',
        title: room.kind === 'channel' ? `# ${room.name}` : room.name,
        subtitle: room.branch ? `${room.kind} · ${room.branch}` : room.kind,
        icon:
          room.kind === 'channel' ? (
            <Hash size={14} style={{ color: 'var(--ink-muted)' }} />
          ) : room.kind === 'dm' ? (
            <MessageCircle size={14} style={{ color: 'var(--ink-muted)' }} />
          ) : (
            <GitBranch size={14} style={{ color: 'var(--accent)' }} />
          ),
        matchIndices: titleMatch?.indices ?? [],
        score: match.score + 20,
        action: () => void selectRoom(room.id),
      });
    }

    const commands: Array<{
      id: string;
      title: string;
      subtitle: string;
      shortcut?: string;
      icon: React.ReactNode;
      action: () => void;
    }> = [
      {
        id: 'cmd:explorer',
        title: 'Show Explorer',
        subtitle: 'Sessions, channels, and files',
        shortcut: '⌘⇧E',
        icon: <FolderTree size={14} />,
        action: () => setRailSection('explorer'),
      },
      {
        id: 'cmd:git',
        title: 'Show Source Control (Git)',
        subtitle: 'Changes, staging, commits, and diffs',
        shortcut: '⌘⇧G',
        icon: <GitBranch size={14} />,
        action: () => setRailSection('git'),
      },
      {
        id: 'cmd:github',
        title: 'Open GitHub',
        subtitle: 'Pull requests and issues',
        shortcut: '⌘⇧H',
        icon: <GitPullRequest size={14} />,
        action: () => setRailSection('github'),
      },
      {
        id: 'cmd:tasks',
        title: 'Open Tasks',
        subtitle: 'Project tasks and board',
        shortcut: '⌘⇧T',
        icon: <CheckSquare size={14} />,
        action: () => setRailSection('tasks'),
      },
      {
        id: 'cmd:decisions',
        title: 'Open Decisions',
        subtitle: 'Shared architectural memory',
        icon: <BookOpen size={14} />,
        action: () => setRailSection('decisions'),
      },
      {
        id: 'cmd:teams',
        title: 'Open Teams & Agents',
        subtitle: 'Configure agent teams and models',
        icon: <Users size={14} />,
        action: () => setRailSection('teams'),
      },
      {
        id: 'cmd:rules',
        title: 'Open Rules & Connectors',
        subtitle: 'Project rules, MCP servers, and skills',
        icon: <ScrollText size={14} />,
        action: () => setRailSection('rules'),
      },
      {
        id: 'cmd:sidebar',
        title: sidebarOpen ? 'Hide Sidebar' : 'Show Sidebar',
        subtitle: 'Toggle left workspace sidebar',
        shortcut: '⌘B',
        icon: <PanelLeft size={14} />,
        action: () => setSidebarOpen(!sidebarOpen),
      },
      {
        id: 'cmd:dock',
        title: dockOpen ? 'Hide Right Dock' : 'Show Right Dock',
        subtitle: 'Context, agent runs, and quick files',
        icon: <PanelRight size={14} />,
        action: () => setDockOpen(!dockOpen),
      },
      {
        id: 'cmd:terminal',
        title: terminalOpen ? 'Hide Terminal' : 'Show Terminal',
        subtitle: 'Interactive PTY terminal drawer',
        shortcut: '⌘J',
        icon: <TerminalIcon size={14} />,
        action: () => setTerminalOpen(!terminalOpen),
      },
      {
        id: 'cmd:people',
        title: 'Manage People & Invites',
        subtitle: 'Room members and project invitations',
        icon: <Users size={14} />,
        action: () => setPeopleDrawerOpen(true),
      },
      {
        id: 'cmd:host',
        title: 'Start / Reconnect Room Host',
        subtitle: 'Acquire host lease for active room checkout',
        icon: <Cpu size={14} />,
        action: () => void startHostForActiveRoom(),
      },
      {
        id: 'cmd:refresh',
        title: 'Refresh Files & Git Status',
        subtitle: 'Rescan local checkout',
        icon: <RefreshCw size={14} />,
        action: () => void refreshFilesAndGit(),
      },
      {
        id: 'cmd:theme',
        title: `Switch to ${prefs.theme === 'dark' ? 'Light' : 'Dark'} Theme`,
        subtitle: 'Toggle workspace color palette',
        icon: prefs.theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />,
        action: () => void updatePrefs({ theme: prefs.theme === 'dark' ? 'light' : 'dark' }),
      },
      {
        id: 'cmd:new-project',
        title: 'New Project…',
        subtitle: 'Connect another local folder or repository',
        icon: <FolderPlus size={14} />,
        action: () => setNewProjectOpen(true),
      },
      {
        id: 'cmd:settings',
        title: 'Open Settings',
        subtitle: 'Account, providers, appearance, and shortcuts',
        shortcut: '⌘,',
        icon: <Settings size={14} />,
        action: () => setView('settings'),
      },
      {
        id: 'cmd:home',
        title: 'Back to Projects Home',
        subtitle: 'Switch projects or view invitations',
        icon: <Home size={14} />,
        action: () => setView('home'),
      },
    ];

    for (const cmd of commands) {
      const match = fuzzyScore(`${cmd.title} ${cmd.subtitle}`, query);
      if (!match) continue;
      const titleMatch = fuzzyScore(cmd.title, query);
      results.push({
        id: cmd.id,
        group: 'Commands',
        title: cmd.title,
        subtitle: cmd.subtitle,
        shortcut: cmd.shortcut,
        icon: cmd.icon,
        matchIndices: titleMatch?.indices ?? [],
        score: match.score + 10,
        action: cmd.action,
      });
    }

    // Include matching project files in general command palette when user types (or top 10)
    const fileLimit = query.trim() ? 25 : 8;
    const matchedFiles: PaletteEntry[] = [];
    for (const relPath of files) {
      const match = fuzzyScore(relPath, query);
      if (!match) continue;
      matchedFiles.push({
        id: `file:${relPath}`,
        group: 'Files',
        title: relPath.split('/').pop() || relPath,
        subtitle: relPath,
        icon: <FileCode2 size={14} style={{ color: 'var(--ink-muted)' }} />,
        matchIndices: match.indices,
        score: match.score,
        action: () => openFileTab(relPath, activeCheckoutPath ?? undefined),
      });
    }
    matchedFiles.sort((a, b) => b.score - a.score);
    results.push(...matchedFiles.slice(0, fileLimit));

    return results.sort((a, b) => b.score - a.score);
  }, [
    commandPaletteMode,
    files,
    query,
    rooms,
    sidebarOpen,
    dockOpen,
    terminalOpen,
    prefs.theme,
    activeCheckoutPath,
    openFileTab,
    selectRoom,
    setRailSection,
    setSidebarOpen,
    setDockOpen,
    setTerminalOpen,
    setPeopleDrawerOpen,
    startHostForActiveRoom,
    refreshFilesAndGit,
    updatePrefs,
    setNewProjectOpen,
    setView,
  ]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, commandPaletteMode]);

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>('[data-selected="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  if (!commandPaletteMode) return null;

  const executeItem = (entry: PaletteEntry) => {
    setCommandPaletteMode(null);
    entry.action();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((prev) => (items.length === 0 ? 0 : (prev + 1) % items.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((prev) =>
        items.length === 0 ? 0 : (prev - 1 + items.length) % items.length,
      );
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = items[selectedIndex];
      if (target) executeItem(target);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setCommandPaletteMode(null);
    }
  };

  let lastGroup: string | null = null;

  return (
    <div
      className="palette-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      onClick={(e) => {
        if (e.target === e.currentTarget) setCommandPaletteMode(null);
      }}
    >
      <div className="palette" onKeyDown={handleKeyDown}>
        <div className="palette-top">
          {commandPaletteMode === 'files' ? (
            <FileCode2 size={16} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          ) : (
            <Search size={16} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          )}
          <input
            ref={inputRef}
            type="text"
            className="palette-input"
            placeholder={
              commandPaletteMode === 'files'
                ? 'Type a file path to open…'
                : 'Jump to session, file, or run a command…'
            }
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search commands and files"
          />
          <div className="segmented" style={{ flexShrink: 0 }}>
            <button
              type="button"
              className={`segmented-btn ${commandPaletteMode === 'commands' ? 'is-active' : ''}`}
              style={{ height: 22, padding: '0 8px', fontSize: 11 }}
              onClick={() => setCommandPaletteMode('commands')}
            >
              <Command size={11} />
              All
            </button>
            <button
              type="button"
              className={`segmented-btn ${commandPaletteMode === 'files' ? 'is-active' : ''}`}
              style={{ height: 22, padding: '0 8px', fontSize: 11 }}
              onClick={() => setCommandPaletteMode('files')}
            >
              Files
            </button>
          </div>
        </div>

        <div className="palette-list" ref={listRef} role="listbox">
          {items.length === 0 ? (
            <div style={{ padding: '24px 12px', textAlign: 'center', color: 'var(--ink-muted)', fontSize: 13 }}>
              {loadingFiles
                ? 'Indexing workspace files…'
                : query
                  ? `No results for "${query}".`
                  : 'No items available.'}
            </div>
          ) : (
            items.map((item, idx) => {
              const showGroupHeader = item.group !== lastGroup;
              lastGroup = item.group;
              const isSelected = idx === selectedIndex;

              return (
                <React.Fragment key={item.id}>
                  {showGroupHeader && <div className="palette-group">{item.group}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-selected={isSelected}
                    className={`palette-item ${isSelected ? 'is-selected' : ''}`}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => executeItem(item)}
                  >
                    <div className="palette-item-left">
                      <span style={{ display: 'inline-flex', color: 'var(--ink-muted)', flexShrink: 0 }}>
                        {item.icon}
                      </span>
                      <div className="palette-item-text">
                        <span className="palette-item-title truncate">
                          {item.group === 'Files' ? (
                            item.title
                          ) : (
                            <HighlightText text={item.title} indices={item.matchIndices} />
                          )}
                        </span>
                        {item.subtitle && (
                          <span className="palette-item-sub truncate">
                            {item.group === 'Files' ? (
                              <HighlightText text={item.subtitle} indices={item.matchIndices} />
                            ) : (
                              item.subtitle
                            )}
                          </span>
                        )}
                      </div>
                    </div>
                    {item.shortcut && <kbd className="kbd">{item.shortcut}</kbd>}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="palette-footer">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span>
              <kbd className="kbd">↑↓</kbd> navigate
            </span>
            <span>
              <kbd className="kbd">↵</kbd> select
            </span>
            <span>
              <kbd className="kbd">esc</kbd> close
            </span>
          </div>
          <span>
            {files.length} indexed {files.length === 1 ? 'file' : 'files'}
          </span>
        </div>
      </div>
    </div>
  );
};
