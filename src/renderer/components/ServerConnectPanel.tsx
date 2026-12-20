import React, { useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Globe,
  Laptop,
  Loader2,
  PlugZap,
  RotateCcw,
  Terminal,
  XCircle,
} from 'lucide-react';

export interface ServerConnectPanelProps {
  currentServiceUrl: string;
  currentWsUrl: string;
  isRemote: boolean;
  onTestServer: (url: string) => Promise<{ ok: boolean; latencyMs: number; message: string }>;
  onSaveServerConfig: (input: {
    mode: 'embedded' | 'remote';
    remoteUrl?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onRequestRestart: () => Promise<void>;
  compact?: boolean;
}

const STANDALONE_SERVER_COMMAND =
  'node dist/service/standalone.mjs --host 0.0.0.0 --port 4789';

const UNSAFE_URL_CHAR_RE = /[\u0000-\u001F\u007F\s]/;

function validateRemoteUrlInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'Enter a remote Crew server URL (e.g. https://crew.yourteam.com or http://192.168.1.50:4789).';
  }
  if (UNSAFE_URL_CHAR_RE.test(trimmed)) {
    return 'Server URL must not contain spaces or control characters.';
  }
  if (trimmed.includes('\\')) {
    return 'Server URL must use forward slashes (/).';
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return 'Server URL must start with http:// or https://.';
  }
  const afterScheme = trimmed.slice(trimmed.indexOf('://') + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  const authority = pathStart === -1 ? afterScheme : afterScheme.slice(0, pathStart);
  if (!authority) {
    return 'Server URL must include a valid host.';
  }
  if (authority.includes('@')) {
    return 'Server URL must not include embedded credentials (username or password).';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'Server URL must use http:// or https://.';
    }
    if (parsed.username || parsed.password) {
      return 'Server URL must not include embedded credentials (username or password).';
    }
    if (!parsed.hostname || parsed.origin === 'null') {
      return 'Server URL must include a valid host.';
    }
    if (parsed.hostname === '0.0.0.0' || parsed.hostname === '[::]') {
      return 'Use a reachable hostname, LAN IP, or 127.0.0.1 instead of 0.0.0.0.';
    }
    if (parsed.port === '0') {
      return 'Server URL port must be between 1 and 65535.';
    }
  } catch {
    return 'Enter a valid http:// or https:// server URL.';
  }
  return null;
}

function formatProbeSummary(res: { ok: boolean; latencyMs: number; message: string }): string {
  const msg = res.message.trim();
  if (!res.ok) {
    if (res.latencyMs > 0 && msg && !msg.includes(`${res.latencyMs}ms`)) {
      return `${msg} (${res.latencyMs}ms)`;
    }
    return msg || 'Unable to reach Crew server.';
  }
  if (msg && /\b\d+\s*ms\b/i.test(msg)) {
    return msg;
  }
  if (msg) {
    return `Connected · ${res.latencyMs}ms · ${msg}`;
  }
  return `Connected · ${res.latencyMs}ms · Crew server`;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  if (typeof document !== 'undefined') {
    try {
      const el = document.createElement('textarea');
      el.value = text;
      el.setAttribute('readonly', 'true');
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(el);
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}

export const ServerConnectPanel: React.FC<ServerConnectPanelProps> = ({
  currentServiceUrl,
  currentWsUrl,
  isRemote,
  onTestServer,
  onSaveServerConfig,
  onRequestRestart,
  compact = false,
}) => {
  const urlInputId = useId();
  const hostGuideId = useId();

  const [mode, setMode] = useState<'embedded' | 'remote'>(isRemote ? 'remote' : 'embedded');
  const [remoteUrl, setRemoteUrl] = useState<string>(isRemote ? currentServiceUrl : '');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    latencyMs: number;
    message: string;
  } | null>(null);
  const [savingAction, setSavingAction] = useState<'remote' | 'embedded' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [hostGuideOpen, setHostGuideOpen] = useState(!compact);
  const [copiedCommand, setCopiedCommand] = useState(false);

  const mountedRef = useRef(true);
  const testSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setMode(isRemote ? 'remote' : 'embedded');
    if (isRemote && currentServiceUrl) {
      setRemoteUrl(currentServiceUrl);
    }
  }, [isRemote, currentServiceUrl]);

  const busy = savingAction !== null;
  const trimmedUrl = remoteUrl.trim();
  const activeUrlDisplay = currentServiceUrl || (isRemote ? 'Not configured' : 'http://127.0.0.1');

  const handleModeChange = (nextMode: 'embedded' | 'remote') => {
    if (busy) return;
    setMode(nextMode);
    setError(null);
    setNotice(null);
  };

  const handleUrlChange = (value: string) => {
    setRemoteUrl(value);
    setError(null);
    setNotice(null);
    if (testResult) {
      testSeqRef.current += 1;
      setTestResult(null);
    }
  };

  const handleTestConnection = async () => {
    setError(null);
    setNotice(null);

    const validationError = validateRemoteUrlInput(trimmedUrl);
    if (validationError) {
      setTestResult({ ok: false, latencyMs: 0, message: validationError });
      return;
    }

    const seq = ++testSeqRef.current;
    setTesting(true);
    setTestResult(null);

    try {
      const result = await onTestServer(trimmedUrl);
      if (!mountedRef.current || seq !== testSeqRef.current) return;
      setTestResult({
        ok: Boolean(result.ok),
        latencyMs: Number.isFinite(result.latencyMs) ? Math.max(0, Math.round(result.latencyMs)) : 0,
        message: typeof result.message === 'string' ? result.message : '',
      });
    } catch (err) {
      if (!mountedRef.current || seq !== testSeqRef.current) return;
      setTestResult({
        ok: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : 'Failed to test remote server connection.',
      });
    } finally {
      if (mountedRef.current && seq === testSeqRef.current) {
        setTesting(false);
      }
    }
  };

  const handleSaveRemoteAndRestart = async () => {
    setError(null);
    setNotice(null);

    const validationError = validateRemoteUrlInput(trimmedUrl);
    if (validationError) {
      setError(validationError);
      return;
    }

    setSavingAction('remote');
    try {
      const saved = await onSaveServerConfig({
        mode: 'remote',
        remoteUrl: trimmedUrl,
      });
      if (!mountedRef.current) return;
      if (!saved.ok) {
        setError(saved.error || 'Could not save remote server configuration.');
        return;
      }
      setNotice('Remote server saved. Restarting Crew to connect…');
      await onRequestRestart();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to save server configuration.');
    } finally {
      if (mountedRef.current) {
        setSavingAction(null);
      }
    }
  };

  const handleSwitchToEmbedded = async () => {
    setError(null);
    setNotice(null);
    setSavingAction('embedded');

    try {
      const saved = await onSaveServerConfig({ mode: 'embedded' });
      if (!mountedRef.current) return;
      if (!saved.ok) {
        setError(saved.error || 'Could not switch back to the local embedded server.');
        return;
      }
      setNotice('Switched to Local Embedded Server. Restarting Crew…');
      await onRequestRestart();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to switch back to local embedded server.');
    } finally {
      if (mountedRef.current) {
        setSavingAction(null);
      }
    }
  };

  const handleCopyCommand = async () => {
    const copied = await copyTextToClipboard(STANDALONE_SERVER_COMMAND);
    if (!mountedRef.current) return;
    if (copied) {
      setCopiedCommand(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) {
          setCopiedCommand(false);
        }
      }, 2000);
    }
  };

  const handleUrlKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !testing && !busy && trimmedUrl) {
      e.preventDefault();
      void handleTestConnection();
    }
  };

  const cardPadding = compact ? '10px 12px' : '14px 16px';
  const stackGap = compact ? 10 : 14;

  return (
    <section
      aria-label="Server connection settings"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: stackGap,
        width: '100%',
        minWidth: 0,
      }}
    >
      {/* Live Status Banner */}
      <div
        role="status"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: compact ? 6 : 8,
          padding: cardPadding,
          borderRadius: 'var(--radius-md)',
          border: `1px solid ${isRemote ? 'var(--sky-border)' : 'var(--emerald-border)'}`,
          background: isRemote ? 'var(--sky-soft)' : 'var(--emerald-soft)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span
              className="status-dot is-emerald"
              aria-hidden="true"
              style={{
                background: isRemote ? 'var(--sky)' : 'var(--emerald)',
              }}
            />
            <span
              style={{
                fontSize: compact ? 'var(--text-sm)' : 'var(--text-base)',
                fontWeight: 600,
                color: 'var(--ink)',
              }}
            >
              {isRemote ? 'Connected to Remote Team Server' : 'Local Embedded Server'}
            </span>
          </div>

          <span className={`badge ${isRemote ? 'badge-sky' : 'badge-emerald'}`}>
            {isRemote ? <Globe size={11} aria-hidden="true" /> : <Laptop size={11} aria-hidden="true" />}
            {isRemote ? 'Remote' : '127.0.0.1'}
          </span>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 3,
            minWidth: 0,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'baseline',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--ink-muted)' }}>
              {isRemote ? 'Team server URL' : 'Embedded endpoint'}
            </span>
            <code
              className="mono"
              style={{
                fontSize: 'var(--text-xs)',
                color: 'var(--ink)',
                wordBreak: 'break-all',
                overflowWrap: 'anywhere',
              }}
            >
              {activeUrlDisplay}
            </code>
          </div>

          {!compact && currentWsUrl && (
            <div
              style={{
                display: 'flex',
                alignItems: 'baseline',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
              }}
            >
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--ink-muted)' }}>
                Realtime WebSocket
              </span>
              <code
                className="mono"
                style={{
                  fontSize: 'var(--text-xs)',
                  color: 'var(--ink-secondary)',
                  wordBreak: 'break-all',
                  overflowWrap: 'anywhere',
                }}
              >
                {currentWsUrl}
              </code>
            </div>
          )}
        </div>
      </div>

      {/* Mode Switcher + Configuration Card */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: compact ? 10 : 12,
          padding: cardPadding,
          borderRadius: 'var(--radius-md)',
          border: '1px solid var(--border)',
          background: 'var(--bg-elevated)',
          minWidth: 0,
        }}
      >
        <div
          className="segmented"
          role="tablist"
          aria-label="Crew server mode"
          style={{
            width: '100%',
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'embedded'}
            disabled={busy}
            className={`segmented-btn ${mode === 'embedded' ? 'is-active' : ''}`}
            onClick={() => handleModeChange('embedded')}
            style={{
              height: 'auto',
              minHeight: 30,
              padding: compact ? '5px 8px' : '6px 10px',
              whiteSpace: 'normal',
              textAlign: 'center',
              lineHeight: 1.25,
            }}
          >
            <Laptop size={13} aria-hidden="true" style={{ flexShrink: 0 }} />
            <span>Local (This Machine)</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={mode === 'remote'}
            disabled={busy}
            className={`segmented-btn ${mode === 'remote' ? 'is-active' : ''}`}
            onClick={() => handleModeChange('remote')}
            style={{
              height: 'auto',
              minHeight: 30,
              padding: compact ? '5px 8px' : '6px 10px',
              whiteSpace: 'normal',
              textAlign: 'center',
              lineHeight: 1.25,
            }}
          >
            <Globe size={13} aria-hidden="true" style={{ flexShrink: 0 }} />
            <span>
              {compact ? 'Connect to Team Server' : 'Connect to Team Server (LAN / Remote URL)'}
            </span>
          </button>
        </div>

        {mode === 'embedded' ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              minWidth: 0,
            }}
          >
            <p
              style={{
                margin: 0,
                fontSize: 'var(--text-sm)',
                color: 'var(--ink-muted)',
                lineHeight: 1.5,
              }}
            >
              Runs Crew&apos;s built-in local SQLite &amp; WebSocket backend bound privately to{' '}
              <code className="mono" style={{ color: 'var(--ink-secondary)' }}>
                127.0.0.1
              </code>
              . Projects, rooms, and history stay on this machine with no external server required.
            </p>

            {isRemote ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busy}
                  onClick={() => void handleSwitchToEmbedded()}
                >
                  {savingAction === 'embedded' ? (
                    <Loader2 size={13} className="spin" aria-hidden="true" />
                  ) : (
                    <RotateCcw size={13} aria-hidden="true" />
                  )}
                  <span>
                    {savingAction === 'embedded'
                      ? 'Switching…'
                      : 'Switch back to Local Embedded Server'}
                  </span>
                </button>
              </div>
            ) : (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 'var(--text-xs)',
                  color: 'var(--emerald)',
                }}
              >
                <CheckCircle2 size={13} aria-hidden="true" />
                <span>Local embedded server is currently active.</span>
              </div>
            )}
          </div>
        ) : (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: compact ? 10 : 12,
              minWidth: 0,
            }}
          >
            <div className="field">
              <label className="field-label" htmlFor={urlInputId}>
                <span>Remote Server URL</span>
                <span className="field-hint">http:// or https://</span>
              </label>
              <input
                id={urlInputId}
                type="url"
                inputMode="url"
                autoComplete="url"
                spellCheck={false}
                className={`input mono ${compact ? 'input-sm' : ''}`}
                placeholder="https://crew.yourteam.com or http://192.168.1.50:4789"
                value={remoteUrl}
                disabled={busy}
                onChange={(e) => handleUrlChange(e.target.value)}
                onKeyDown={handleUrlKeyDown}
              />
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={testing || busy || !trimmedUrl}
                onClick={() => void handleTestConnection()}
              >
                {testing ? (
                  <Loader2 size={13} className="spin" aria-hidden="true" />
                ) : (
                  <PlugZap size={13} aria-hidden="true" />
                )}
                <span>{testing ? 'Testing…' : 'Test Connection'}</span>
              </button>

              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={testing || busy || !trimmedUrl}
                onClick={() => void handleSaveRemoteAndRestart()}
              >
                {savingAction === 'remote' ? (
                  <Loader2 size={13} className="spin" aria-hidden="true" />
                ) : (
                  <RotateCcw size={13} aria-hidden="true" />
                )}
                <span>{savingAction === 'remote' ? 'Saving…' : 'Save & Restart'}</span>
              </button>

              {isRemote && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={testing || busy}
                  onClick={() => void handleSwitchToEmbedded()}
                >
                  {savingAction === 'embedded' ? (
                    <Loader2 size={13} className="spin" aria-hidden="true" />
                  ) : (
                    <Laptop size={13} aria-hidden="true" />
                  )}
                  <span>Switch back to Local Embedded Server</span>
                </button>
              )}
            </div>

            {/* Real Health Check Result */}
            {testResult && (
              <div
                role={testResult.ok ? 'status' : 'alert'}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  padding: '9px 11px',
                  borderRadius: 'var(--radius-sm)',
                  border: `1px solid ${testResult.ok ? 'var(--emerald-border)' : 'var(--crimson-border)'}`,
                  background: testResult.ok ? 'var(--emerald-soft)' : 'var(--crimson-soft)',
                  fontSize: 'var(--text-sm)',
                  lineHeight: 1.45,
                  color: 'var(--ink)',
                  minWidth: 0,
                }}
              >
                {testResult.ok ? (
                  <CheckCircle2
                    size={15}
                    aria-hidden="true"
                    style={{ color: 'var(--emerald)', flexShrink: 0, marginTop: 1 }}
                  />
                ) : (
                  <XCircle
                    size={15}
                    aria-hidden="true"
                    style={{ color: 'var(--crimson)', flexShrink: 0, marginTop: 1 }}
                  />
                )}
                <span
                  className="tabular-nums"
                  style={{
                    minWidth: 0,
                    overflowWrap: 'anywhere',
                  }}
                >
                  {formatProbeSummary(testResult)}
                </span>
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="banner banner-crimson" role="alert">
            <AlertTriangle
              size={14}
              aria-hidden="true"
              style={{ color: 'var(--crimson)', flexShrink: 0, marginTop: 2 }}
            />
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{error}</span>
          </div>
        )}

        {notice && (
          <div className="banner banner-amber" role="status">
            <RotateCcw
              size={14}
              aria-hidden="true"
              style={{ color: 'var(--amber)', flexShrink: 0, marginTop: 2 }}
            />
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{notice}</span>
          </div>
        )}
      </div>

      {/* Collapsible "Host a Team Server" Quick-Start Box */}
      <div
        style={{
          borderRadius: 'var(--radius-md)',
          border: '1px solid var(--border)',
          background: 'var(--bg-surface)',
          overflow: 'hidden',
          minWidth: 0,
        }}
      >
        <button
          type="button"
          aria-expanded={hostGuideOpen}
          aria-controls={hostGuideId}
          onClick={() => setHostGuideOpen((open) => !open)}
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: compact ? '9px 12px' : '11px 14px',
            textAlign: 'left',
            color: 'var(--ink)',
            background: 'transparent',
          }}
        >
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 7,
              fontSize: 'var(--text-sm)',
              fontWeight: 600,
              minWidth: 0,
            }}
          >
            <Terminal size={13} aria-hidden="true" style={{ color: 'var(--sky)', flexShrink: 0 }} />
            <span>Host a Team Server</span>
          </span>
          {hostGuideOpen ? (
            <ChevronDown size={14} aria-hidden="true" style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
          ) : (
            <ChevronRight size={14} aria-hidden="true" style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
          )}
        </button>

        {hostGuideOpen && (
          <div
            id={hostGuideId}
            style={{
              padding: compact ? '9px 12px 11px' : '11px 14px 14px',
              borderTop: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              minWidth: 0,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '7px 9px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--border)',
                background: 'var(--bg-input)',
                minWidth: 0,
              }}
            >
              <code
                className="mono"
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: 'var(--text-xs)',
                  color: 'var(--ink)',
                  overflowX: 'auto',
                  whiteSpace: 'nowrap',
                  paddingBottom: 1,
                }}
              >
                {STANDALONE_SERVER_COMMAND}
              </code>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => void handleCopyCommand()}
                aria-label="Copy standalone team server command"
                style={{ flexShrink: 0 }}
              >
                {copiedCommand ? (
                  <>
                    <Check size={12} aria-hidden="true" style={{ color: 'var(--emerald)' }} />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy size={12} aria-hidden="true" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>

            <p
              style={{
                margin: 0,
                fontSize: 'var(--text-xs)',
                color: 'var(--ink-muted)',
                lineHeight: 1.5,
              }}
            >
              Teammates connect to this server to join the same rooms in real time, while one desktop app holds the Host Lease for local Git and CLI execution.
            </p>
          </div>
        )}
      </div>
    </section>
  );
};

export default ServerConnectPanel;
