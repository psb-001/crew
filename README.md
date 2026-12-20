# Crew — Shared AI Coding Workspace

Crew is an independent Electron desktop workbench where humans and AI coding agents collaborate on real local repositories with isolated Git worktrees, explicit proposal approval, real PTY terminals, GitHub PR/Issue workflows, and a multi-user Remote Team Server.

Every view in Crew is backed by real persistence (`node:sqlite` WAL), real Git/filesystem/PTY execution, real `gh` CLI queries, and real local CLI agents or BYOK model APIs — zero fake or sample data in production.

---

## Key Capabilities

- **Multi-Agent Rooms & Explicit Proposals** — Collaborate in real time across project rooms, channels, and DMs with mention admission, threaded replies, plan mode, and fenced atomic file-edit and command proposals that require approval before touching disk.
- **Isolated Git Worktrees** — Spin up per-room Git worktrees directly from the workspace, inspect live status/diffs/history, stage/unstage/commit/push, and clean up worktrees safely.
- **Real Interactive PTY Terminals** — Built-in `xterm.js` terminal sessions backed by a local Python PTY bridge (`pty-bridge.py`) scoped strictly to authorized project checkouts.
- **GitHub PR & Issue Workflow** — Native `gh` CLI integration to browse, diff, comment on, and create pull requests and issues directly inside the workbench.
- **Multi-User Remote Team Server** — Run Crew's authoritative SQLite + HTTP + WebSocket service standalone (`dist/service/standalone.mjs`) so teammates connect from their own Crew desktop apps while local Git/FS/PTY/agent execution runs on the room's leased desktop host. See [REMOTE-HOSTING.md](./REMOTE-HOSTING.md).

---

## Zero-API-Key Local CLI Harnesses (BYOS) + BYOK Providers

Crew supports running your already-authenticated local coding CLIs with **zero API keys required**, alongside encrypted Bring-Your-Own-Key (BYOK) HTTP API providers:

### Local CLI Harnesses

| Provider ID | CLI Binary | Native Protocol | Auth Command |
|---|---|---|---|
| `claude-cli` | `claude` | `--print --verbose --output-format stream-json` | `claude login` |
| `opencode-cli` | `opencode` | `run --standalone --format json --thinking` (NDJSON) | `opencode auth login` |
| `agy-cli` | `agy` | Antigravity CLI (`stream-json`) | `agy login` |
| `codex-cli` | `codex` | Persistent `codex app-server --stdio` (JSON-RPC 2.0, with `codex exec --json` fallback) | `codex login` |

CLI adapters stream structured thinking, tool activity, and text deltas, support native session resumption per `(roomId, agentId)`, enforce Plan Mode / read-only sandboxes, and bridge interactive approval requests into Crew's proposal workflow.

### BYOK API Providers

Configure API keys (encrypted at rest via OS keychain / Electron `safeStorage`) under **Settings → Providers**:

- **Anthropic** (`anthropic`) — Anthropic Messages API
- **OpenAI** (`openai`) — OpenAI Chat Completions API
- **Gemini** (`gemini`) — Google Gemini API
- **OpenRouter & OpenAI-Compatible** (`openai-compatible`) — Any OpenAI-compatible gateway (OpenRouter, Ollama, LM Studio, vLLM, LiteLLM, etc.)

---

## Inline Chat Agent, Live Model & Effort Switcher

The room composer includes a T3-Code-style inline switcher bar (`[Agent v] [Model v] [Effort v]`) right above the input so you can switch agents, models, and reasoning effort without leaving the conversation:

- **Agent Picker (`[Agent v]`)** — Pick existing project agents, saved agent teams, or one-click add detected local CLI agents (`agy`, `opencode`, `codex`, `claude`).
- **Live Model Picker (`[Model v]`)** — Discovers live installed models directly from `opencode models` and `agy models`, surfaces curated catalogs for Claude Code and Codex CLI, and supports live/custom models for BYOK API providers with refresh support.
- **Effort Picker (`[Effort v]`)** — Switch reasoning effort (`low`, `medium`, `high`, `xhigh`) on the fly per agent turn.

---

## Architecture & Security

```text
crew/
├── src/
│   ├── shared/      # Locked domain contracts, IPC & REST/WS schemas, mention admission,
│   │                # OT text splices, plan parser, context budget, pure state reducers
│   ├── service/     # Authoritative SQLite store (WAL + transactional outbox + inbox),
│   │                # HTTP REST & WebSocket room server, standalone server CLI
│   ├── desktop/     # Electron main process, typed preload bridge, authorized-roots guard,
│   │                # root-contained FS/search, Git & worktree engine, fenced proposal executor,
│   │                # Python PTY bridge, GitHub CLI service, OS-encrypted secret store
│   ├── host/        # Agent host runtime, lease client, StuckGuard, local CLI harnesses
│   │                # (claude, opencode, agy, codex), and BYOK API adapters
│   └── renderer/    # React 19 UI: Room/Composer/Proposals/Threads, Editor/Diff, xterm PTY,
│                    # Git, GitHub, Tasks, Decisions, Teams, Rules, and Settings
├── public/          # Static brand assets, favicon, and pre-boot theme script
├── scripts/         # esbuild Node/Electron bundler and native macOS Crew.app packager
└── tests/           # Unit, SQLite transaction, Git/Host E2E, CLI harness, and security tests
```

### Security Model

- **Hardened Electron Renderer** — `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, typed `contextBridge` preload (`window.crew`), guarded IPC sender/origin validation, blocked unsafe navigation/popups, and default-deny browser permissions.
- **Dynamic Pinned Content Security Policy (CSP)** — Main process injects a strict `Content-Security-Policy` (`default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'`) whose `connect-src` allows only loopback and, when configured, the exact pinned remote server origin (`http(s)` + `ws(s)`).
- **Strict Path-Root Containment** — All filesystem, Git, worktree, proposal, and PTY operations are enforced in the main process against a persistent `0600` user-authorized root allowlist (`AuthorizedRootsStore`) with canonical `realpath` verification and interactive confirmation.
- **OS-Encrypted Secret Storage** — Provider API keys are encrypted via Electron `safeStorage` (macOS Keychain / OS credential vault), stored with `0600` permissions, redacted from logs/errors, and origin-bound to their saved provider base URL.
- **Hardened Standalone Remote Auth** — Standalone mode enforces per-account salted `scrypt` passwords, disables unauthenticated account enumeration/switching (`403`), requires Bearer-token auth on HTTP and WebSocket room subscriptions, and supports optional signup gating via `--server-token` / `CREW_SERVER_TOKEN`.

---

## Quick Start

Requires **Node.js 22+** (for built-in `node:sqlite`), `git`, and (optional) `python3` for native PTY terminals and `gh` for GitHub integration.

```bash
npm install
npm run build
npm start
```

During UI development, you can run Vite in watch mode alongside Electron:

```bash
npm run dev:renderer
```

---

## Packaging macOS `Crew.app`

Crew ships a zero-dependency native macOS packager ([scripts/package-mac.mjs](./scripts/package-mac.mjs)) that compiles `Crew.icns` from `public/brand/crew-logo-mark.svg`, bundles Electron + `dist/` + `public/` + runtime `ws`, rebrands the executable, helper bundles, and `Info.plist` (`dev.crew.desktop`), strips extended attributes, and ad-hoc signs and verifies the bundle (`npm run package:mac` runs `npm run build` automatically first).

```bash
npm run package:mac
open release/Crew.app
```

---

## Remote Team Server

To run Crew's authoritative backend for teammates over LAN, Tailscale, Cloudflare Tunnel, Railway/Fly.io, or a VPS with Caddy/Nginx:

```bash
npm run build:node
CREW_SERVER_TOKEN=<your-team-join-token> node dist/service/standalone.mjs --host 0.0.0.0 --port 4789
```

Full deployment, reverse-proxy, TLS/WebSocket, and security instructions are documented in [REMOTE-HOSTING.md](./REMOTE-HOSTING.md).

---

## Automated Tests & Verification

```bash
npm run typecheck
npm test
```

The Node test suite (`tests/*.test.mjs`) covers:

1. `01-shared-core.test.mjs` — Mention admission, OT splices, plan parser, context budget, and reducers.
2. `02-service-transactions.test.mjs` — SQLite WAL store, idempotent outbox/inbox, proposals, and room events.
3. `03-desktop-git-host-e2e.test.mjs` — Root containment, Git worktrees, fenced proposal execution, and HostRuntime E2E.
4. `04-cli-harnesses.test.mjs` — `claude-cli`, `opencode-cli`, `agy-cli`, and `codex-cli` streaming, sandboxing, and resume behavior.
5. `05-remote-server-and-hardening.test.mjs` — Standalone `scrypt` auth, `--server-token` gating, CSP pinning, and remote security boundaries.
6. `06-model-discovery.test.mjs` — Provider model discovery: `opencode` and `agy` CLI parsers, curated catalogs, live `/v1/models` HTTP discovery, TTL caching, and API-key redaction.
