import React, { useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Github,
  Globe,
  KeyRound,
  Loader2,
  Moon,
  Sun,
  Ticket,
  UserPlus,
  X,
} from 'lucide-react';
import { API_ROUTES } from '../../shared/api-contract';
import type { AuthSession, LoginAttempt } from '../../shared/contracts';
import { useCrewStore } from '../lib/store';
import { CrewLogo } from './CrewLogo';
import { ServerConnectPanel } from './ServerConnectPanel';

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function sanitizeHandle(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 32);
}

export const CrewMark: React.FC<{ size?: number }> = ({ size = 34 }) => (
  <CrewLogo size={size} variant="mark" title="Crew" />
);

export const AuthFlow: React.FC = () => {
  const {
    bootstrap,
    serverHealth,
    knownAccounts,
    cliProbe,
    prefs,
    updatePrefs,
    setSession,
    switchAccount,
    openProject,
    notify,
    apiFetch,
  } = useCrewStore();

  const isRemoteServer =
    bootstrap?.serverMode === 'remote' || Boolean(serverHealth?.requiresPassword);
  const requiresServerToken = isRemoteServer && Boolean(serverHealth?.requiresServerToken);

  const [mode, setMode] = useState<'create' | 'signin'>(
    knownAccounts.length === 0 ? 'create' : 'signin',
  );
  const [handle, setHandle] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [serverToken, setServerToken] = useState('');
  const [showInvite, setShowInvite] = useState(false);
  const [inviteCode, setInviteCode] = useState('');
  const [showServerPanel, setShowServerPanel] = useState(false);

  const [pendingAttempt, setPendingAttempt] = useState<LoginAttempt | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Generation guard: canceling an attempt increments this so any late response is rejected
  const attemptGenRef = useRef(0);
  const activeAttemptIdRef = useRef<string | null>(null);

  const isMac = bootstrap?.platform === 'darwin';
  const ghAuthenticated = Boolean(cliProbe?.gh.authenticated && cliProbe?.gh.login);
  const ghLogin = cliProbe?.gh.login ?? '';

  const acceptInviteIfProvided = async (token: string, code: string) => {
    const trimmed = code.trim();
    if (!trimmed || !bootstrap?.serviceUrl) return null;
    try {
      const res = await fetch(`${bootstrap.serviceUrl}${API_ROUTES.invitationAccept(trimmed)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        notify(
          'warning',
          `Signed in, but invite code could not be accepted: ${(body as { error?: string }).error || res.status}`,
        );
        return null;
      }
      const data = (await res.json()) as { project?: { id: string; name: string } };
      if (data.project) {
        notify('success', `Joined project "${data.project.name}"`);
        return data.project.id;
      }
    } catch (err) {
      notify('warning', `Signed in, but invite failed: ${(err as Error).message}`);
    }
    return null;
  };

  const runAuthAttempt = async (params: {
    provider: 'local' | 'github';
    authMode: 'signin' | 'create';
    handle: string;
    displayName: string;
    email?: string;
    githubLogin?: string;
    password?: string;
    serverToken?: string;
  }) => {
    setError(null);
    const cleanHandle = sanitizeHandle(params.handle);
    if (!cleanHandle) {
      setError('Enter a valid handle (letters, numbers, dots, dashes, or underscores).');
      return;
    }
    if (isRemoteServer) {
      const candidatePassword = params.password ?? '';
      if (candidatePassword.length < 8) {
        setError('Password must be at least 8 characters.');
        return;
      }
      if (params.authMode === 'create' && requiresServerToken && !(params.serverToken?.trim())) {
        setError('Enter the server join token required by this team server.');
        return;
      }
    }
    const cleanDisplayName = params.displayName.trim() || cleanHandle;
    const trimmedInvite = inviteCode.trim() || undefined;

    const myGen = ++attemptGenRef.current;
    setSubmitting(true);

    try {
      // Step 1: Start tracked login attempt
      const startRes = await apiFetch<{ attempt: LoginAttempt }>(API_ROUTES.authStart, {
        method: 'POST',
        body: JSON.stringify({
          provider: params.provider,
          mode: params.authMode,
          returnScreen: trimmedInvite ? 'invite' : 'home',
          inviteCode: trimmedInvite,
        }),
      });

      // Reject late start if user canceled mid-flight
      if (myGen !== attemptGenRef.current) {
        void apiFetch(API_ROUTES.authCancel, {
          method: 'POST',
          body: JSON.stringify({ attemptId: startRes.attempt.attemptId }),
        }).catch(() => null);
        return;
      }

      activeAttemptIdRef.current = startRes.attempt.attemptId;
      setPendingAttempt(startRes.attempt);

      // Step 2: Complete attempt with real identity payload
      const completeBody: Record<string, unknown> = {
        attemptId: startRes.attempt.attemptId,
        handle: cleanHandle,
        displayName: cleanDisplayName,
        email: params.email?.trim() || undefined,
        githubLogin: params.githubLogin,
      };
      if (isRemoteServer) {
        completeBody.password = params.password;
        if (params.authMode === 'create') {
          completeBody.serverToken = params.serverToken?.trim() || undefined;
        }
      }

      const completeRes = await apiFetch<{ session: AuthSession }>(API_ROUTES.authComplete, {
        method: 'POST',
        body: JSON.stringify(completeBody),
      });

      // Strict late-response guard after cancel
      if (myGen !== attemptGenRef.current) {
        return;
      }

      activeAttemptIdRef.current = null;
      setPendingAttempt(null);
      setSubmitting(false);
      setPassword('');
      setServerToken('');

      const { token, account } = completeRes.session;
      setSession(token, account);

      if (trimmedInvite) {
        const joinedProjectId = await acceptInviteIfProvided(token, trimmedInvite);
        if (joinedProjectId) {
          await openProject(joinedProjectId);
        }
      }
    } catch (err) {
      if (myGen !== attemptGenRef.current) return;
      activeAttemptIdRef.current = null;
      setPendingAttempt(null);
      setSubmitting(false);
      setError((err as Error).message || 'Authentication failed.');
    }
  };

  const handleCancelAttempt = async () => {
    attemptGenRef.current += 1;
    const attemptId = activeAttemptIdRef.current || pendingAttempt?.attemptId;
    activeAttemptIdRef.current = null;
    setPendingAttempt(null);
    setSubmitting(false);
    setError('Sign-in attempt was canceled.');

    if (attemptId) {
      await apiFetch(API_ROUTES.authCancel, {
        method: 'POST',
        body: JSON.stringify({ attemptId }),
      }).catch(() => null);
    }
  };

  const handleGithubSignIn = () => {
    if (isRemoteServer || !ghLogin) return;
    void runAuthAttempt({
      provider: 'github',
      authMode: 'signin',
      handle: ghLogin,
      displayName: ghLogin,
      githubLogin: ghLogin,
    });
  };

  const handleLocalSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void runAuthAttempt({
      provider: 'local',
      authMode: mode,
      handle,
      displayName: mode === 'create' ? displayName || handle : handle,
      email: mode === 'create' ? email : undefined,
      password: isRemoteServer ? password : undefined,
      serverToken: isRemoteServer && mode === 'create' ? serverToken : undefined,
    });
  };

  const handleSwitchKnown = async (accountId: string) => {
    setError(null);
    setSwitchingId(accountId);
    try {
      await switchAccount(accountId);
    } finally {
      setSwitchingId(null);
    }
  };

  return (
    <div className="auth-screen">
      <header className={`wb-header ${isMac ? 'is-mac' : ''}`}>
        <div className="wb-header-left" style={{ gap: 7 }}>
          <CrewLogo size={18} variant="mark" title="" />
          <span style={{ fontWeight: 600, fontSize: 12, color: 'var(--ink-muted)' }}>Crew</span>
        </div>
        <div className="wb-header-right">
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            title={`Switch to ${prefs.theme === 'dark' ? 'light' : 'dark'} theme`}
            aria-label="Toggle theme"
            onClick={() => updatePrefs({ theme: prefs.theme === 'dark' ? 'light' : 'dark' })}
          >
            {prefs.theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          </button>
        </div>
      </header>

      <main className="auth-body">
        <div className="auth-card">
          <div className="auth-brand">
            <CrewMark size={44} />
            <h1 className="auth-title">Welcome to Crew</h1>
            <p className="auth-subtitle">
              Shared local coding workspace with isolated Git worktrees &amp; explicit agent approvals.
            </p>
          </div>

          {!isRemoteServer && ghAuthenticated && (
            <button
              type="button"
              className="btn btn-primary btn-block"
              style={{ height: 38 }}
              disabled={submitting}
              onClick={handleGithubSignIn}
            >
              {submitting && pendingAttempt?.provider === 'github' ? (
                <Loader2 size={15} className="spin" />
              ) : (
                <Github size={15} />
              )}
              <span>Continue with GitHub (@{ghLogin})</span>
              <ArrowRight size={14} style={{ marginLeft: 'auto', opacity: 0.8 }} />
            </button>
          )}

          {!isRemoteServer && knownAccounts.length > 0 && (
            <div className="field">
              <div className="section-label">Existing accounts on this machine</div>
              <div className="auth-account-list">
                {knownAccounts.map((acc) => (
                  <button
                    key={acc.id}
                    type="button"
                    className="auth-account-btn"
                    disabled={submitting || switchingId !== null}
                    onClick={() => void handleSwitchKnown(acc.id)}
                  >
                    <span
                      className="avatar"
                      style={{ background: acc.avatarColor || 'var(--accent-solid)' }}
                    >
                      {getInitials(acc.displayName)}
                    </span>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div
                        className="truncate"
                        style={{ fontWeight: 500, fontSize: 13, color: 'var(--ink)' }}
                      >
                        {acc.displayName}
                      </div>
                      <div className="truncate mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                        @{acc.handle}
                      </div>
                    </div>
                    {acc.authProvider === 'github' && (
                      <span className="badge badge-muted">
                        <Github size={10} />
                        GitHub
                      </span>
                    )}
                    {switchingId === acc.id ? (
                      <Loader2 size={14} className="spin" style={{ color: 'var(--ink-muted)' }} />
                    ) : (
                      <ArrowRight size={14} style={{ color: 'var(--ink-faint)' }} />
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

          {!isRemoteServer && (ghAuthenticated || knownAccounts.length > 0) && (
            <div className="auth-divider">or use a local profile</div>
          )}

          <div className="segmented" role="tablist" aria-label="Authentication mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'create'}
              className={`segmented-btn ${mode === 'create' ? 'is-active' : ''}`}
              onClick={() => {
                setMode('create');
                setError(null);
              }}
            >
              <UserPlus size={13} />
              Create account
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'signin'}
              className={`segmented-btn ${mode === 'signin' ? 'is-active' : ''}`}
              onClick={() => {
                setMode('signin');
                setError(null);
              }}
            >
              <KeyRound size={13} />
              Sign in
            </button>
          </div>

          <form onSubmit={handleLocalSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="field">
              <label className="field-label" htmlFor="auth-handle">
                Handle
              </label>
              <input
                id="auth-handle"
                className="input mono"
                type="text"
                autoComplete="username"
                placeholder="your-handle"
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                disabled={submitting}
                required
              />
            </div>

            {mode === 'create' && (
              <>
                <div className="field">
                  <label className="field-label" htmlFor="auth-display-name">
                    Display name
                  </label>
                  <input
                    id="auth-display-name"
                    className="input"
                    type="text"
                    autoComplete="name"
                    placeholder="Your name"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    disabled={submitting}
                    required
                  />
                </div>

                <div className="field">
                  <label className="field-label" htmlFor="auth-email">
                    <span>Email</span>
                    <span className="field-hint">Optional</span>
                  </label>
                  <input
                    id="auth-email"
                    className="input"
                    type="email"
                    autoComplete="email"
                    placeholder="you@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    disabled={submitting}
                  />
                </div>
              </>
            )}

            {isRemoteServer && (
              <div className="field">
                <label className="field-label" htmlFor="auth-password">
                  <span>Password</span>
                  <span className="field-hint">Required</span>
                </label>
                <input
                  id="auth-password"
                  className="input"
                  type="password"
                  minLength={8}
                  autoComplete={mode === 'create' ? 'new-password' : 'current-password'}
                  placeholder="At least 8 characters"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={submitting}
                  required
                />
              </div>
            )}

            {mode === 'create' && requiresServerToken && (
              <div className="field">
                <label className="field-label" htmlFor="auth-server-token">
                  <span>Server join token</span>
                  <span className="field-hint">Required</span>
                </label>
                <input
                  id="auth-server-token"
                  className="input mono"
                  type="password"
                  autoComplete="off"
                  placeholder="Enter server join token"
                  value={serverToken}
                  onChange={(e) => setServerToken(e.target.value)}
                  disabled={submitting}
                  required
                />
              </div>
            )}

            <div>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => setShowInvite((v) => !v)}
              >
                <Ticket size={12} />
                {showInvite ? 'Hide invite code' : 'Have an invite code?'}
              </button>

              {showInvite && (
                <div className="field" style={{ marginTop: 8 }}>
                  <label className="field-label" htmlFor="auth-invite">
                    Invitation code
                  </label>
                  <input
                    id="auth-invite"
                    className="input mono"
                    type="text"
                    placeholder="Paste project invite code"
                    value={inviteCode}
                    onChange={(e) => setInviteCode(e.target.value)}
                    disabled={submitting}
                  />
                </div>
              )}
            </div>

            {error && (
              <div className="banner banner-crimson" role="alert">
                <span style={{ flex: 1 }}>{error}</span>
              </div>
            )}

            {submitting ? (
              <div
                className="card"
                style={{
                  padding: '10px 12px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                  <Loader2 size={14} className="spin" style={{ color: 'var(--accent)' }} />
                  <span>Completing sign-in…</span>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => void handleCancelAttempt()}
                >
                  <X size={12} />
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="submit"
                className={`btn ${!isRemoteServer && ghAuthenticated ? 'btn-secondary' : 'btn-primary'} btn-block`}
                style={{ height: 36 }}
              >
                <Check size={14} />
                <span>
                  {mode === 'create'
                    ? isRemoteServer
                      ? 'Create Team Account'
                      : 'Create Local Account'
                    : 'Sign In'}
                </span>
              </button>
            )}
          </form>

          <div
            style={{
              marginTop: 6,
              paddingTop: 10,
              borderTop: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              style={{ width: '100%', justifyContent: 'space-between', padding: '5px 8px' }}
              aria-expanded={showServerPanel}
              onClick={() => setShowServerPanel((v) => !v)}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <Globe
                  size={12}
                  style={{
                    color: bootstrap?.serverMode === 'remote' ? 'var(--sky)' : 'var(--ink-muted)',
                    flexShrink: 0,
                  }}
                />
                <span className="truncate">
                  {bootstrap?.serverMode === 'remote'
                    ? `Team Server · ${bootstrap.serviceUrl}`
                    : 'Connect to a Team Server…'}
                </span>
              </span>
              {showServerPanel ? (
                <ChevronDown size={13} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
              ) : (
                <ChevronRight size={13} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
              )}
            </button>

            {showServerPanel && (
              <ServerConnectPanel
                compact
                currentServiceUrl={bootstrap?.serviceUrl || ''}
                currentWsUrl={bootstrap?.wsUrl || ''}
                isRemote={bootstrap?.serverMode === 'remote'}
                onTestServer={(url) => window.crew.serverTestConnection(url)}
                onSaveServerConfig={(input) => window.crew.serverSaveConfig(input)}
                onRequestRestart={async () => {
                  const res = await window.crew.requestRestart();
                  if (res.deferred) {
                    const msg = `Server config saved, but restart was deferred: ${res.reasons.join('; ')}.`;
                    notify('warning', msg);
                    throw new Error(msg);
                  }
                }}
              />
            )}
          </div>
        </div>
      </main>
    </div>
  );
};
