'use strict';

// Astral Logger GUI server (Windows exe GUI mode, and `node apps/gui/server.js`
// on any desktop). Serves apps/gui/index.html on 127.0.0.1 with a random
// per-launch token and runs the exact same CLI engine (Env/run.js) as a
// child process per request -- the GUI is a front-end, never a second
// logger. The sample itself still runs inside the engine's isolation
// (bubblewrap on Linux, Node permission model on Windows/Termux/Android).

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const MAX_BODY = 6 * 1024 * 1024;
const RUN_TIMEOUT_MS = 190 * 1000;

function slugName(raw, fallback) {
  const base = String(raw || '')
    .replace(/\.(lua|luau|txt)$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${base || fallback}.lua`;
}

function outputNameFor(payload) {
  if (payload.mode === 'file') return slugName(payload.name, 'script');
  if (payload.mode === 'link') {
    try {
      const parts = new URL(payload.url).pathname.split('/').filter(Boolean);
      return slugName(parts[parts.length - 1] || 'link', 'link');
    } catch { return 'link.lua'; }
  }
  const words = String(payload.code || '').match(/[A-Za-z][A-Za-z0-9]*/g) || [];
  return slugName(words.slice(0, 3).join('').toLowerCase(), 'output');
}

// Runs Env/run.js once. `execPath` is the node (or SEA exe) binary to run
// it with; inside the Windows exe that is the exe itself, whose launcher
// recognises a script path argument and runs it as Node would.
function runLogger({ rootDir, execPath, payload, cwd }) {
  return new Promise((resolve) => {
    const runScript = path.join(rootDir, 'Env', 'run.js');
    const name = outputNameFor(payload);
    const outDir = path.join(cwd, 'Outputs');
    const outPath = path.join(outDir, name);
    const args = [runScript];
    // Windows has no bubblewrap: the permission-model boundary (the same
    // one Termux uses) is the isolation there, and the CLI labels it.
    if (process.platform === 'win32') args.push('--termux');

    let tmpFile = null;
    if (payload.mode === 'code') {
      args.push('--code', String(payload.code || ''));
    } else if (payload.mode === 'link') {
      args.push('--link', String(payload.url || ''));
    } else if (payload.mode === 'file') {
      fs.mkdirSync(outDir, { recursive: true });
      tmpFile = path.join(outDir, `.input-${crypto.randomBytes(6).toString('hex')}.lua`);
      fs.writeFileSync(tmpFile, String(payload.content || ''), 'utf8');
      args.push('--file', tmpFile);
    } else {
      resolve({ ok: false, error: 'unknown input mode' });
      return;
    }
    const st = (payload && payload.settings) || {};
    if (typeof st.executor === 'string' && /^[A-Za-z0-9 _-]{1,30}$/.test(st.executor)) args.push('--executor', st.executor);
    const timeout = Math.min(120, Math.max(5, Number(st.timeout) || 45));
    args.push('--timeout', String(timeout));
    if (st.explore) args.push('--explore');
    if (st.exploreCallbacks) args.push('--explore-callbacks');
    args.push(outPath);

    const child = spawn(execPath, args, {
      cwd,
      env: { ...process.env, NO_COLOR: '1' },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, RUN_TIMEOUT_MS);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (tmpFile) fs.rmSync(tmpFile, { force: true });
      resolve({ ok: false, error: `could not start the logger: ${err.message}`, log: stderr });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (tmpFile) fs.rmSync(tmpFile, { force: true });
      const log = (stderr + stdout).trim();
      if (code !== 0 || !fs.existsSync(outPath)) {
        const line = log.split('\n').filter(Boolean).pop() || `logger exited with code ${code}`;
        resolve({ ok: false, error: line.replace(/^\[!\]\s*(ERROR|USAGE ERROR)\s*--\s*/i, ''), log });
        return;
      }
      resolve({
        ok: true,
        name,
        savedTo: path.join('Outputs', name),
        source: fs.readFileSync(outPath, 'utf8'),
        log,
      });
    });
  });
}

function openBrowser(url) {
  if (process.env.ASTRAL_NO_OPEN === '1') return;
  const cmd = process.platform === 'win32' ? 'cmd'
    : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch { /* the URL is printed; the user can open it manually */ }
}

function startGuiServer({ rootDir, execPath = process.execPath, cwd = process.cwd(), port = 0 } = {}) {
  const token = crypto.randomBytes(16).toString('hex');
  // GUI is split into separate HTML/CSS/JS files; serve exactly those
  // four names, nothing else from disk.
  const guiDir = path.join(rootDir, 'apps', 'gui');
  const staticFiles = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/index.html': ['index.html', 'text/html; charset=utf-8'],
    '/style.css': ['style.css', 'text/css; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/fonts.css': ['fonts.css', 'text/css; charset=utf-8'],
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const asset = /^\/(icons\/[a-z0-9-]+\.svg)$/.exec(url.pathname);
    if (req.method === 'GET' && asset) {
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml',
        'Cache-Control': 'no-store',
      });
      res.end(fs.readFileSync(path.join(guiDir, asset[1])));
      return;
    }
    if (req.method === 'GET' && staticFiles[url.pathname]) {
      const [file, type] = staticFiles[url.pathname];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(path.join(guiDir, file)));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/run') {
      if (req.headers['x-astral-token'] !== token) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'bad token' }));
        return;
      }
      const chunks = [];
      let size = 0;
      req.on('data', (d) => {
        size += d.length;
        if (size > MAX_BODY) { req.destroy(); return; }
        chunks.push(d);
      });
      req.on('end', async () => {
        let payload;
        try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid request' }));
          return;
        }
        const result = await runLogger({ rootDir, execPath, payload, cwd });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      });
      return;
    }
    const outDir = path.join(cwd, 'Outputs');
    const safeName = (raw) => {
      const name = path.basename(String(raw || ''));
      return /^[A-Za-z0-9._-]+\.(lua|luau|txt)$/i.test(name) && !name.startsWith('.') ? name : null;
    };
    const json = (obj) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (url.pathname.startsWith('/api/output') && req.headers['x-astral-token'] !== token) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'bad token' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/outputs') {
      let files = [];
      try {
        files = fs.readdirSync(outDir)
          .filter((n) => safeName(n))
          .map((n) => { const st = fs.statSync(path.join(outDir, n)); return { name: n, size: st.size, modified: st.mtimeMs }; })
          .sort((a, b) => b.modified - a.modified);
      } catch { /* no Outputs yet */ }
      json({ ok: true, files });
      return;
    }
    if (url.pathname === '/api/output' && (req.method === 'GET' || req.method === 'DELETE')) {
      const name = safeName(url.searchParams.get('name'));
      if (!name) { json({ ok: false, error: 'bad name' }); return; }
      const file = path.join(outDir, name);
      if (req.method === 'DELETE') { fs.rmSync(file, { force: true }); json({ ok: true }); return; }
      if (!fs.existsSync(file)) { json({ ok: false, error: 'not found' }); return; }
      json({ ok: true, name, source: fs.readFileSync(file, 'utf8') });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const actualPort = server.address().port;
      resolve({ server, token, url: `http://127.0.0.1:${actualPort}/?t=${token}` });
    });
  });
}

if (require.main === module) {
  const rootDir = path.resolve(__dirname, '..', '..');
  startGuiServer({ rootDir }).then(({ url }) => {
    process.stdout.write(`Astral Logger GUI: ${url}\n`);
    openBrowser(url);
  });
}

module.exports = { startGuiServer, runLogger, openBrowser, outputNameFor };
