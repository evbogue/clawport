# HostedClaws (bare-bones)

A tiny web dashboard that provisions **one OpenClaw gateway process per customer** ("claw") on a single host.

- Each claw gets its own directory under `~/.hostedclaws/claws/<id>/`
  - `workspace/` (WorkingDirectory)
  - `openclaw_home/` (OPENCLAW_HOME)
  - `stdout.log`, `stderr.log`, `pid`
- Each claw gets a port allocated from `41000-41999`
- Claws bind to `127.0.0.1` (local-only)
- The dashboard can create/list/start/stop/restart/delete claws and show recent logs.

## What this repo includes

- `server/` – Node/Express server + SQLite DB + minimal HTML UI
- `scripts/` – provisioning helpers (create dirs, write env/config placeholders, systemctl actions)
- `systemd/openclaw@.service` – systemd unit template to install on the host

## Requirements

- `node >= 18`
- `openclaw` CLI on PATH

## Quick start

```bash
cd server
npm install
npm run dev
```

Open:
- http://127.0.0.1:3005

## What "Create" does

Click **Create** in the UI. The dashboard will:
- allocate an id
- allocate a free port in 41000–41999
- create `~/.hostedclaws/claws/<id>/...`
- spawn:

```bash
OPENCLAW_HOME=~/.hostedclaws/claws/<id>/openclaw_home \
  openclaw gateway run --dev --allow-unconfigured --bind loopback --port <port> --force
```

## Logs

The UI tails per-claw log files:
- `~/.hostedclaws/claws/<id>/stdout.log`
- `~/.hostedclaws/claws/<id>/stderr.log`

## Security notes (MVP)

- This is intentionally bare-bones. It uses `sudo systemctl ...`.
- Consider locking the dashboard behind Tailscale + basic auth, and using a dedicated service user for OpenClaw.

## Next hardening steps (optional)

- add firewall rule to only allow port range on `tailscale0`
- run the dashboard as its own systemd service
- use a dedicated `openclaw` user + tighter permissions on `/srv/hostedclaws`
- implement per-claw reverse proxy + auth
