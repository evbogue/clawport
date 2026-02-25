# HostedClaws (Node dashboard) — Deploy / Runbook

This directory contains a minimal web dashboard that provisions “claws” (one OpenClaw Gateway per customer) **without systemd**.

It supports two backends:

- `process` (default): spawn `openclaw gateway run ...` as a detached OS process; store a PID + log files.
- `podman`: run each claw as a **rootless Podman container** (requires Podman installed + an image).

The dashboard itself is local-only and runs on `127.0.0.1` by default.

---

## What is a “claw”?

A claw is an OpenClaw Gateway instance bound to loopback on a unique port.

Per-claw state is isolated by setting `OPENCLAW_HOME` to a per-claw directory.

---

## Directory layout (per claw)

Default base dir (user-writable):

- `~/.hostedclaws/claws/<id>/`
  - `workspace/` — working directory for that claw
  - `openclaw_home/` — set as `OPENCLAW_HOME` for that claw
  - `pid` — PID of the spawned gateway process (process backend only)
  - `stdout.log`, `stderr.log` — logs (process backend only)
  - `meta.json` — basic metadata (id/port/bindIp/createdAt)

Override base dir with:

- `HOSTEDCLAWS_BASE_DIR=/some/path`

---

## Database

SQLite DB file defaults to:

- `server/claws.db`

Override with:

- `HOSTEDCLAWS_DB=/path/to/claws.db`

Schema (table `claws`) is created/migrated automatically on startup.

Notable columns:
- `id` (primary key)
- `name`
- `tier` (`free` or `paid`)
- `expires_at` (ISO timestamp; used for auto-cleanup of free claws)
- `port` and `bind_ip` (currently `127.0.0.1`)

---

## Backend: process (default)

### Requirements
- Node 18+
- `openclaw` CLI on PATH

### Start

```bash
cd hostedclaws/server
npm install
npm run dev
```

Open:
- http://127.0.0.1:3005

### What Create does
- Allocates a free port in `41000–41999` via `scripts/allocate-port.sh`
- Creates the per-claw directories under `BASE_DIR`
- Spawns a detached process:

```bash
OPENCLAW_HOME=~/.hostedclaws/claws/<id>/openclaw_home \
  openclaw gateway run --dev --allow-unconfigured --bind loopback --port <port> --force
```

### Logs
- View via UI “tail” button (reads per-claw logs)
- Or directly:

```bash
tail -n 200 ~/.hostedclaws/claws/<id>/stdout.log
```

### Paid claws survive reboot (when you start the dashboard)
- On dashboard startup, it autostarts all DB rows where `tier='paid'`.

### Free claw TTL cleanup
- Free claws get `expires_at = now + HOSTEDCLAWS_FREE_TTL_MIN` (default 30 min)
- A cleanup loop runs every ~30s and deletes expired free claws.

Disable cleanup:

```bash
HOSTEDCLAWS_FREE_TTL_MIN=0 npm run dev
```

---

## Backend: podman (rootless containers)

### Requirements
- Rootless Podman installed
- An image that contains OpenClaw (or can run `openclaw`)

### Start

```bash
cd hostedclaws/server
npm install
HOSTEDCLAWS_BACKEND=podman \
HOSTEDCLAWS_IMAGE=<your-image-name> \
npm run dev
```

### Notes
- Containers are named `claw_<id>`.
- Ports are published as `127.0.0.1:<port>:<port>` (loopback-only).
- Volumes mounted:
  - `<base>/workspace -> /workspace`
  - `<base>/openclaw_home -> /openclaw_home`

### Logs
- UI tails `podman logs --tail N claw_<id>`.

---

## E2E tests (Playwright)

Mock-mode e2e (safe; no OpenClaw required):

```bash
cd hostedclaws/server
npm run test:e2e
```

Real-mode e2e (uses real backend config; you must have OpenClaw available):

```bash
cd hostedclaws/server
E2E_REAL=1 npm run test:e2e
```

The “real” assertion is intentionally loose by default; you can tighten it:

```bash
E2E_REAL=1 E2E_CHAT_EXPECT='some unique text on chat page' npm run test:e2e
```

---

## Security posture (current)

- No systemd usage.
- No sudo usage.
- Binds claws to loopback only (no inbound LAN).

**Not yet implemented here:** LAN egress blocking (RFC1918/link-local) for tenants. That’s a container/network policy task to do when you switch fully to Podman.
