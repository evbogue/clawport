import express from 'express';
import Database from 'better-sqlite3';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.DASHBOARD_PORT || 3005);
const DB_PATH = process.env.HOSTEDCLAWS_DB || new URL('./claws.db', import.meta.url).pathname;

const SCRIPTS_DIR = new URL('../scripts/', import.meta.url).pathname;
const MOCK = (process.env.HOSTEDCLAWS_MOCK || '') === '1';

// Root for per-claw data (workspace + OPENCLAW_HOME + logs). Must be user-writable.
const BASE_DIR = process.env.HOSTEDCLAWS_BASE_DIR || (MOCK
  ? new URL('./.mock-hostedclaws/', import.meta.url).pathname
  : path.join(os.homedir(), '.hostedclaws', 'claws'));

// Backend: "process" (spawn openclaw directly) or "podman" (rootless containers).
const BACKEND = process.env.HOSTEDCLAWS_BACKEND || 'process';

// Command used to run a claw (must be on PATH).
const OPENCLAW_BIN = process.env.HOSTEDCLAWS_OPENCLAW_BIN || 'openclaw';
const PODMAN_BIN = process.env.HOSTEDCLAWS_PODMAN_BIN || 'podman';

// Free claw TTL (minutes). 0 disables auto-cleanup.
const FREE_TTL_MIN = Number(process.env.HOSTEDCLAWS_FREE_TTL_MIN || '30');

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    ...opts,
  }).trim();
}

function ensureDb(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS claws (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      port INTEGER NOT NULL,
      bind_ip TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  // Lightweight migration(s)
  const cols = db.prepare(`PRAGMA table_info(claws)`).all().map(r => r.name);
  if (!cols.includes('tier')) {
    db.exec("ALTER TABLE claws ADD COLUMN tier TEXT NOT NULL DEFAULT 'free'");
  }
  if (!cols.includes('expires_at')) {
    db.exec('ALTER TABLE claws ADD COLUMN expires_at TEXT');
  }
}

// Best-effort byte size (works for both real + mock).
function duBytes(p) {
  try {
    const out = sh('du', ['-sb', p]);
    const n = Number(out.split(/\s+/)[0]);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function clawBaseDir(id) {
  return `${BASE_DIR}/${id}`;
}

// Mock lifecycle state in-memory (good enough for Playwright e2e).
const mockState = {
  active: new Set(),
  servers: new Map(), // id -> http.Server
};

async function mockAllocatePort() {
  return await new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close(err => {
        if (err) return reject(err);
        resolve(addr && typeof addr === 'object' ? addr.port : 0);
      });
    });
    s.on('error', reject);
  });
}

function mockStartClawServer({ id, port }) {
  if (mockState.servers.has(id)) return;
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><head><meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Mock Claw ${id}</title></head>
      <body><h1>Mock Claw Chat</h1><p id="claw-id">${id}</p></body></html>`);
  });
  srv.listen(port, '127.0.0.1');
  mockState.servers.set(id, srv);
}

function mockStopClawServer(id) {
  const srv = mockState.servers.get(id);
  if (!srv) return;
  try { srv.close(); } catch {}
  mockState.servers.delete(id);
}

function getBindIp() {
  return '127.0.0.1';
}

async function allocatePort() {
  if (MOCK) return await mockAllocatePort();
  return Number(sh('bash', [SCRIPTS_DIR + 'allocate-port.sh', '41000', '41999']));
}

function clawPaths(id) {
  const base = clawBaseDir(id);
  return {
    base,
    workspace: path.join(base, 'workspace'),
    openclawHome: path.join(base, 'openclaw_home'),
    pidFile: path.join(base, 'pid'),
    stdoutLog: path.join(base, 'stdout.log'),
    stderrLog: path.join(base, 'stderr.log'),
    podmanName: `claw_${id}`,
  };
}

function provisionClawOnDisk({ id, port, bindIp }) {
  const p = clawPaths(id);
  fs.mkdirSync(p.workspace, { recursive: true });
  fs.mkdirSync(p.openclawHome, { recursive: true });
  fs.writeFileSync(path.join(p.base, 'env'), `CLAW_ID=${id}\nCLAW_PORT=${port}\nCLAW_BIND_IP=${bindIp}\n`);
  fs.writeFileSync(path.join(p.base, 'meta.json'), JSON.stringify({ id, port, bindIp, createdAt: new Date().toISOString() }, null, 2));
}

function readPid(id) {
  try {
    const p = clawPaths(id);
    const s = fs.readFileSync(p.pidFile, 'utf8').trim();
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function clawActive(id) {
  if (MOCK) return mockState.active.has(id) ? 'active' : 'inactive';

  const p = clawPaths(id);
  if (BACKEND === 'podman') {
    try {
      const out = sh(PODMAN_BIN, ['inspect', '-f', '{{.State.Running}}', p.podmanName]);
      return out.trim() === 'true' ? 'active' : 'inactive';
    } catch {
      return 'inactive';
    }
  }

  const pid = readPid(id);
  return pidAlive(pid) ? 'active' : 'inactive';
}

function startClawProcess({ id, port }) {
  if (MOCK) {
    mockState.active.add(id);
    mockStartClawServer({ id, port });
    return;
  }

  const p = clawPaths(id);

  if (BACKEND === 'podman') {
    // Rootless podman container per claw.
    // NOTE: requires PODMAN_BIN on PATH and an image name set via HOSTEDCLAWS_IMAGE.
    const image = process.env.HOSTEDCLAWS_IMAGE;
    if (!image) throw new Error('HOSTEDCLAWS_IMAGE is required for BACKEND=podman');

    // If container exists, start it; else run it.
    try {
      sh(PODMAN_BIN, ['container', 'exists', p.podmanName]);
      sh(PODMAN_BIN, ['start', p.podmanName]);
      return;
    } catch {
      // create new
    }

    // Bind to loopback only; no inbound from LAN.
    // Workspace and OPENCLAW_HOME are mounted in.
    sh(PODMAN_BIN, [
      'run', '-d',
      '--name', p.podmanName,
      '--replace',
      '--network', 'slirp4netns',
      '-p', `127.0.0.1:${port}:${port}`,
      '-v', `${p.workspace}:/workspace:rw,Z`,
      '-v', `${p.openclawHome}:/openclaw_home:rw,Z`,
      '-e', `OPENCLAW_HOME=/openclaw_home`,
      '-e', `CLAW_ID=${id}`,
      '-e', `CLAW_PORT=${port}`,
      image,
      'openclaw', 'gateway', 'run',
      '--dev',
      '--allow-unconfigured',
      '--bind', 'loopback',
      '--port', String(port),
      '--force',
    ]);
    return;
  }

  // Default backend: spawn OpenClaw as a detached process.
  // If already running, do nothing.
  const existing = readPid(id);
  if (pidAlive(existing)) return;

  const out = fs.openSync(p.stdoutLog, 'a');
  const err = fs.openSync(p.stderrLog, 'a');

  const child = spawn(OPENCLAW_BIN, [
    'gateway', 'run',
    '--dev',
    '--allow-unconfigured',
    '--bind', 'loopback',
    '--port', String(port),
    '--force',
  ], {
    cwd: p.workspace,
    env: {
      ...process.env,
      OPENCLAW_HOME: p.openclawHome,
      CLAW_ID: id,
      CLAW_PORT: String(port),
    },
    stdio: ['ignore', out, err],
    detached: true,
  });

  fs.writeFileSync(p.pidFile, String(child.pid));
  child.unref();
}

function stopClawProcess(id) {
  if (MOCK) {
    mockState.active.delete(id);
    mockStopClawServer(id);
    return;
  }

  const p = clawPaths(id);

  if (BACKEND === 'podman') {
    try { sh(PODMAN_BIN, ['stop', p.podmanName, '--ignore']); } catch {}
    return;
  }

  const pid = readPid(id);
  if (!pidAlive(pid)) return;
  try { process.kill(pid, 'SIGINT'); } catch {}
}

function tailFile(filePath, lines = 120) {
  try {
    return sh('tail', ['-n', String(lines), filePath]);
  } catch {
    return '';
  }
}

function clawLogs(id, lines = 120) {
  if (MOCK) return `[mock] no logs for ${id} (lines=${lines})\n`;
  const p = clawPaths(id);

  if (BACKEND === 'podman') {
    try {
      return sh(PODMAN_BIN, ['logs', '--tail', String(lines), p.podmanName]);
    } catch (e) {
      return (e?.stdout || '') + '\n' + (e?.stderr || '');
    }
  }

  const out = tailFile(p.stdoutLog, lines);
  const err = tailFile(p.stderrLog, lines);
  return `--- stdout (tail ${lines}) ---\n${out}\n\n--- stderr (tail ${lines}) ---\n${err}\n`;
}

const app = express();
app.use(express.json());

const db = new Database(DB_PATH);
ensureDb(db);

app.get('/', (req, res) => {
  res.type('html').send(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>HostedClaws</title>
  <style>
    body { font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto; margin: 24px; }
    input, button { font-size: 14px; padding: 8px; }
    table { border-collapse: collapse; width: 100%; margin-top: 16px; }
    th, td { border: 1px solid #ddd; padding: 8px; vertical-align: top; }
    th { background: #fafafa; text-align: left; }
    code { background: #f6f6f6; padding: 2px 4px; }
    .row { display: flex; gap: 8px; align-items: center; }
    .muted { color: #666; }
  </style>
</head>
<body>
  <h1>HostedClaws</h1>
  <div class="row">
    <input id="name" placeholder="claw name (optional)" />
    <button onclick="createClaw()">Create</button>
    <span class="muted">(ports 41000–41999, bind = 127.0.0.1)</span>
  </div>

  <table>
    <thead>
      <tr>
        <th>id</th>
        <th>name</th>
        <th>status</th>
        <th>url</th>
        <th>actions</th>
        <th>disk</th>
        <th>logs</th>
      </tr>
    </thead>
    <tbody id="tbody"></tbody>
  </table>

<script>
// Intentionally ES5-ish to work in older webviews.
function api(path, opts) {
  opts = opts || {};
  var headers = opts.headers || {};
  headers['content-type'] = 'application/json';

  var fetchOpts = {
    method: opts.method || 'GET',
    headers: headers
  };
  if (opts.body) fetchOpts.body = opts.body;

  return fetch(path, fetchOpts).then(function(res) {
    if (!res.ok) {
      return res.text().then(function(t) { throw new Error(t); });
    }
    var ct = res.headers.get('content-type') || '';
    if (ct.indexOf('application/json') !== -1) return res.json();
    return res.text();
  });
}

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

function humanBytes(n) {
  n = Number(n);
  if (!isFinite(n) || n < 0) return '';
  var units = ['B','KB','MB','GB','TB'];
  var u = 0;
  while (n >= 1024 && u < units.length - 1) { n = n / 1024; u++; }
  var s = (u === 0) ? String(Math.round(n)) : (Math.round(n * 10) / 10).toFixed(1);
  return s + ' ' + units[u];
}

function td(html) {
  var el = document.createElement('td');
  if (html != null) el.innerHTML = html;
  return el;
}

function refresh() {
  return api('/api/claws').then(function(claws) {
    var tbody = document.getElementById('tbody');
    tbody.innerHTML = '';

    for (var i = 0; i < claws.length; i++) {
      var c = claws[i];
      var tr = document.createElement('tr');

      // id
      tr.appendChild(td('<code>' + escHtml(c.id) + '</code>'));
      // name
      var tier = c.tier ? ('<br/><span class="muted">' + escHtml(c.tier) + '</span>') : '';
      tr.appendChild(td(escHtml(c.name || '') + tier));
      // status
      tr.appendChild(td(escHtml(c.status || '')));
      // url
      var url = (c.bind_ip && c.port) ? ('http://' + c.bind_ip + ':' + c.port) : '';
      tr.appendChild(td(url ? ('<a href="' + url + '" target="_blank" rel="noreferrer">' + url + '</a>') : ''));

      // actions
      var actionsTd = document.createElement('td');
      function mkBtn(label, fn) {
        var b = document.createElement('button');
        b.textContent = label;
        b.onclick = fn;
        return b;
      }
      actionsTd.appendChild(mkBtn('start', (function(id){ return function(){ act(id,'start'); }; })(c.id)));
      actionsTd.appendChild(document.createTextNode(' '));
      actionsTd.appendChild(mkBtn('stop', (function(id){ return function(){ act(id,'stop'); }; })(c.id)));
      actionsTd.appendChild(document.createTextNode(' '));
      actionsTd.appendChild(mkBtn('restart', (function(id){ return function(){ act(id,'restart'); }; })(c.id)));
      actionsTd.appendChild(document.createTextNode(' '));
      actionsTd.appendChild(mkBtn('open', (function(url){ return function(){ window.open(url, '_blank'); }; })(url)));
      actionsTd.appendChild(document.createTextNode(' '));
      actionsTd.appendChild(mkBtn('delete', (function(id){ return function(){ if(confirm('Delete ' + id + '?')) del(id); }; })(c.id)));
      tr.appendChild(actionsTd);

      // disk
      var disk = '';
      if (c.disk && typeof c.disk.total_bytes === 'number') {
        disk = humanBytes(c.disk.total_bytes);
        if (c.disk.workspace_bytes != null) disk += '<br/><span class="muted">ws ' + humanBytes(c.disk.workspace_bytes) + '</span>';
      }
      tr.appendChild(td(disk));

      // logs
      var logsTd = document.createElement('td');
      logsTd.appendChild(mkBtn('tail', (function(id){ return function(){ showLogs(id); }; })(c.id)));
      tr.appendChild(logsTd);

      tbody.appendChild(tr);
    }
  });
}

function createClaw() {
  var name = document.getElementById('name').value;
  var tier = 'free';
  if (name && name.trim().toLowerCase().indexOf('paid:') === 0) tier = 'paid';
  return api('/api/claws', { method: 'POST', body: JSON.stringify({ name: name, tier: tier }) })
    .then(function() {
      document.getElementById('name').value = '';
      return refresh();
    })
    .catch(function(err) {
      alert('Create failed: ' + (err && err.message ? err.message : err));
      throw err;
    });
}

function act(id, action) {
  return api('/api/claws/' + id + '/' + action, { method: 'POST' }).then(function() {
    return refresh();
  });
}

function del(id) {
  return api('/api/claws/' + id, { method: 'DELETE' }).then(function() {
    return refresh();
  }).catch(function(err) {
    alert('Delete failed: ' + (err && err.message ? err.message : err));
    throw err;
  });
}

function showLogs(id) {
  return api('/api/claws/' + id + '/logs').then(function(text) {
    var w = window.open('', '_blank');
    w.document.write('<pre>' + escHtml(text) + '</pre>');
  });
}

refresh();
setInterval(refresh, 5000);
</script>
</body>
</html>`);
});

app.get('/api/claws', (req, res) => {
  const rows = db.prepare('SELECT * FROM claws ORDER BY created_at DESC').all();
  const withStatus = rows.map(r => {
    const base = clawBaseDir(r.id);
    const workspace = base + '/workspace';
    return {
      ...r,
      status: clawActive(r.id),
      disk: {
        total_bytes: duBytes(base),
        workspace_bytes: duBytes(workspace),
      },
    };
  });
  res.json(withStatus);
});

app.post('/api/claws', async (req, res) => {
  const name = (req.body?.name || '').toString().slice(0, 80);
  const tier = ((req.body?.tier || 'free').toString() === 'paid') ? 'paid' : 'free';
  const id = 'c_' + crypto.randomBytes(4).toString('hex');
  const bindIp = getBindIp();
  const port = await allocatePort();

  provisionClawOnDisk({ id, port, bindIp });

  const createdAt = new Date().toISOString();
  const expiresAt = (tier === 'free' && FREE_TTL_MIN > 0)
    ? new Date(Date.now() + FREE_TTL_MIN * 60_000).toISOString()
    : null;

  db.prepare('INSERT INTO claws (id, name, port, bind_ip, tier, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, name || id, port, bindIp, tier, createdAt, expiresAt);

  // Start claw
  startClawProcess({ id, port });

  res.json({ id, name: name || id, port, bindIp, tier });
});

app.post('/api/claws/:id/start', (req, res) => {
  const row = db.prepare('SELECT * FROM claws WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).type('text/plain').send('not found');
  startClawProcess({ id: req.params.id, port: row.port });
  res.json({ ok: true });
});

app.post('/api/claws/:id/stop', (req, res) => {
  stopClawProcess(req.params.id);
  res.json({ ok: true });
});

app.post('/api/claws/:id/restart', (req, res) => {
  const row = db.prepare('SELECT * FROM claws WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).type('text/plain').send('not found');
  stopClawProcess(req.params.id);
  startClawProcess({ id: req.params.id, port: row.port });
  res.json({ ok: true });
});

app.delete('/api/claws/:id', (req, res) => {
  const id = req.params.id;

  // Stop if running (best-effort)
  try { stopClawProcess(id); } catch {}

  // If podman backend, also remove the container.
  if (!MOCK && BACKEND === 'podman') {
    try { sh(PODMAN_BIN, ['rm', '-f', clawPaths(id).podmanName, '--ignore']); } catch {}
  }

  // Remove from DB
  db.prepare('DELETE FROM claws WHERE id = ?').run(id);

  // Remove on disk
  const base = clawBaseDir(id);
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch (e) {
    // Don't fail the delete if cleanup fails; surface for logs.
    console.error('Failed to remove claw dir', base, e);
  }

  res.json({ ok: true });
});

app.get('/api/claws/:id/logs', (req, res) => {
  const text = clawLogs(req.params.id, 200);
  res.type('text/plain').send(text);
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

function autoStartPaidClaws() {
  try {
    const rows = db.prepare("SELECT * FROM claws WHERE tier = 'paid' ORDER BY created_at DESC").all();
    for (const r of rows) {
      try {
        if (clawActive(r.id) !== 'active') startClawProcess({ id: r.id, port: r.port });
      } catch (e) {
        console.error('Failed to autostart paid claw', r.id, e);
      }
    }
  } catch (e) {
    console.error('Failed to enumerate paid claws', e);
  }
}

function cleanupExpiredFreeClaws() {
  if (FREE_TTL_MIN <= 0) return;
  try {
    const now = new Date().toISOString();
    const rows = db.prepare("SELECT * FROM claws WHERE tier = 'free' AND expires_at IS NOT NULL AND expires_at < ? ORDER BY expires_at ASC").all(now);
    for (const r of rows) {
      try {
        console.log('Cleaning up expired free claw', r.id, r.expires_at);
        // Stop + delete
        try { stopClawProcess(r.id); } catch {}
        if (!MOCK && BACKEND === 'podman') {
          try { sh(PODMAN_BIN, ['rm', '-f', clawPaths(r.id).podmanName, '--ignore']); } catch {}
        }
        db.prepare('DELETE FROM claws WHERE id = ?').run(r.id);
        try { fs.rmSync(clawBaseDir(r.id), { recursive: true, force: true }); } catch {}
      } catch (e) {
        console.error('Failed to cleanup claw', r.id, e);
      }
    }
  } catch (e) {
    console.error('Failed to cleanup expired claws', e);
  }
}

autoStartPaidClaws();
cleanupExpiredFreeClaws();
setInterval(cleanupExpiredFreeClaws, 30_000);

app.listen(PORT, () => {
  console.log(`HostedClaws dashboard listening on http://127.0.0.1:${PORT}`);
  console.log(`DB: ${DB_PATH}`);
  console.log(`BASE_DIR: ${BASE_DIR}`);
  console.log(`BACKEND: ${BACKEND}`);
  if (BACKEND === 'podman') console.log(`HOSTEDCLAWS_IMAGE: ${process.env.HOSTEDCLAWS_IMAGE || '(missing)'}`);
});
