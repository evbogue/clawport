# LLM Notes — HostedClaws Node Dashboard (claws.db)

These notes are for another LLM coming in cold to work on this codebase + SQLite DB.

## What this system is

- A small Express server + SQLite DB that provisions “claws” (OpenClaw Gateway instances).
- Each claw gets:
  - a unique id (`c_` + hex)
  - a port in 41000–41999
  - a per-claw directory under `BASE_DIR`
  - isolated OpenClaw state via `OPENCLAW_HOME=<base>/openclaw_home`

The web UI lists claws, shows status, has buttons: start/stop/restart/open/delete, plus disk and logs.

## Key files

- `server.js`
  - Express routes
  - SQLite schema + migrations
  - provisioning logic
  - process/podman backends
  - TTL cleanup loop
- `claws.db`
  - SQLite DB (default path; overridable)
- `tests/dashboard.spec.js`
  - Playwright e2e (mock mode by default)

## DB schema + migrations

Table: `claws`

Columns:
- `id` TEXT PRIMARY KEY
- `name` TEXT NOT NULL
- `port` INTEGER NOT NULL
- `bind_ip` TEXT NOT NULL (currently always `127.0.0.1`)
- `created_at` TEXT NOT NULL (ISO)
- `tier` TEXT NOT NULL DEFAULT 'free' (migration adds if missing)
- `expires_at` TEXT nullable (migration adds if missing)

Migrations are done in `ensureDb()` using `PRAGMA table_info(claws)` and conditional `ALTER TABLE`.

## Runtime behavior

### Base dir

`BASE_DIR`:
- default: `~/.hostedclaws/claws`
- override: `HOSTEDCLAWS_BASE_DIR`

Per-claw paths (see `clawPaths()`):
- `workspace/`
- `openclaw_home/`
- `pid`, `stdout.log`, `stderr.log` (process backend)
- `podmanName = claw_<id>` (podman backend)

### Backend selection

Env:
- `HOSTEDCLAWS_BACKEND=process|podman` (default process)

Process backend:
- starts: `spawn(openclaw gateway run --dev --allow-unconfigured --bind loopback --port <port> --force)` detached
- status: checks PID liveness using `process.kill(pid, 0)`
- logs: tails `stdout.log` and `stderr.log`

Podman backend:
- requires: `HOSTEDCLAWS_IMAGE` and `podman` on PATH
- start:
  - if container exists -> `podman start claw_<id>`
  - else -> `podman run -d --name claw_<id> ... -p 127.0.0.1:<port>:<port> ... <image> openclaw gateway run ...`
- status: `podman inspect -f '{{.State.Running}}'`
- logs: `podman logs --tail N`
- delete: `podman rm -f --ignore`

### Tier + reboot survival

- On server startup: `autoStartPaidClaws()` starts any `tier='paid'` claws that are not active.
- This provides “survive reboot” **assuming you log in and start the dashboard**.

### Free-tier TTL cleanup

Env:
- `HOSTEDCLAWS_FREE_TTL_MIN` default 30

- Free claws get `expires_at = now + TTL` at creation time.
- A cleanup interval (30s) deletes expired free claws:
  - stop
  - remove podman container (if podman backend)
  - delete DB row
  - rm -rf base dir

## UI behavior

- “open” button does `window.open(url, '_blank')` where url is `http://<bind_ip>:<port>`
- Tier is shown as muted text under the name.
- For now UI sets tier based on name prefix: if name starts with `paid:` -> tier=paid else free.
  - This is a hack intended for quick testing; real product would use a proper control.

## Disk usage

- Server computes disk by running `du -sb` on:
  - `<base>` (total_bytes)
  - `<base>/workspace` (workspace_bytes)

## E2E tests

- Playwright config starts the server as a webServer.
- Default test runs in mock mode.
- Real mode toggled via `E2E_REAL=1`.
- Real-mode “open” assertion currently checks page body contains /openclaw/i unless overridden by `E2E_CHAT_EXPECT`.

## Known gaps / next steps

- RFC1918/link-local egress blocking for tenant network (especially for podman backend). Not implemented.
- Real-mode Playwright should assert a deterministic selector/text for the OpenClaw chat UI.
- Paid/free tier UI should be explicit (dropdown/button) instead of name prefix.
- For true daemon-like persistence without user login, you’d need system user services or linger; out of scope for “no root”.
