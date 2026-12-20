import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  ChevronDown,
  ChevronUp,
  Eraser,
  FolderOpen,
  Maximize2,
  Minimize2,
  Plus,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from 'lucide-react';
import { useCrewStore } from '../../lib/store';
import type { TerminalSessionInfo } from '../../../shared/ipc';

interface TerminalInstanceRecord {
  term: Terminal;
  fit: FitAddon;
  container: HTMLDivElement | null;
  opened: boolean;
  onDataDisposable?: { dispose(): void };
}

const DARK_XTERM_THEME: ITheme = {
  background: '#161619',
  foreground: '#e8e7ec',
  cursor: '#e88da8',
  cursorAccent: '#161619',
  selectionBackground: 'rgba(232, 141, 168, 0.28)',
  selectionForeground: '#ffffff',
  black: '#1f1f24',
  red: '#e56b73',
  green: '#68c98f',
  yellow: '#e3b568',
  blue: '#79a8f2',
  magenta: '#d28ae6',
  cyan: '#68c4cf',
  white: '#d4d3dc',
  brightBlack: '#666573',
  brightRed: '#f28c92',
  brightGreen: '#86dba7',
  brightYellow: '#f0ca86',
  brightBlue: '#9bc0f7',
  brightMagenta: '#e2a8f0',
  brightCyan: '#88d7e0',
  brightWhite: '#f5f4f8',
};

const LIGHT_XTERM_THEME: ITheme = {
  background: '#f3efe6',
  foreground: '#26231e',
  cursor: '#b93860',
  cursorAccent: '#f3efe6',
  selectionBackground: 'rgba(185, 56, 96, 0.18)',
  selectionForeground: '#1a1814',
  black: '#26231e',
  red: '#b93848',
  green: '#247a4d',
  yellow: '#9c6712',
  blue: '#2a5da8',
  magenta: '#873a99',
  cyan: '#1b727d',
  white: '#dad3c6',
  brightBlack: '#767066',
  brightRed: '#d14c5c',
  brightGreen: '#2f9660',
  brightYellow: '#b87c1a',
  brightBlue: '#3b73c4',
  brightMagenta: '#a24bb5',
  brightCyan: '#238a96',
  brightWhite: '#fcfaf5',
};

function shortPath(fullPath: string): string {
  const normalized = fullPath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 2) return fullPath;
  return `…/${parts.slice(-2).join('/')}`;
}

export function TerminalDrawer({ onClose }: { onClose: () => void }): JSX.Element {
  const {
    activeCheckoutPath,
    activeProject,
    terminals,
    activeTerminalId,
    setActiveTerminalId,
    refreshTerminals,
    prefs,
    updatePrefs,
    notify,
  } = useCrewStore();

  const isDark = prefs.theme !== 'light';
  const effectiveCwd = activeCheckoutPath || activeProject?.rootPath || null;

  const [expanded, setExpanded] = useState(false);
  const [creating, setCreating] = useState(false);
  const [confirmKillId, setConfirmKillId] = useState<string | null>(null);
  const [exitCodes, setExitCodes] = useState<Record<string, number | null>>({});

  const instancesRef = useRef<Map<string, TerminalInstanceRecord>>(new Map());
  const pendingOutputRef = useRef<Map<string, string[]>>(new Map());
  const hostRef = useRef<HTMLDivElement | null>(null);
  const autoCreatedRef = useRef(false);
  const savedHeightRef = useRef<number>(prefs.terminalHeight || 230);

  const xtermTheme = useMemo(
    () => (isDark ? DARK_XTERM_THEME : LIGHT_XTERM_THEME),
    [isDark],
  );

  const activeSession: TerminalSessionInfo | null = useMemo(() => {
    if (!terminals.length) return null;
    return terminals.find((t) => t.terminalId === activeTerminalId) ?? terminals[0] ?? null;
  }, [terminals, activeTerminalId]);

  const activeId = activeSession?.terminalId ?? null;

  // Ensure activeTerminalId points to a real session when sessions change
  useEffect(() => {
    if (terminals.length > 0 && (!activeTerminalId || !terminals.some((t) => t.terminalId === activeTerminalId))) {
      setActiveTerminalId(terminals[0].terminalId);
    }
  }, [terminals, activeTerminalId, setActiveTerminalId]);

  const fitAndResize = useCallback((terminalId: string) => {
    const rec = instancesRef.current.get(terminalId);
    if (!rec || !rec.opened || !rec.container) return;
    if (rec.container.offsetWidth < 20 || rec.container.offsetHeight < 20) return;
    try {
      rec.fit.fit();
      const cols = Math.max(20, rec.term.cols);
      const rows = Math.max(4, rec.term.rows);
      void window.crew.terminalResize(terminalId, cols, rows);
    } catch {
      // Ignore fit transient errors during layout collapse
    }
  }, []);

  const ensureTerminalInstance = useCallback(
    (terminalId: string): TerminalInstanceRecord => {
      const existing = instancesRef.current.get(terminalId);
      if (existing) return existing;

      const term = new Terminal({
        cursorBlink: true,
        cursorStyle: 'bar',
        fontFamily:
          'ui-monospace, "SF Mono", Menlo, Monaco, "Cascadia Code", Consolas, monospace',
        fontSize: prefs.terminalFontSize || 12,
        lineHeight: 1.32,
        scrollback: 5000,
        theme: xtermTheme,
        allowProposedApi: false,
      });

      const fit = new FitAddon();
      term.loadAddon(fit);

      const onDataDisposable = term.onData((data) => {
        void window.crew.terminalWrite(terminalId, data);
      });

      // Handle Cmd+K (Mac) / Ctrl+Shift+K clear inside xterm
      term.attachCustomKeyEventHandler((ev) => {
        const isMacClear = ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.key.toLowerCase() === 'k';
        const isOtherClear = ev.ctrlKey && ev.shiftKey && !ev.metaKey && ev.key.toLowerCase() === 'k';
        if (ev.type === 'keydown' && (isMacClear || isOtherClear)) {
          term.clear();
          return false;
        }
        return true;
      });

      const rec: TerminalInstanceRecord = {
        term,
        fit,
        container: null,
        opened: false,
        onDataDisposable,
      };
      instancesRef.current.set(terminalId, rec);
      return rec;
    },
    [prefs.terminalFontSize, xtermTheme],
  );

  // Sync xterm theme & fontSize dynamically across all open instances
  useEffect(() => {
    for (const [id, rec] of instancesRef.current.entries()) {
      rec.term.options.theme = xtermTheme;
      rec.term.options.fontSize = prefs.terminalFontSize || 12;
      if (id === activeId) {
        fitAndResize(id);
      }
    }
  }, [xtermTheme, prefs.terminalFontSize, activeId, fitAndResize]);

  // Subscribe to real PTY output and exit events
  useEffect(() => {
    const unsubData = window.crew.onTerminalData(({ terminalId, data }) => {
      const rec = instancesRef.current.get(terminalId);
      if (rec && rec.opened) {
        rec.term.write(data);
      } else {
        const queue = pendingOutputRef.current.get(terminalId) ?? [];
        queue.push(data);
        pendingOutputRef.current.set(terminalId, queue);
      }
    });

    const unsubExit = window.crew.onTerminalExit(({ terminalId, exitCode }) => {
      setExitCodes((prev) => ({ ...prev, [terminalId]: exitCode }));
      const rec = instancesRef.current.get(terminalId);
      const notice = `\r\n\x1b[2m[shell exited with code ${exitCode ?? 'unknown'}]\x1b[0m\r\n`;
      if (rec && rec.opened) {
        rec.term.write(notice);
      } else {
        const queue = pendingOutputRef.current.get(terminalId) ?? [];
        queue.push(notice);
        pendingOutputRef.current.set(terminalId, queue);
      }
      void refreshTerminals();
    });

    return () => {
      unsubData();
      unsubExit();
    };
  }, [refreshTerminals]);

  // Dispose xterm instances for sessions that no longer exist
  useEffect(() => {
    const liveIds = new Set(terminals.map((t) => t.terminalId));
    for (const [id, rec] of instancesRef.current.entries()) {
      if (!liveIds.has(id)) {
        rec.onDataDisposable?.dispose();
        rec.term.dispose();
        instancesRef.current.delete(id);
        pendingOutputRef.current.delete(id);
      }
    }
  }, [terminals]);

  // Dispose all on unmount
  useEffect(() => {
    return () => {
      for (const rec of instancesRef.current.values()) {
        rec.onDataDisposable?.dispose();
        rec.term.dispose();
      }
      instancesRef.current.clear();
    };
  }, []);

  const handleCreateShell = useCallback(async () => {
    if (!effectiveCwd || creating) return;
    setCreating(true);
    try {
      const nextNum = terminals.length + 1;
      const created = await window.crew.terminalCreate(effectiveCwd, {
        title: `shell ${nextNum}`,
        cols: 100,
        rows: 24,
      });
      await refreshTerminals();
      setActiveTerminalId(created.terminalId);
    } catch (err) {
      notify(
        'error',
        `Failed to start shell: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setCreating(false);
    }
  }, [effectiveCwd, creating, terminals.length, refreshTerminals, setActiveTerminalId, notify]);

  // Refresh existing terminals on open, and spawn an initial shell if none exist yet
  useEffect(() => {
    let canceled = false;
    void (async () => {
      await refreshTerminals();
      if (canceled) return;
      const list = await window.crew.terminalList().catch(() => []);
      if (canceled) return;
      if (list.length === 0 && effectiveCwd && !autoCreatedRef.current) {
        autoCreatedRef.current = true;
        try {
          const created = await window.crew.terminalCreate(effectiveCwd, {
            title: 'shell 1',
            cols: 100,
            rows: 24,
          });
          if (!canceled) {
            await refreshTerminals();
            setActiveTerminalId(created.terminalId);
          }
        } catch (err) {
          if (!canceled) {
            notify(
              'error',
              `Could not launch PTY shell: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    })();
    return () => {
      canceled = true;
    };
  }, [effectiveCwd, refreshTerminals, setActiveTerminalId, notify]);

  // Mount container callback per session so switching tabs keeps scrollback intact
  const mountPaneRef = useCallback(
    (terminalId: string) => (el: HTMLDivElement | null) => {
      if (!el) return;
      const rec = ensureTerminalInstance(terminalId);
      if (rec.container !== el) {
        rec.container = el;
        if (!rec.opened) {
          rec.term.open(el);
          rec.opened = true;
          const queued = pendingOutputRef.current.get(terminalId);
          if (queued && queued.length > 0) {
            for (const chunk of queued) {
              rec.term.write(chunk);
            }
            pendingOutputRef.current.delete(terminalId);
          }
        }
      }
      if (terminalId === activeId) {
        requestAnimationFrame(() => {
          fitAndResize(terminalId);
          rec.term.focus();
        });
      }
    },
    [ensureTerminalInstance, activeId, fitAndResize],
  );

  // ResizeObserver keeps active terminal tightly fitted
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !activeId) return;
    let raf = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => fitAndResize(activeId));
    });
    observer.observe(host);
    const rec = instancesRef.current.get(activeId);
    if (rec?.opened) {
      raf = requestAnimationFrame(() => {
        fitAndResize(activeId);
        rec.term.focus();
      });
    }
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [activeId, expanded, prefs.terminalHeight, fitAndResize]);

  const handleKillShell = useCallback(
    async (session: TerminalSessionInfo, force = false) => {
      if (!force && prefs.confirmTerminalClose && session.alive && session.busy) {
        setConfirmKillId(session.terminalId);
        return;
      }
      setConfirmKillId(null);
      try {
        await window.crew.terminalKill(session.terminalId);
        const rec = instancesRef.current.get(session.terminalId);
        if (rec) {
          rec.onDataDisposable?.dispose();
          rec.term.dispose();
          instancesRef.current.delete(session.terminalId);
        }
        await refreshTerminals();
      } catch (err) {
        notify(
          'error',
          `Failed to stop shell: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    [prefs.confirmTerminalClose, refreshTerminals, notify],
  );

  const handleClearActive = useCallback(() => {
    if (!activeId) return;
    const rec = instancesRef.current.get(activeId);
    rec?.term.clear();
    rec?.term.focus();
  }, [activeId]);

  const handleToggleExpand = useCallback(() => {
    if (!expanded) {
      savedHeightRef.current = prefs.terminalHeight || 230;
      const target = Math.max(360, Math.min(560, Math.round(window.innerHeight * 0.56)));
      setExpanded(true);
      void updatePrefs({ terminalHeight: target });
    } else {
      const restore = Math.max(140, Math.min(420, savedHeightRef.current || 230));
      setExpanded(false);
      void updatePrefs({ terminalHeight: restore });
    }
  }, [expanded, prefs.terminalHeight, updatePrefs]);

  const palette = isDark
    ? {
        bg: 'var(--bg-canvas, #161619)',
        headerBg: 'var(--bg-surface, #1c1c20)',
        border: 'var(--border-subtle, rgba(255,255,255,0.09))',
        text: 'var(--ink, #ecebf0)',
        muted: 'var(--ink-muted, #92909c)',
        accent: 'var(--accent, oklch(0.74 0.14 354))',
        tabActiveBg: 'var(--bg-elevated, rgba(255,255,255,0.08))',
        hoverBg: 'var(--bg-hover, rgba(255,255,255,0.06))',
        green: 'var(--emerald, #68c98f)',
        amber: 'var(--amber, #e3b568)',
        red: 'var(--crimson, #e56b73)',
      }
    : {
        bg: 'var(--bg-canvas, #f3efe6)',
        headerBg: 'var(--bg-surface, #ebe5d8)',
        border: 'var(--border-subtle, rgba(38,35,30,0.12))',
        text: 'var(--ink, #26231e)',
        muted: 'var(--ink-muted, #6f685c)',
        accent: 'var(--accent, oklch(0.51 0.17 358))',
        tabActiveBg: 'var(--bg-elevated, rgba(38,35,30,0.08))',
        hoverBg: 'var(--bg-hover, rgba(38,35,30,0.05))',
        green: 'var(--emerald, #247a4d)',
        amber: 'var(--amber, #9c6712)',
        red: 'var(--crimson, #b93848)',
      };

  const activeExitCode = activeId ? exitCodes[activeId] : undefined;

  return (
    <section
      aria-label="Interactive Terminal Drawer"
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        height: '100%',
        minHeight: 0,
        background: palette.bg,
        color: palette.text,
        position: 'relative',
        userSelect: 'none',
      }}
    >

      {/* Header bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          height: 36,
          padding: '0 10px',
          background: palette.headerBg,
          borderBottom: `1px solid ${palette.border}`,
          flexShrink: 0,
        }}
      >
        {/* Left: Shell Tabs */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            minWidth: 0,
            overflowX: 'auto',
            flex: 1,
          }}
        >
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              fontSize: 11,
              fontWeight: 600,
              letterSpacing: '0.04em',
              textTransform: 'uppercase',
              color: palette.muted,
              marginRight: 6,
              flexShrink: 0,
            }}
          >
            <TerminalIcon size={13} />
            Terminal
          </span>

          {terminals.map((session) => {
            const isActive = session.terminalId === activeId;
            const isConfirming = confirmKillId === session.terminalId;
            const dotColor = !session.alive
              ? palette.red
              : session.busy
                ? palette.amber
                : palette.green;
            return (
              <div
                key={session.terminalId}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  height: 26,
                  padding: '0 8px',
                  borderRadius: 6,
                  background: isActive ? palette.tabActiveBg : 'transparent',
                  border: `1px solid ${isActive ? palette.border : 'transparent'}`,
                  fontSize: 12,
                  color: isActive ? palette.text : palette.muted,
                  flexShrink: 0,
                }}
              >
                <button
                  type="button"
                  onClick={() => setActiveTerminalId(session.terminalId)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    color: 'inherit',
                    cursor: 'pointer',
                    fontSize: 12,
                    fontWeight: isActive ? 600 : 400,
                  }}
                >
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: dotColor,
                      flexShrink: 0,
                    }}
                    title={session.alive ? (session.busy ? 'Running command' : 'Idle') : 'Exited'}
                  />
                  <span>{session.title || `PID ${session.pid}`}</span>
                </button>

                {isConfirming ? (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <button
                      type="button"
                      onClick={() => void handleKillShell(session, true)}
                      style={{
                        background: palette.red,
                        color: '#fff',
                        border: 'none',
                        borderRadius: 4,
                        padding: '1px 5px',
                        fontSize: 10,
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      Kill
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmKillId(null)}
                      style={{
                        background: 'none',
                        color: palette.muted,
                        border: 'none',
                        padding: '1px 3px',
                        fontSize: 10,
                        cursor: 'pointer',
                      }}
                    >
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    aria-label={`Kill ${session.title}`}
                    title="Kill shell"
                    onClick={() => void handleKillShell(session)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      background: 'none',
                      border: 'none',
                      padding: 2,
                      borderRadius: 4,
                      color: palette.muted,
                      cursor: 'pointer',
                    }}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            );
          })}

          <button
            type="button"
            disabled={!effectiveCwd || creating}
            onClick={() => void handleCreateShell()}
            title={effectiveCwd ? `New shell in ${effectiveCwd}` : 'Open a project first'}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              height: 24,
              padding: '0 8px',
              borderRadius: 6,
              border: `1px solid ${palette.border}`,
              background: 'transparent',
              color: effectiveCwd ? palette.text : palette.muted,
              fontSize: 11,
              fontWeight: 500,
              cursor: effectiveCwd && !creating ? 'pointer' : 'not-allowed',
              opacity: effectiveCwd && !creating ? 1 : 0.5,
              flexShrink: 0,
            }}
          >
            <Plus size={12} />
            New shell
          </button>
        </div>

        {/* Right: Metadata + Controls */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {activeSession && (
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 11,
                fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
                color: palette.muted,
              }}
            >
              <span title={activeSession.cwd} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <FolderOpen size={11} />
                {shortPath(activeSession.cwd)}
              </span>
              <span>pid {activeSession.pid}</span>
              <span
                style={{
                  padding: '1px 6px',
                  borderRadius: 999,
                  fontSize: 10,
                  fontWeight: 600,
                  background: activeSession.alive
                    ? 'rgba(104, 201, 143, 0.14)'
                    : 'rgba(229, 107, 115, 0.16)',
                  color: activeSession.alive ? palette.green : palette.red,
                }}
              >
                {activeSession.alive
                  ? activeSession.busy
                    ? 'busy'
                    : 'live'
                  : `exited${activeExitCode !== undefined && activeExitCode !== null ? ` (${activeExitCode})` : ''}`}
              </span>
            </div>
          )}

          <button
            type="button"
            onClick={handleClearActive}
            disabled={!activeSession}
            title="Clear terminal output (⌘K)"
            aria-label="Clear terminal output"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 24,
              height: 24,
              borderRadius: 5,
              border: 'none',
              background: 'transparent',
              color: palette.muted,
              cursor: activeSession ? 'pointer' : 'not-allowed',
            }}
          >
            <Eraser size={13} />
          </button>

          {activeSession && (
            <button
              type="button"
              onClick={() => void handleKillShell(activeSession)}
              title="Terminate active shell"
              aria-label="Terminate active shell"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 24,
                height: 24,
                borderRadius: 5,
                border: 'none',
                background: 'transparent',
                color: palette.muted,
                cursor: 'pointer',
              }}
            >
              <Trash2 size={13} />
            </button>
          )}

          <button
            type="button"
            onClick={handleToggleExpand}
            title={expanded ? 'Restore terminal height' : 'Expand terminal'}
            aria-label={expanded ? 'Restore terminal height' : 'Expand terminal'}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 24,
              height: 24,
              borderRadius: 5,
              border: 'none',
              background: 'transparent',
              color: palette.muted,
              cursor: 'pointer',
            }}
          >
            {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>

          <button
            type="button"
            onClick={onClose}
            title="Hide terminal drawer"
            aria-label="Hide terminal drawer"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 24,
              height: 24,
              borderRadius: 5,
              border: 'none',
              background: 'transparent',
              color: palette.muted,
              cursor: 'pointer',
            }}
          >
            {expanded ? <ChevronDown size={14} /> : <ChevronUp size={14} style={{ transform: 'rotate(180deg)' }} />}
          </button>
        </div>
      </div>

      {/* Terminal viewport */}
      <div
        ref={hostRef}
        style={{
          flex: 1,
          minHeight: 0,
          position: 'relative',
          padding: '6px 8px 4px',
          overflow: 'hidden',
          userSelect: 'text',
        }}
      >
        {terminals.length === 0 ? (
          <div
            style={{
              height: '100%',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              color: palette.muted,
              fontSize: 13,
            }}
          >
            <span>
              {effectiveCwd
                ? 'No active shells running.'
                : 'Open a local project checkout to start an interactive shell.'}
            </span>
            {effectiveCwd && (
              <button
                type="button"
                disabled={creating}
                onClick={() => void handleCreateShell()}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '6px 12px',
                  borderRadius: 7,
                  border: `1px solid ${palette.border}`,
                  background: palette.tabActiveBg,
                  color: palette.text,
                  fontSize: 12,
                  fontWeight: 500,
                  cursor: creating ? 'wait' : 'pointer',
                }}
              >
                <Plus size={13} />
                {creating ? 'Starting shell…' : `Start shell in ${shortPath(effectiveCwd)}`}
              </button>
            )}
          </div>
        ) : (
          terminals.map((session) => {
            const isVisible = session.terminalId === activeId;
            return (
              <div
                key={session.terminalId}
                ref={mountPaneRef(session.terminalId)}
                style={{
                  display: isVisible ? 'block' : 'none',
                  width: '100%',
                  height: '100%',
                }}
              />
            );
          })
        )}
      </div>
    </section>
  );
}
