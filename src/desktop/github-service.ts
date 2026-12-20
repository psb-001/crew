import { execFile } from 'node:child_process';
import type {
  GitHubIssue,
  GitHubPullRequest,
  GitHubStatusResult,
} from '../shared/ipc';
import { parseGithubRepoFromRemote } from './fs-service';

interface ExecOutcome {
  stdout: string;
  stderr: string;
  exitCode: number;
  notFound?: boolean;
}

function execBin(bin: string, args: string[], cwd?: string, timeoutMs = 30_000): Promise<ExecOutcome> {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 25 * 1024 * 1024,
        env: {
          ...process.env,
          GH_PROMPT_DISABLED: '1',
          GIT_TERMINAL_PROMPT: '0',
          NO_COLOR: '1',
        },
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '', exitCode: 0 });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { code?: number | string };
        if (execErr.code === 'ENOENT') {
          resolve({ stdout: '', stderr: `${bin} not found`, exitCode: 127, notFound: true });
          return;
        }
        resolve({
          stdout: stdout ?? '',
          stderr: stderr || err.message,
          exitCode: typeof execErr.code === 'number' ? execErr.code : 1,
        });
      },
    );
  });
}

function formatGhError(res: ExecOutcome): string {
  if (res.notFound) {
    return 'GitHub CLI (gh) is not installed. Install it from https://cli.github.com/';
  }
  const combined = `${res.stderr}\n${res.stdout}`.trim();
  if (/not logged into any github hosts|gh auth login|authentication required|HTTP 401/i.test(combined)) {
    return 'GitHub CLI is not authenticated. Run "gh auth login" in your terminal.';
  }
  if (/none of the git remotes configured|not a git repository|could not resolve to a repository/i.test(combined)) {
    return 'This checkout does not have a recognized GitHub remote.';
  }
  if (/dial tcp|no such host|network is unreachable|TLS handshake timeout|i\/o timeout|connection refused/i.test(combined)) {
    return 'Unable to reach GitHub (offline or network timeout).';
  }
  return combined || `gh exited with code ${res.exitCode}`;
}

function assertPositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
  return value;
}

interface RawGhPr {
  number?: number;
  title?: string;
  state?: string;
  author?: { login?: string; name?: string } | null;
  headRefName?: string;
  baseRefName?: string;
  isDraft?: boolean;
  url?: string;
  updatedAt?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  body?: string;
  mergeable?: string;
  comments?: Array<{ author?: { login?: string } | null; body?: string; createdAt?: string }>;
  commits?: Array<{
    oid?: string;
    messageHeadline?: string;
    authors?: Array<{ login?: string; name?: string }>;
  }>;
}

interface RawGhIssue {
  number?: number;
  title?: string;
  state?: string;
  author?: { login?: string; name?: string } | null;
  labels?: Array<string | { name?: string }>;
  url?: string;
  updatedAt?: string;
  body?: string;
  comments?: Array<{ author?: { login?: string } | null; body?: string; createdAt?: string }>;
}

function mapPullRequest(raw: RawGhPr): GitHubPullRequest {
  return {
    number: Number(raw.number ?? 0),
    title: raw.title ?? '',
    state: raw.state ?? 'OPEN',
    author: raw.author?.login || raw.author?.name || 'unknown',
    headRefName: raw.headRefName ?? '',
    baseRefName: raw.baseRefName ?? '',
    isDraft: Boolean(raw.isDraft),
    url: raw.url ?? '',
    updatedAt: raw.updatedAt ?? '',
    additions: typeof raw.additions === 'number' ? raw.additions : undefined,
    deletions: typeof raw.deletions === 'number' ? raw.deletions : undefined,
    changedFiles: typeof raw.changedFiles === 'number' ? raw.changedFiles : undefined,
    body: typeof raw.body === 'string' ? raw.body : undefined,
    mergeable: typeof raw.mergeable === 'string' ? raw.mergeable : undefined,
    comments: Array.isArray(raw.comments)
      ? raw.comments.map((c) => ({
          author: c.author?.login || 'unknown',
          body: c.body ?? '',
          createdAt: c.createdAt ?? '',
        }))
      : undefined,
    commits: Array.isArray(raw.commits)
      ? raw.commits.map((c) => ({
          oid: c.oid ?? '',
          messageHeadline: c.messageHeadline ?? '',
          authors: Array.isArray(c.authors)
            ? c.authors.map((a) => a.login || a.name || '').filter(Boolean)
            : [],
        }))
      : undefined,
  };
}

function mapIssue(raw: RawGhIssue): GitHubIssue {
  return {
    number: Number(raw.number ?? 0),
    title: raw.title ?? '',
    state: raw.state ?? 'OPEN',
    author: raw.author?.login || raw.author?.name || 'unknown',
    labels: Array.isArray(raw.labels)
      ? raw.labels
          .map((l) => (typeof l === 'string' ? l : l?.name ?? ''))
          .filter(Boolean)
      : [],
    url: raw.url ?? '',
    updatedAt: raw.updatedAt ?? '',
    body: typeof raw.body === 'string' ? raw.body : undefined,
    comments: Array.isArray(raw.comments)
      ? raw.comments.map((c) => ({
          author: c.author?.login || 'unknown',
          body: c.body ?? '',
          createdAt: c.createdAt ?? '',
        }))
      : undefined,
  };
}

export class GitHubService {
  async githubStatus(checkoutPath: string): Promise<GitHubStatusResult> {
    let repo: string | undefined;
    if (checkoutPath) {
      const remoteRes = await execBin('git', ['remote', 'get-url', 'origin'], checkoutPath, 5000);
      if (remoteRes.exitCode === 0 && remoteRes.stdout.trim()) {
        repo = parseGithubRepoFromRemote(remoteRes.stdout.trim());
      }
    }

    const versionRes = await execBin('gh', ['--version'], checkoutPath || undefined, 5000);
    if (versionRes.notFound || versionRes.exitCode !== 0) {
      return {
        ghInstalled: false,
        authenticated: false,
        repo,
        error: 'GitHub CLI (gh) is not installed. Install it from https://cli.github.com/',
      };
    }

    const authRes = await execBin('gh', ['auth', 'status'], checkoutPath || undefined, 10_000);
    const authText = `${authRes.stdout}\n${authRes.stderr}`;
    const loginMatch = authText.match(/Logged in to [^\s]+ (?:account|as)\s+([^\s(]+)/i);
    const authenticated = authRes.exitCode === 0;
    const login = loginMatch?.[1];

    if (!authenticated) {
      return {
        ghInstalled: true,
        authenticated: false,
        repo,
        error: 'GitHub CLI is not authenticated. Run "gh auth login" in your terminal.',
      };
    }

    if (!repo) {
      return {
        ghInstalled: true,
        authenticated: true,
        login,
        error: 'No GitHub origin remote detected for this repository.',
      };
    }

    return {
      ghInstalled: true,
      authenticated: true,
      login,
      repo,
    };
  }

  async githubPrList(
    checkoutPath: string,
    state: 'open' | 'closed' | 'all' = 'open',
  ): Promise<{ ok: boolean; items: GitHubPullRequest[]; error?: string }> {
    const safeState = ['open', 'closed', 'all'].includes(state) ? state : 'open';
    const fields =
      'number,title,state,author,headRefName,baseRefName,isDraft,url,updatedAt,additions,deletions,changedFiles';
    const res = await execBin(
      'gh',
      ['pr', 'list', '--state', safeState, '--limit', '50', '--json', fields],
      checkoutPath,
    );
    if (res.exitCode !== 0) {
      return { ok: false, items: [], error: formatGhError(res) };
    }
    try {
      const parsed = JSON.parse(res.stdout || '[]') as RawGhPr[];
      return { ok: true, items: parsed.map(mapPullRequest) };
    } catch (err) {
      return {
        ok: false,
        items: [],
        error: `Failed to parse gh pr list output: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async githubPrView(
    checkoutPath: string,
    number: number,
  ): Promise<{ ok: boolean; item?: GitHubPullRequest; error?: string }> {
    try {
      const num = assertPositiveInt(number, 'PR number');
      const fields =
        'number,title,state,author,headRefName,baseRefName,isDraft,url,updatedAt,additions,deletions,changedFiles,body,mergeable,comments,commits';
      const res = await execBin('gh', ['pr', 'view', String(num), '--json', fields], checkoutPath);
      if (res.exitCode !== 0) {
        return { ok: false, error: formatGhError(res) };
      }
      const parsed = JSON.parse(res.stdout) as RawGhPr;
      return { ok: true, item: mapPullRequest(parsed) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async githubPrDiff(
    checkoutPath: string,
    number: number,
  ): Promise<{ ok: boolean; diff?: string; error?: string }> {
    try {
      const num = assertPositiveInt(number, 'PR number');
      const res = await execBin('gh', ['pr', 'diff', String(num)], checkoutPath);
      if (res.exitCode !== 0) {
        return { ok: false, error: formatGhError(res) };
      }
      return { ok: true, diff: res.stdout };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async githubPrComment(
    checkoutPath: string,
    number: number,
    body: string,
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      const num = assertPositiveInt(number, 'PR number');
      const trimmed = body.trim();
      if (!trimmed) {
        return { ok: false, error: 'Comment body cannot be empty' };
      }
      const res = await execBin('gh', ['pr', 'comment', String(num), '--body', trimmed], checkoutPath);
      if (res.exitCode !== 0) {
        return { ok: false, error: formatGhError(res) };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async githubPrCreate(
    checkoutPath: string,
    input: { title: string; body: string; base?: string; draft?: boolean },
  ): Promise<{ ok: boolean; url?: string; error?: string }> {
    const title = input.title?.trim();
    if (!title) {
      return { ok: false, error: 'Pull request title cannot be empty' };
    }
    const args = ['pr', 'create', '--title', title, '--body', input.body ?? ''];
    if (input.base && input.base.trim()) {
      args.push('--base', input.base.trim());
    }
    if (input.draft) {
      args.push('--draft');
    }
    const res = await execBin('gh', args, checkoutPath, 60_000);
    if (res.exitCode !== 0) {
      return { ok: false, error: formatGhError(res) };
    }
    const urlMatch = res.stdout.match(/https:\/\/github\.com\/[^\s]+/);
    return {
      ok: true,
      url: urlMatch ? urlMatch[0] : res.stdout.trim() || undefined,
    };
  }

  async githubIssueList(
    checkoutPath: string,
    state: 'open' | 'closed' | 'all' = 'open',
  ): Promise<{ ok: boolean; items: GitHubIssue[]; error?: string }> {
    const safeState = ['open', 'closed', 'all'].includes(state) ? state : 'open';
    const fields = 'number,title,state,author,labels,url,updatedAt';
    const res = await execBin(
      'gh',
      ['issue', 'list', '--state', safeState, '--limit', '50', '--json', fields],
      checkoutPath,
    );
    if (res.exitCode !== 0) {
      return { ok: false, items: [], error: formatGhError(res) };
    }
    try {
      const parsed = JSON.parse(res.stdout || '[]') as RawGhIssue[];
      return { ok: true, items: parsed.map(mapIssue) };
    } catch (err) {
      return {
        ok: false,
        items: [],
        error: `Failed to parse gh issue list output: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async githubIssueView(
    checkoutPath: string,
    number: number,
  ): Promise<{ ok: boolean; item?: GitHubIssue; error?: string }> {
    try {
      const num = assertPositiveInt(number, 'issue number');
      const fields = 'number,title,state,author,labels,url,updatedAt,body,comments';
      const res = await execBin('gh', ['issue', 'view', String(num), '--json', fields], checkoutPath);
      if (res.exitCode !== 0) {
        return { ok: false, error: formatGhError(res) };
      }
      const parsed = JSON.parse(res.stdout) as RawGhIssue;
      return { ok: true, item: mapIssue(parsed) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async githubIssueComment(
    checkoutPath: string,
    number: number,
    body: string,
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      const num = assertPositiveInt(number, 'issue number');
      const trimmed = body.trim();
      if (!trimmed) {
        return { ok: false, error: 'Comment body cannot be empty' };
      }
      const res = await execBin('gh', ['issue', 'comment', String(num), '--body', trimmed], checkoutPath);
      if (res.exitCode !== 0) {
        return { ok: false, error: formatGhError(res) };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
