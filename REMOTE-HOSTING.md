# Crew Remote Hosting Guide

Run Crew's authoritative SQLite + HTTP + WebSocket backend as a standalone multi-user server so teammates can collaborate in real time from their own Crew desktop apps.

## Architecture: Central Server + Host Lease

Crew separates **shared collaboration state** from **local repository execution**:

- **Standalone Crew Server (`dist/service/standalone.mjs`)** is the single source of truth for accounts, sessions, invitations, projects, rooms, messages, drafts, proposals, decisions, tasks, rules, and room presence. It persists everything in a single SQLite WAL database (`<data-dir>/crew.sqlite`) and relays live room events over WebSockets (`/ws`).
- **Desktop Host Lease (`HostRuntime`)** runs inside connected Crew desktop clients. For each room, whichever connected Crew desktop holds the room's **Host Lease** executes Git operations (diffs, branches, worktrees, commits), filesystem reads/writes, interactive PTY terminals, and local CLI agents (`agy`, `claude`, `codex`, `opencode`) against that machine's local repo checkout, streaming results and proposals back through the central server.
- Because the central server never needs direct access to your repo files or local CLI credentials, you can host it anywhere (a laptop on Wi-Fi, a Tailscale node, or a small VPS) while keeping code execution on the leased host machine.

---

## Prerequisites

Build the server bundle once (requires Node.js 22+ with built-in `node:sqlite`):

```bash
npm install
npm run build:node
```

Verify the CLI entrypoint:

```bash
node dist/service/standalone.mjs --help
```

### CLI Flags & Environment Variables

| CLI Flag | Environment Variable | Default | Purpose |
|---|---|---|---|
| `--host <addr>` | `CREW_HOST` | `0.0.0.0` | Interface to bind (`0.0.0.0` for all IPv4 interfaces, `127.0.0.1` for local reverse-proxy only) |
| `--port <0..65535>` | `CREW_PORT` | `4789` | TCP port to listen on |
| `--data-dir <path>` | `CREW_DATA_DIR` | `~/.crew-server` | Directory for `crew.sqlite` (created with mode `0700`) |
| `--public-url <url>` | `CREW_PUBLIC_URL` | *(none)* | External `https://...` URL displayed in startup instructions |
| `--allowed-origins <list>` | `CREW_ALLOWED_ORIGINS` | *(localhost + Electron)* | Comma-separated extra browser CORS origins, or `*` |
| `--server-token <secret>` | `CREW_SERVER_TOKEN` | *(none)* | Optional shared join token required when creating a new account on the server |

Health & discovery check (unauthenticated, returns no private data or secrets):

```bash
curl -fsS http://127.0.0.1:4789/api/health
# {"ok":true,"service":"crew","mode":"standalone","wsPath":"/ws","timestamp":...,"requiresPassword":true,"requiresServerToken":false}
```

### How Teammates Connect

Once the server is reachable at `<SERVER_URL>` (HTTP or HTTPS):

1. Open Crew desktop → **Settings → Team Server** and paste `<SERVER_URL>`.
2. Or launch Crew desktop with the environment variable:
   ```bash
   CREW_SERVICE_URL=<SERVER_URL> npm start
   ```

Crew automatically derives the WebSocket endpoint from the server URL (`http://` -> `ws://.../ws`, `https://` -> `wss://.../ws`).

---

## Option 1: Same Wi-Fi / Office LAN

Fastest setup when everyone is on the same local network.

1. Start the server on the host machine:
   ```bash
   node dist/service/standalone.mjs --host 0.0.0.0 --port 4789
   ```
2. On startup, Crew inspects `os.networkInterfaces()` and prints your exact LAN address, for example:
   ```text
   Local:       http://127.0.0.1:4789
   LAN:         http://192.168.1.42:4789  (en0)
   ```
3. Allow inbound TCP port `4789` on the host's firewall if prompted (macOS Application Firewall / Linux `ufw allow 4789/tcp`).
4. Teammates verify reachability and connect:
   ```bash
   curl -fsS http://192.168.1.42:4789/api/health
   ```
   Then paste `http://192.168.1.42:4789` into **Crew Settings → Team Server** (or run with `CREW_SERVICE_URL=http://192.168.1.42:4789`).

---

## Option 2: Internet with Tailscale or Cloudflare Tunnel

Zero router port-forwarding and automatic TLS (`https://...` -> `wss://...`).

### 2A. Tailscale (Private Team Mesh — Recommended for Private Teams)

1. Install and sign in to [Tailscale](https://tailscale.com) on the server machine and each teammate's machine (same tailnet).
2. Start the Crew server bound to loopback (Tailscale Serve proxies locally):
   ```bash
   node dist/service/standalone.mjs --host 127.0.0.1 --port 4789
   ```
3. Expose it with automatic HTTPS inside your tailnet:
   ```bash
   tailscale serve --bg http://127.0.0.1:4789
   ```
   Tailscale prints your MagicDNS HTTPS URL (e.g. `https://devbox.tailnet-name.ts.net`).
4. Teammates paste `https://devbox.tailnet-name.ts.net` into **Crew Settings → Team Server** (or set `CREW_SERVICE_URL=https://devbox.tailnet-name.ts.net`). Traffic stays encrypted end-to-end inside your tailnet, and WebSockets upgrade automatically over `wss://`.

*(Alternatively, bind `--host 0.0.0.0` and connect directly to the server's `100.x.y.z` Tailscale IP on port `4789`.)*

### 2B. Cloudflare Tunnel (Public HTTPS URL with Zero Open Ports)

1. Start Crew bound locally (set `CREW_SERVER_TOKEN` to gate new account signups on a public tunnel):
   ```bash
   CREW_SERVER_TOKEN=<your-team-join-token> node dist/service/standalone.mjs \
     --host 127.0.0.1 \
     --port 4789 \
     --public-url https://crew.yourdomain.com
   ```
2. For a quick temporary tunnel (no domain required):
   ```bash
   cloudflared tunnel --url http://127.0.0.1:4789
   ```
   Copy the generated `https://*.trycloudflare.com` URL and share it with teammates.
3. For a permanent custom domain (`https://crew.yourdomain.com`), create a named tunnel in Cloudflare Zero Trust pointing `crew.yourdomain.com` -> `http://127.0.0.1:4789`. Cloudflare proxies both HTTP `/api/*` and WebSocket `wss://crew.yourdomain.com/ws` automatically.

---

## Option 3: Dedicated VPS (Railway / Fly.io / Ubuntu + Caddy or Nginx)

Best for an always-on team server with persistent storage.

> **Important (SQLite Persistence):** Always mount a persistent volume for `--data-dir` (e.g. `/var/lib/crew` or `/data/crew`) and run a **single server replica** so one process owns the SQLite WAL database (`crew.sqlite`, `crew.sqlite-wal`, `crew.sqlite-shm`).

### 3A. Railway or Fly.io

1. Attach a persistent volume mounted at `/data/crew`.
2. Set environment variables:
   - `CREW_HOST=0.0.0.0`
   - `CREW_DATA_DIR=/data/crew`
   - `CREW_PUBLIC_URL=https://your-app.up.railway.app` *(or your Fly.io hostname)*
   - `CREW_SERVER_TOKEN=<your-team-join-token>` *(recommended on internet-facing deployments to gate new account registration)*
3. Set the start command (binds the platform's `$PORT` or defaults to `4789`):
   ```bash
   node dist/service/standalone.mjs --host 0.0.0.0 --port "${PORT:-4789}" --data-dir /data/crew
   ```
4. Configure the platform health check path to `GET /api/health` (returns `200 OK`). Both Railway and Fly.io terminate TLS and forward WebSocket upgrades to `/ws` automatically.

### 3B. Ubuntu VPS + Caddy (Automatic Let's Encrypt HTTPS + WebSockets)

1. Run Crew bound to loopback on the VPS (for example under `systemd`):
   ```bash
   node /opt/crew/dist/service/standalone.mjs \
     --host 127.0.0.1 \
     --port 4789 \
     --data-dir /var/lib/crew \
     --public-url https://crew.example.com
   ```
2. Point DNS `A`/`AAAA` record for `crew.example.com` to the VPS and configure `/etc/caddy/Caddyfile`:
   ```caddyfile
   crew.example.com {
     reverse_proxy 127.0.0.1:4789
   }
   ```
   Caddy automatically provisions TLS certificates and handles `Upgrade: websocket` for `/ws`. Reload with `sudo systemctl reload caddy`.

### 3C. Ubuntu VPS + Nginx (Explicit WebSocket Upgrade Config)

If you use Nginx (with Certbot/TLS on port 443), ensure `/ws` upgrades to HTTP/1.1 with a long read timeout so idle room sockets are not dropped:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl http2;
    server_name crew.example.com;

    ssl_certificate     /etc/letsencrypt/live/crew.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/crew.example.com/privkey.pem;

    client_max_body_size 10m;

    location /ws {
        proxy_pass http://127.0.0.1:4789;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:4789;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Test and reload Nginx:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

---

## Security, Auth & Operational Notes

- **Per-account passwords (`scrypt`):** Standalone mode enforces per-account salted `scrypt` passwords (minimum 8 characters) on both account creation and sign-in. Passwordless login is rejected in standalone mode, and `GET /api/health` advertises `"requiresPassword": true`.
- **Standalone account lockdown:** To prevent user enumeration and account takeover on shared servers, unauthenticated `GET /api/auth/accounts` and `POST /api/auth/switch` both return `403 Forbidden` (`standalone_auth_restricted`) in standalone mode. Authenticated `GET /api/auth/me` only returns the signed-in caller's own account (`accounts: [account]`) and never leaks other users on the server.
- **Signup gating (`--server-token` / `CREW_SERVER_TOKEN`):** For internet-facing or shared team deployments, configure a shared join token via `--server-token <secret>` or the `CREW_SERVER_TOKEN` environment variable (prefer `CREW_SERVER_TOKEN` in production so the secret is not visible in process arguments). When configured, new account registration requires the matching server token while existing accounts continue signing in with their own password. `GET /api/health` reports `"requiresServerToken": true` without exposing the token, and the startup banner never prints the raw token value to stdout.
- **Bearer-token auth & room isolation:** Bearer-token auth is always enforced on all authenticated HTTP endpoints and on `/ws` upgrades (`token` + verified room membership). Only `/api/health`, login handshake routes (`/api/auth/start`, `/api/auth/cancel`, `/api/auth/complete`), and invite-code previews (`/api/invitations/:code`) are accessible before signing in.
- **CORS:** Electron desktop (`file://` / `Origin: null`) and `localhost` / `127.0.0.1` origins are always allowed. If you access the API from an additional web origin, pass `--allowed-origins https://app.example.com` (or `CREW_ALLOWED_ORIGINS`).
- **Backups:** Stop the server (or use SQLite online backup) before copying `<data-dir>/crew.sqlite` so WAL frames are flushed cleanly. Sending `SIGINT` or `SIGTERM` closes all sockets and checkpoints/closes SQLite cleanly.
- **Host Lease continuity:** Remember that Git/FS/PTY and local AI agent runs execute on whichever connected Crew desktop holds a room's Host Lease. Keep at least one desktop client online with the project checkout open when running repo actions or CLI agents in that room.
