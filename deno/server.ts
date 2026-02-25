// HostedClaws (Deno) — local-only, no sudo.
// Dashboard provisions claws as child processes owned by the current user.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { join } from "https://deno.land/std@0.224.0/path/join.ts";
import { ensureDir } from "https://deno.land/std@0.224.0/fs/ensure_dir.ts";

const DASHBOARD_PORT = Number(Deno.env.get("DASHBOARD_PORT") ?? "3005");
const PORT_START = 41000;
const PORT_END = 41999;

const HOME = Deno.env.get("HOME") ?? ".";
const BASE_DIR = Deno.env.get("HOSTEDCLAWS_DIR") ?? join(HOME, ".hostedclaws");
const CLAWS_DIR = join(BASE_DIR, "claws");

type ClawMeta = {
  id: string;
  name: string;
  port: number;
  createdAt: string;
  openclawHome: string;
};

type ChatLine = {
  ts: string;
  role: "user" | "assistant";
  text: string;
};

async function readJson<T>(path: string): Promise<T | null> {
  try {
    const txt = await Deno.readTextFile(path);
    return JSON.parse(txt) as T;
  } catch {
    return null;
  }
}

async function writeJson(path: string, obj: unknown): Promise<void> {
  await Deno.writeTextFile(path, JSON.stringify(obj, null, 2));
}

function randId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return "c_" + Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function isPidAlive(pid: number): Promise<boolean> {
  try {
    // Signal 0 just checks existence/permission.
    Deno.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function allocatePort(): Promise<number> {
  // Prevent races when multiple creates happen at once.
  const lockPath = join(BASE_DIR, "port.lock");
  await ensureDir(BASE_DIR);

  let lock: Deno.FsFile | null = null;
  for (let i = 0; i < 50; i++) {
    try {
      lock = await Deno.open(lockPath, { write: true, createNew: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  if (!lock) throw new Error("Could not acquire port allocation lock");

  try {
    // Build a set of ports already assigned to claws.
    const used = new Set<number>();
    await ensureDir(CLAWS_DIR);
    for await (const ent of Deno.readDir(CLAWS_DIR)) {
      if (!ent.isDirectory) continue;
      const meta = await readJson<ClawMeta>(join(CLAWS_DIR, ent.name, "meta.json"));
      if (meta?.port) used.add(meta.port);
    }

    for (let p = PORT_START; p <= PORT_END; p++) {
      if (used.has(p)) continue;
      try {
        const l = Deno.listen({ hostname: "127.0.0.1", port: p });
        l.close();
        return p;
      } catch {
        // in use
      }
    }

    throw new Error(`No free ports in ${PORT_START}-${PORT_END}`);
  } finally {
    try { lock.close(); } catch {}
    try { await Deno.remove(lockPath); } catch {}
  }
}

async function listClaws(): Promise<Array<ClawMeta & { status: string; pid?: number }>> {
  await ensureDir(CLAWS_DIR);
  const out: Array<ClawMeta & { status: string; pid?: number }> = [];

  for await (const ent of Deno.readDir(CLAWS_DIR)) {
    if (!ent.isDirectory) continue;
    const id = ent.name;
    const metaPath = join(CLAWS_DIR, id, "meta.json");
    const meta = await readJson<ClawMeta>(metaPath);
    if (!meta) continue;

    const pidPath = join(CLAWS_DIR, id, "pid");
    let pid: number | undefined;
    if (await fileExists(pidPath)) {
      const pidTxt = (await Deno.readTextFile(pidPath)).trim();
      const n = Number(pidTxt);
      if (Number.isFinite(n) && n > 0) pid = n;
    }

    let status = "stopped";
    if (pid && await isPidAlive(pid)) status = "running";

    out.push({ ...meta, status, pid });
  }

  out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return out;
}

async function ensureClawSetup(meta: ClawMeta): Promise<void> {
  // Create a minimal local-mode config under this claw's OPENCLAW_HOME.
  // This avoids "Missing config" failures.
  const cmd = new Deno.Command("openclaw", {
    args: [
      "onboard",
      "--accept-risk",
      "--non-interactive",
      "--mode",
      "local",
      "--no-install-daemon",
      "--skip-daemon",
      "--skip-health",
      "--skip-ui",
      "--skip-skills",
      "--skip-channels",
      "--workspace",
      join(CLAWS_DIR, meta.id, "workspace"),
      "--gateway-bind",
      "loopback",
      "--gateway-port",
      String(meta.port),
    ],
    env: {
      ...Deno.env.toObject(),
      OPENCLAW_HOME: meta.openclawHome,
    },
    stdout: "piped",
    stderr: "piped",
  });

  const out = await cmd.output();
  if (!out.success) {
    const stderr = new TextDecoder().decode(out.stderr);
    const stdout = new TextDecoder().decode(out.stdout);
    throw new Error(`openclaw setup failed (code ${out.code}): ${stderr || stdout}`);
  }
}

async function spawnClaw(meta: ClawMeta): Promise<number> {
  const clawDir = join(CLAWS_DIR, meta.id);
  await ensureDir(clawDir);

  // Ensure config exists
  await ensureClawSetup(meta);

  const stdoutPath = join(clawDir, "stdout.log");
  const stderrPath = join(clawDir, "stderr.log");

  const stdoutFile = await Deno.open(stdoutPath, { create: true, append: true, write: true });
  const stderrFile = await Deno.open(stderrPath, { create: true, append: true, write: true });

  // IMPORTANT: isolate per claw via OPENCLAW_HOME.
  // We use `gateway run` (foreground) but we spawn it from the dashboard.
  const cmd = new Deno.Command("openclaw", {
    // NOTE: gateway-level flags must come BEFORE the subcommand.
    args: [
      "gateway",
      "--dev",
      "--bind",
      "loopback",
      "--port",
      String(meta.port),
      "--force",
      "run",
    ],
    env: {
      ...Deno.env.toObject(),
      OPENCLAW_HOME: meta.openclawHome,
      // Optional: if anything uses these
      OPENCLAW_GATEWAY_PORT: String(meta.port),
    },
    stdout: "piped",
    stderr: "piped",
  });

  const child = cmd.spawn();

  // Pipe stdout/stderr to files
  child.stdout.pipeTo(stdoutFile.writable, { preventClose: false }).catch(() => {});
  child.stderr.pipeTo(stderrFile.writable, { preventClose: false }).catch(() => {});

  // Persist pid
  await Deno.writeTextFile(join(clawDir, "pid"), String(child.pid));

  // Detach: we intentionally don't await child.status here.
  return child.pid;
}

async function stopClaw(id: string): Promise<void> {
  const pidPath = join(CLAWS_DIR, id, "pid");
  if (!await fileExists(pidPath)) return;
  const pidTxt = (await Deno.readTextFile(pidPath)).trim();
  const pid = Number(pidTxt);
  if (!Number.isFinite(pid) || pid <= 0) return;

  // Try graceful first
  try { Deno.kill(pid, "SIGINT"); } catch {}

  // Give it a moment
  await new Promise((r) => setTimeout(r, 800));

  if (await isPidAlive(pid)) {
    try { Deno.kill(pid, "SIGTERM"); } catch {}
    await new Promise((r) => setTimeout(r, 800));
  }

  if (await isPidAlive(pid)) {
    try { Deno.kill(pid, "SIGKILL"); } catch {}
  }
}

function htmlPage(): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>HostedClaws (local)</title>
  <style>
    :root { color-scheme: light dark; }

    :root {
      --nav-h: 52px;

      --bg: #ffffff;
      --fg: #111111;
      --muted: #666666;
      --panel: #ffffff;
      --panel2: #f7f7f7;
      --border: #dddddd;
      --codebg: #f6f6f6;
      --btnbg: #f3f3f3;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b1020;
        --fg: #e8e8e8;
        --muted: #a8a8a8;
        --panel: rgba(255,255,255,0.06);
        --panel2: rgba(255,255,255,0.08);
        --border: rgba(255,255,255,0.12);
        --codebg: rgba(255,255,255,0.10);
        --btnbg: rgba(255,255,255,0.10);
      }
    }

    html[data-theme="light"] {
      --bg: #ffffff;
      --fg: #111111;
      --muted: #666666;
      --panel: #ffffff;
      --panel2: #f7f7f7;
      --border: #dddddd;
      --codebg: #f6f6f6;
      --btnbg: #f3f3f3;
    }
    html[data-theme="dark"] {
      --bg: #0b1020;
      --fg: #e8e8e8;
      --muted: #a8a8a8;
      --panel: rgba(255,255,255,0.06);
      --panel2: rgba(255,255,255,0.08);
      --border: rgba(255,255,255,0.12);
      --codebg: rgba(255,255,255,0.10);
      --btnbg: rgba(255,255,255,0.10);
    }

    html, body { height: 100%; }
    body {
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto;
      margin: 0;
      background: var(--bg);
      color: var(--fg);
    }

    a { color: inherit; }

    .navbar {
      position: fixed; top: 0; left: 0; right: 0;
      height: var(--nav-h);
      display: flex; align-items: center; justify-content: space-between;
      gap: 12px;
      padding: 0 12px;
      border-bottom: 1px solid var(--border);
      background: var(--panel);
      z-index: 10;
      box-sizing: border-box;
    }

    .nav-left { display:flex; align-items:center; gap:10px; min-width: 0; }
    .title { font-weight: 800; }
    .nav-actions { display:flex; align-items:center; gap:8px; }

    .iconbtn { width: 40px; height: 36px; padding: 0; display:inline-flex; align-items:center; justify-content:center; font-size: 16px; }

    input, button {
      font-size: 14px;
      padding: 8px;
      color: var(--fg);
      background: var(--panel2);
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    input { background: transparent; }

    .container {
      padding: calc(var(--nav-h) + 14px) 12px 18px 12px;
      box-sizing: border-box;
    }

    table { border-collapse: collapse; width: 100%; margin-top: 12px; }
    th, td { border: 1px solid var(--border); padding: 8px; vertical-align: top; }
    th { background: var(--panel2); text-align: left; }
    code { background: var(--codebg); padding: 2px 4px; border-radius: 6px; }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .muted { color: var(--muted); }
  </style>
<script>
(function(){
  try {
    var t = localStorage.getItem('hc_theme') || 'system';
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
    else document.documentElement.removeAttribute('data-theme');
  } catch (e) {}
})();
</script>
</head>
<body>
  <div class="navbar">
    <div class="nav-left">
      <div class="title">HostedClaws</div>
      <div class="muted">local-only</div>
    </div>
    <div class="nav-actions">
      <button id="themeBtn" class="iconbtn" title="Theme" aria-label="Theme">💡</button>
    </div>
  </div>

  <div class="container">
    <div class="row">
      <input id="name" placeholder="claw name (optional)" />
      <button id="createBtn">Create</button>
      <span class="muted">bind 127.0.0.1 · ports ${PORT_START}–${PORT_END}</span>
    </div>

    <table>
      <thead>
        <tr>
          <th>id</th>
          <th>name</th>
          <th>status</th>
          <th>port</th>
          <th>open</th>
          <th>actions</th>
          <th>logs</th>
        </tr>
      </thead>
      <tbody id="tbody"></tbody>
    </table>

<script>
function api(path, opts) {
  opts = opts || {};
  var headers = opts.headers || {};
  headers['content-type'] = 'application/json';
  var fetchOpts = { method: opts.method || 'GET', headers: headers };
  if (opts.body) fetchOpts.body = opts.body;
  return fetch(path, fetchOpts).then(function(res){
    if (!res.ok) return res.text().then(function(t){ throw new Error(t); });
    var ct = res.headers.get('content-type') || '';
    if (ct.indexOf('application/json') !== -1) return res.json();
    return res.text();
  });
}

function esc(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;'); }

function td(html){ var el=document.createElement('td'); if (html!=null) el.innerHTML=html; return el; }

function mkBtn(label, fn){ var b=document.createElement('button'); b.textContent=label; b.onclick=fn; return b; }

function refresh(){
  return api('/api/claws').then(function(claws){
    var tbody=document.getElementById('tbody');
    tbody.innerHTML='';
    for (var i=0;i<claws.length;i++){
      var c=claws[i];
      var tr=document.createElement('tr');
      tr.appendChild(td('<code>'+esc(c.id)+'</code>'));
      tr.appendChild(td(esc(c.name||'')));
      tr.appendChild(td(esc(c.status||'')));
      var url = (c.port) ? ('http://127.0.0.1:'+c.port) : '';
      tr.appendChild(td(esc(c.port || '')));
      tr.appendChild(td('<a href="/claws/'+encodeURIComponent(c.id)+'">open</a>'));

      var actions=document.createElement('td');
      actions.appendChild(mkBtn('start', (function(id){ return function(){ act(id,'start'); }; })(c.id)));
      actions.appendChild(document.createTextNode(' '));
      actions.appendChild(mkBtn('stop', (function(id){ return function(){ act(id,'stop'); }; })(c.id)));
      actions.appendChild(document.createTextNode(' '));
      actions.appendChild(mkBtn('restart', (function(id){ return function(){ act(id,'restart'); }; })(c.id)));
      actions.appendChild(document.createTextNode(' '));
      actions.appendChild(mkBtn('delete', (function(id){ return function(){ delClaw(id); }; })(c.id)));
      tr.appendChild(actions);

      var logs=document.createElement('td');
      logs.appendChild(mkBtn('tail', (function(id){ return function(){ showLogs(id); }; })(c.id)));
      tr.appendChild(logs);

      tbody.appendChild(tr);
    }
  }).catch(function(err){
    console.error(err);
  });
}

function createClaw(){
  var name=document.getElementById('name').value;
  return api('/api/claws', { method:'POST', body: JSON.stringify({ name: name }) })
    .then(function(){ document.getElementById('name').value=''; return refresh(); })
    .catch(function(err){ alert('Create failed: ' + (err && err.message ? err.message : err)); throw err; });
}

function act(id, action){
  return api('/api/claws/'+id+'/'+action, { method:'POST' }).then(refresh).catch(function(err){
    alert('Action failed: ' + (err && err.message ? err.message : err));
    throw err;
  });
}

function showLogs(id){
  return api('/api/claws/'+id+'/logs').then(function(text){
    var w=window.open('', '_blank');
    w.document.write('<pre>'+esc(text)+'</pre>');
  });
}

function delClaw(id){
  if (!confirm('Delete ' + id + '?')) return;
  return api('/api/claws/'+id, { method:'DELETE' }).then(refresh).catch(function(err){
    alert('Delete failed: ' + (err && err.message ? err.message : err));
  });
}

function getTheme(){
  try { return localStorage.getItem('hc_theme') || 'system'; } catch (e) { return 'system'; }
}
function applyTheme(t){
  try { localStorage.setItem('hc_theme', t); } catch (e) {}
  if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  else document.documentElement.removeAttribute('data-theme');
}
function themeIcon(t){
  if (t === 'dark') return '☾';
  if (t === 'light') return '☀';
  return '💡';
}

var themeBtn = document.getElementById('themeBtn');
if (themeBtn) {
  themeBtn.textContent = themeIcon(getTheme());
  themeBtn.onclick = function(){
    var cur = getTheme();
    var next = (cur === 'system') ? 'dark' : (cur === 'dark' ? 'light' : 'system');
    applyTheme(next);
    themeBtn.textContent = themeIcon(next);
  };
}

document.getElementById('createBtn').onclick = createClaw;
refresh();
setInterval(refresh, 5000);
</script>
</div>
</body>
</html>`;
}

async function tailFile(path: string, maxBytes = 64_000): Promise<string> {
  try {
    const st = await Deno.stat(path);
    const size = st.size;
    const start = Math.max(0, size - maxBytes);
    const f = await Deno.open(path, { read: true });
    try {
      if (start > 0) await f.seek(start, Deno.SeekMode.Start);
      const buf = new Uint8Array(Math.min(maxBytes, size));
      const n = await f.read(buf);
      const slice = (n === null) ? new Uint8Array() : buf.subarray(0, n);
      return new TextDecoder().decode(slice);
    } finally {
      f.close();
    }
  } catch {
    return "";
  }
}

function chatFilePath(id: string, sessionId: string) {
  return join(CLAWS_DIR, id, "chats", `${sessionId}.jsonl`);
}

async function appendChatLine(id: string, sessionId: string, line: ChatLine) {
  const p = chatFilePath(id, sessionId);
  await ensureDir(join(CLAWS_DIR, id, "chats"));
  await Deno.writeTextFile(p, JSON.stringify(line) + "\n", { append: true, create: true });
}

async function readChatTail(id: string, sessionId: string, maxBytes = 200_000): Promise<ChatLine[]> {
  const p = chatFilePath(id, sessionId);
  const raw = await tailFile(p, maxBytes);
  if (!raw.trim()) return [];
  const lines = raw.split("\n").filter(Boolean);
  const out: ChatLine[] = [];
  for (const l of lines) {
    try {
      const obj = JSON.parse(l);
      if (obj && (obj.role === "user" || obj.role === "assistant") && typeof obj.text === "string") {
        out.push({ ts: String(obj.ts || ""), role: obj.role, text: obj.text });
      }
    } catch {
      // ignore
    }
  }
  return out;
}

async function runOpenClawAgent(openclawHome: string, sessionId: string, message: string): Promise<unknown> {
  const cmd = new Deno.Command("openclaw", {
    args: ["agent", "--session-id", sessionId, "--message", message, "--json"],
    env: {
      ...Deno.env.toObject(),
      OPENCLAW_HOME: openclawHome,
    },
    stdout: "piped",
    stderr: "piped",
  });
  const out = await cmd.output();
  const stdout = new TextDecoder().decode(out.stdout);
  const stderr = new TextDecoder().decode(out.stderr);
  if (!out.success) {
    throw new Error(`openclaw agent failed (code ${out.code}): ${stderr || stdout}`);
  }
  try {
    return JSON.parse(stdout);
  } catch {
    // Sometimes CLIs print extra lines; fall back to raw.
    return { raw: stdout, stderr };
  }
}

function clawDetailPage(id: string, meta: ClawMeta | null): string {
  const name = meta?.name ?? id;
  const port = meta?.port ?? 0;
  const dashboardOrigin = `http://127.0.0.1:${DASHBOARD_PORT}`;
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>Claw ${id}</title>
  <style>
    :root { color-scheme: light dark; }

    :root {
      --nav-h: 52px;
      --composer-h: 64px;

      /* light defaults */
      --bg: #ffffff;
      --fg: #111111;
      --muted: #666666;
      --border: #e5e5e5;
      --panel: #ffffff;
      --panel2: #f7f7f7;
      --sendbg: #f7f7f7;

      --chatbg: #f3f4f6;
      --bubble-user: #1f2a44;
      --bubble-assistant: #ffffff;
      --bubble-border: rgba(0,0,0,0.08);
      --bubble-assistant-fg: #111111;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b1020;
        --fg: #e8e8e8;
        --muted: #a8a8a8;
        --border: rgba(255,255,255,0.12);
        --panel: rgba(255,255,255,0.06);
        --panel2: rgba(255,255,255,0.08);
        --sendbg: rgba(255,255,255,0.10);

        --chatbg: #0b1020;
        --bubble-user: #1f2a44;
        --bubble-assistant: rgba(255,255,255,0.06);
        --bubble-border: rgba(255,255,255,0.10);
        --bubble-assistant-fg: #e8e8e8;
      }
    }

    /* Manual override */
    html[data-theme="light"] {
      --bg: #ffffff;
      --fg: #111111;
      --muted: #666666;
      --border: #e5e5e5;
      --panel: #ffffff;
      --panel2: #f7f7f7;
      --sendbg: #f7f7f7;
      --chatbg: #f3f4f6;
      --bubble-user: #1f2a44;
      --bubble-assistant: #ffffff;
      --bubble-border: rgba(0,0,0,0.08);
      --bubble-assistant-fg: #111111;
    }
    html[data-theme="dark"] {
      --bg: #0b1020;
      --fg: #e8e8e8;
      --muted: #a8a8a8;
      --border: rgba(255,255,255,0.12);
      --panel: rgba(255,255,255,0.06);
      --panel2: rgba(255,255,255,0.08);
      --sendbg: rgba(255,255,255,0.10);
      --chatbg: #0b1020;
      --bubble-user: #1f2a44;
      --bubble-assistant: rgba(255,255,255,0.06);
      --bubble-border: rgba(255,255,255,0.10);
      --bubble-assistant-fg: #e8e8e8;
    }

    html, body { height: 100%; }
    body {
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto;
      margin: 0;
      background: var(--bg);
      color: var(--fg);
    }

    a { color: inherit; }
    button {
      font-size: 14px;
      padding: 8px 10px;
      color: var(--fg);
      background: var(--panel2);
      border: 1px solid var(--border);
      border-radius: 10px;
    }

    .navbar {
      position: fixed; top: 0; left: 0; right: 0;
      height: var(--nav-h);
      display: flex; align-items: center; justify-content: space-between;
      gap: 12px;
      padding: 0 12px;
      border-bottom: 1px solid var(--border);
      background: var(--panel);
      z-index: 10;
    }

    .nav-left { display:flex; align-items:center; gap:10px; min-width: 0; }
    .title { font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 55vw; }
    .muted { color: var(--muted); font-size: 12px; }

    .nav-actions { display:flex; align-items:center; gap:8px; }
    .iconbtn { width: 40px; height: 36px; padding: 0; display:inline-flex; align-items:center; justify-content:center; font-size: 16px; }

    .main {
      height: 100%;
      padding-top: var(--nav-h);
      padding-bottom: var(--composer-h);
      box-sizing: border-box;
      display: flex;
    }

    .transcript {
      flex: 1;
      overflow: auto;
      padding: 14px 12px;
      background: var(--chatbg);
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .msgrow {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      max-width: 980px;
    }

    .msgrow.user { align-self: flex-end; justify-content: flex-end; }
    .msgrow.assistant { align-self: flex-start; justify-content: flex-start; }

    .avatar {
      width: 22px;
      height: 22px;
      line-height: 22px;
      text-align: center;
      font-size: 18px;
      user-select: none;
      flex: 0 0 22px;
      margin-top: 4px;
    }

    .msg {
      max-width: 900px;
      padding: 10px 12px;
      border-radius: 12px;
      line-height: 1.35;
      white-space: pre-wrap;
      word-wrap: break-word;
      font-size: 14px;
    }

    .msg.user {
      background: var(--bubble-user);
      color: #e8e8e8;
      border: 1px solid var(--bubble-border);
    }

    .msg.assistant {
      background: var(--bubble-assistant);
      color: var(--bubble-assistant-fg);
      border: 1px solid var(--bubble-border);
    }

    .msg.thinking {
      opacity: 0.85;
      color: var(--muted);
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }

    .composer {
      position: fixed; left: 0; right: 0; bottom: 0;
      height: var(--composer-h);
      display: flex; align-items: center; gap: 8px;
      padding: 10px 12px;
      border-top: 1px solid var(--border);
      background: var(--panel);
      z-index: 10;
      box-sizing: border-box;
    }

    .input {
      flex: 1;
      height: 44px;
      padding: 10px 12px;
      font-size: 14px;
      color: var(--fg);
      background: transparent;
      border: 1px solid var(--border);
      border-radius: 10px;
      outline: none;
    }

    .send {
      height: 44px;
      min-width: 44px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--sendbg);
      color: var(--fg);
      cursor: pointer;
    }

    .send[disabled] { opacity: 0.6; cursor: not-allowed; }

    .spinner { width: 14px; height: 14px; border: 2px solid #cfcfcf; border-top-color: #333; border-radius: 50%; display: inline-block; animation: spin 0.8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
  </style>
<script>
(function(){
  try {
    var t = localStorage.getItem('hc_theme') || 'system';
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
    else document.documentElement.removeAttribute('data-theme');
  } catch (e) {}
})();
</script>
</head>
<body>
  <div class="navbar">
    <div class="nav-left">
      <a href="/" title="Back">←</a>
      <div>
        <div class="title">${name}</div>
        <div class="muted">${id} · port ${port || "?"}</div>
      </div>
    </div>
    <div class="nav-actions">
      <button id="startBtn" title="Start">Start</button>
      <button id="stopBtn" title="Stop">Stop</button>
      <button id="restartBtn" title="Restart">Restart</button>
      <button id="logsBtn" title="Tail logs">Logs</button>
      <button id="themeBtn" class="iconbtn" title="Theme" aria-label="Theme">☾</button>
    </div>
  </div>

  <div class="main">
    <div id="out" class="transcript" aria-label="transcript"></div>
  </div>

  <div class="composer">
    <input id="msg" class="input" placeholder="Message…" autocomplete="off" />
    <button id="sendBtn" class="send" title="Send">➤</button>
  </div>

<script>
function api(path, opts) {
  opts = opts || {};
  var method = opts.method || 'GET';
  var body = (opts.body != null) ? opts.body : null;
  var url = path;
  if (path && path.charAt(0) === '/') url = API_ORIGIN + path;

  // Prefer fetch when available.
  if (typeof fetch === 'function') {
    var headers = opts.headers || {};
    if (body != null) headers['content-type'] = 'application/json';
    var fetchOpts = { method: method, headers: headers };
    if (body != null) fetchOpts.body = body;
    return fetch(url, fetchOpts).then(function(res){
      if (!res.ok) return res.text().then(function(t){ throw new Error(t); });
      var ct = res.headers.get('content-type') || '';
      if (ct.indexOf('application/json') !== -1) return res.json();
      return res.text();
    });
  }

  // Fallback for older webviews.
  return new Promise(function(resolve, reject){
    try {
      var xhr = new XMLHttpRequest();
      xhr.open(method, url, true);
      if (body != null) xhr.setRequestHeader('content-type', 'application/json');
      xhr.onreadystatechange = function(){
        if (xhr.readyState !== 4) return;
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error(xhr.responseText || ('HTTP ' + xhr.status)));
          return;
        }
        var ct = xhr.getResponseHeader('content-type') || '';
        if (ct.indexOf('application/json') !== -1) {
          try { resolve(JSON.parse(xhr.responseText)); } catch (e) { reject(e); }
          return;
        }
        resolve(xhr.responseText);
      };
      xhr.send(body);
    } catch (e) {
      reject(e);
    }
  });
}

function esc(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;'); }

function scrollToBottom(){
  var out = document.getElementById('out');
  if (!out) return;
  out.scrollTop = out.scrollHeight;
}

function addMsg(role, text){
  var out = document.getElementById('out');
  if (!out) return null;

  var row = document.createElement('div');
  row.className = 'msgrow ' + (role === 'user' ? 'user' : 'assistant');

  var isUser = (role === 'user');

  if (!isUser) {
    var avL = document.createElement('div');
    avL.className = 'avatar';
    avL.textContent = '🦞';
    row.appendChild(avL);
  }

  var bubble = document.createElement('div');
  bubble.className = 'msg ' + (isUser ? 'user' : 'assistant');
  bubble.textContent = text;
  row.appendChild(bubble);

  if (isUser) {
    var avR = document.createElement('div');
    avR.className = 'avatar';
    avR.textContent = '🧑‍💻';
    row.appendChild(avR);
  }

  out.appendChild(row);
  scrollToBottom();
  return bubble;
}

function addThinking(){
  removeThinking();
  var out = document.getElementById('out');
  if (!out) return;
  var div = document.createElement('div');
  div.id = 'thinkingRow';
  div.className = 'msg assistant thinking';

  var sp = document.createElement('span');
  sp.className = 'spinner';

  var t = document.createElement('span');
  t.textContent = 'thinking…';

  div.appendChild(sp);
  div.appendChild(t);
  out.appendChild(div);
  scrollToBottom();
}

function removeThinking(){
  var el = document.getElementById('thinkingRow');
  if (el && el.parentNode) el.parentNode.removeChild(el);
}

function setBusy(on){
  var sendBtn = document.getElementById('sendBtn');
  if (sendBtn) sendBtn.disabled = !!on;
}

function appendError(text){
  addMsg('assistant', '[error] ' + text);
}

var clawId = ${JSON.stringify(id)};
var API_ORIGIN = ${JSON.stringify(dashboardOrigin)};

function loadHistory(){
  api('/api/claws/' + clawId + '/history').then(function(rows){
    if (!rows || !rows.length) return;
    for (var i=0;i<rows.length;i++){
      var r=rows[i];
      if (r && r.role && r.text != null) addMsg(r.role, r.text);
    }
  }).catch(function(err){
    // ignore history errors
    console.log(err);
  });
}

window.onerror = function(msg, src, line, col, err){
  appendError('[js error] ' + msg + ' @' + line + ':' + col);
};

function sendMessage(){
  var input = document.getElementById('msg');
  var msg = input ? input.value : '';
  if (!msg || !msg.trim) { appendError('missing input'); return; }
  if (!msg.trim()) return;

  setBusy(true);
  if (input) input.value = '';

  addMsg('user', msg);
  addThinking();

  api('/api/claws/' + clawId + '/chat', { method:'POST', body: JSON.stringify({ message: msg }) })
    .then(function(resp){
      removeThinking();
      if (resp && resp.reply) {
        addMsg('assistant', resp.reply);
      } else {
        addMsg('assistant', JSON.stringify(resp));
      }
    })
    .catch(function(err){
      removeThinking();
      appendError(err && err.message ? err.message : String(err));
    })
    .then(function(){
      setBusy(false);
      if (input) input.focus();
    });
}

loadHistory();

document.getElementById('sendBtn').onclick = sendMessage;
var inputEl = document.getElementById('msg');
if (inputEl) {
  inputEl.addEventListener('keydown', function(e){
    // Enter sends; Shift+Enter ignored (single-line input anyway)
    if (e.key === 'Enter') {
      e.preventDefault();
      sendMessage();
    }
  });
}

document.getElementById('startBtn').onclick = function(){ api('/api/claws/' + clawId + '/start', { method:'POST' }).catch(function(e){ alert(e.message||e); }); };
document.getElementById('stopBtn').onclick = function(){ api('/api/claws/' + clawId + '/stop', { method:'POST' }).catch(function(e){ alert(e.message||e); }); };
document.getElementById('restartBtn').onclick = function(){ api('/api/claws/' + clawId + '/restart', { method:'POST' }).catch(function(e){ alert(e.message||e); }); };
document.getElementById('logsBtn').onclick = function(){
  api('/api/claws/' + clawId + '/logs').then(function(text){
    var w=window.open('', '_blank');
    w.document.write('<pre>'+esc(text)+'</pre>');
  });
};

function getTheme(){
  try { return localStorage.getItem('hc_theme') || 'system'; } catch (e) { return 'system'; }
}
function applyTheme(t){
  try { localStorage.setItem('hc_theme', t); } catch (e) {}
  if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  else document.documentElement.removeAttribute('data-theme');
}
function themeIcon(t){
  // system: lightbulb, dark: moon, light: sun
  if (t === 'dark') return '☾';
  if (t === 'light') return '☀';
  return '💡';
}

// Theme toggle cycles: system -> dark -> light -> system
var themeBtn = document.getElementById('themeBtn');
if (themeBtn) {
  // set initial icon
  themeBtn.textContent = themeIcon(getTheme());

  themeBtn.onclick = function(){
    var cur = getTheme();
    var next = (cur === 'system') ? 'dark' : (cur === 'dark' ? 'light' : 'system');
    applyTheme(next);
    themeBtn.textContent = themeIcon(next);
  };
}
</script>
</body>
</html>`;
}

function withCors(headers: Headers, req: Request) {
  // Local-only MVP: allow any origin so the detail page can still call the API
  // even if opened from a different port.
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-methods", "GET,POST,DELETE,OPTIONS");
  headers.set("access-control-allow-headers", "content-type");
  return headers;
}

async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);

  // Preflight
  if (req.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
    const h = withCors(new Headers(), req);
    // 204 responses must not include a body
    return new Response(null, { status: 204, headers: h });
  }

  // Helper to ensure *all* API responses (including errors) carry CORS headers.
  function finalize(res: Response): Response {
    if (!url.pathname.startsWith("/api/")) return res;
    const h = new Headers(res.headers);
    withCors(h, req);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  }

  try {

  if (req.method === "GET" && url.pathname === "/") {
    return new Response(htmlPage(), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/api/claws") {
    const claws = await listClaws();
    return finalize(Response.json(claws));
  }

  const clawPageMatch = url.pathname.match(/^\/claws\/([^/]+)$/);
  if (req.method === "GET" && clawPageMatch) {
    const id = clawPageMatch[1];
    const meta = await readJson<ClawMeta>(join(CLAWS_DIR, id, "meta.json"));
    return new Response(clawDetailPage(id, meta), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  if (req.method === "POST" && url.pathname === "/api/claws") {
    const body = await req.json().catch(() => ({}));
    const name = String(body?.name ?? "").slice(0, 80);
    const id = randId();
    const port = await allocatePort();

    const clawDir = join(CLAWS_DIR, id);
    const openclawHome = join(clawDir, "openclaw_home");

    await ensureDir(join(clawDir, "workspace"));
    await ensureDir(openclawHome);

    const meta: ClawMeta = {
      id,
      name: name || id,
      port,
      createdAt: new Date().toISOString(),
      openclawHome,
    };

    await writeJson(join(clawDir, "meta.json"), meta);

    const pid = await spawnClaw(meta);

    return finalize(Response.json({ ...meta, pid }));
  }

  const m = url.pathname.match(/^\/api\/claws\/([^/]+)\/(start|stop|restart)$/);
  if (req.method === "POST" && m) {
    const id = m[1];
    const action = m[2];

    const meta = await readJson<ClawMeta>(join(CLAWS_DIR, id, "meta.json"));
    if (!meta) return finalize(new Response("not found", { status: 404 }));

    if (action === "stop") {
      await stopClaw(id);
      return finalize(Response.json({ ok: true }));
    }

    if (action === "start") {
      await spawnClaw(meta);
      return finalize(Response.json({ ok: true }));
    }

    if (action === "restart") {
      await stopClaw(id);
      await spawnClaw(meta);
      return finalize(Response.json({ ok: true }));
    }
  }

  const historyMatch = url.pathname.match(/^\/api\/claws\/([^/]+)\/history$/);
  if (req.method === "GET" && historyMatch) {
    const id = historyMatch[1];
    const sessionId = `web_${id}`;
    const rows = await readChatTail(id, sessionId);
    return finalize(Response.json(rows));
  }

  const chatMatch = url.pathname.match(/^\/api\/claws\/([^/]+)\/chat$/);
  if (req.method === "POST" && chatMatch) {
    const id = chatMatch[1];
    const meta = await readJson<ClawMeta>(join(CLAWS_DIR, id, "meta.json"));
    if (!meta) return finalize(new Response("not found", { status: 404 }));

    const body = await req.json().catch(() => ({}));
    const message = String(body?.message ?? "").trim();
    if (!message) return finalize(new Response("missing message", { status: 400 }));

    const sessionId = `web_${id}`;

    // persist user line
    await appendChatLine(id, sessionId, { ts: new Date().toISOString(), role: "user", text: message });

    // Ensure claw is running (best-effort)
    try {
      await spawnClaw(meta);
    } catch {
      // ignore if already running or spawn fails; agent call will surface errors
    }

    const result = await runOpenClawAgent(meta.openclawHome, sessionId, message);

    // Best-effort extraction of a human reply string.
    const r: any = result as any;
    const reply =
      r?.reply ??
      r?.message ??
      r?.text ??
      r?.output ??
      r?.result?.payloads?.[0]?.text ??
      null;

    if (typeof reply === "string" && reply.length) {
      await appendChatLine(id, sessionId, { ts: new Date().toISOString(), role: "assistant", text: reply });
    }

    return finalize(Response.json({ ok: true, reply, result }));
  }

  const delMatch = url.pathname.match(/^\/api\/claws\/([^/]+)$/);
  if (req.method === "DELETE" && delMatch) {
    const id = delMatch[1];
    const clawDir = join(CLAWS_DIR, id);

    // stop if running
    await stopClaw(id);

    // delete on disk
    try {
      await Deno.remove(clawDir, { recursive: true });
    } catch {
      // ignore if missing
    }

    return finalize(Response.json({ ok: true }));
  }

  const logsMatch = url.pathname.match(/^\/api\/claws\/([^/]+)\/logs$/);
  if (req.method === "GET" && logsMatch) {
    const id = logsMatch[1];
    const clawDir = join(CLAWS_DIR, id);
    const out = await tailFile(join(clawDir, "stdout.log"));
    const err = await tailFile(join(clawDir, "stderr.log"));
    const text = `# stdout.log\n${out}\n\n# stderr.log\n${err}`;
    return finalize(new Response(text, { headers: { "content-type": "text/plain; charset=utf-8" } }));
  }

  if (req.method === "GET" && url.pathname === "/healthz") {
    return finalize(Response.json({ ok: true }));
  }

  return finalize(new Response("not found", { status: 404 }));

  } catch (err) {
    const msg = (err instanceof Error) ? (err.stack || err.message) : String(err);
    return finalize(new Response(msg, { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } }));
  }
}

await ensureDir(CLAWS_DIR);
console.log(`HostedClaws (Deno) listening on http://127.0.0.1:${DASHBOARD_PORT}`);
console.log(`Data dir: ${BASE_DIR}`);

serve(handler, { hostname: "127.0.0.1", port: DASHBOARD_PORT });
