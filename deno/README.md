# HostedClaws (no sudo, local-only) — Deno dashboard

This variant runs **everything as your user**:
- dashboard runs on `http://127.0.0.1:3005`
- each claw is an `openclaw gateway run` process spawned by the dashboard
- all claw state is isolated via `OPENCLAW_HOME` per claw
- logs go to files under `~/.hostedclaws/claws/<id>/`

## Requirements
- `deno` installed
- `openclaw` CLI on PATH

## Run

```bash
cd /home/ev/.openclaw/workspace/hostedclaws/deno
deno run -A server.ts
```

Open: http://127.0.0.1:3005

## Data directory

`~/.hostedclaws/claws/<id>/`
- `openclaw_home/` (OPENCLAW_HOME for that claw)
- `meta.json` (port, created, etc)
- `pid` (current pid)
- `stdout.log`, `stderr.log`

## What "Create" does
- allocates a free port in 41000–41999
- creates the per-claw directory
- spawns:

```bash
OPENCLAW_HOME=~/.hostedclaws/claws/<id>/openclaw_home \
  openclaw gateway run --dev --allow-unconfigured --bind loopback --port <port> --force
```

(You can tweak flags in `server.ts`.)
