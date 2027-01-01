'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');
const { instrumentNameCalls } = require('./luau-name-logger');
// Optional like the loop guard: a stripped image without the module still
// dumps, with closure introspection answering its labelled empty result.
function loadClosureInstrument() {
  try { return require('./closure-instrument'); }
  catch { return {instrumentClosures: (source) => ({source, instrumented: 0, functions: 0, skipped: 0, reason: 'unavailable'})}; }
}
const fs = require('node:fs');
const { luaLongString } = require('./callback-sources');
const {loadProfile} = require('./profiles');
const {resolveExecutorCandidates, wantsClientIdentity, wantsDecodeSurface, wantsExecutorApiSurface, MAX_AUTO_ATTEMPTS} = require('./executor-profile');
const {diagnoseRuntimeError} = require('./error-diagnosis');
const {scrubLoggerResult} = require('./credential-scrub');
// Optional like the loop guard: a stripped image without the planner
// still dumps, just without auto-repair reruns.
function loadErrorRepair() {
  try { return require('./error-repair'); }
  catch { return null; }
}
// Optional like the loop guard: a stripped image without the module still
// dumps the trace, just without the reconstructed pseudo-source beside it.
function loadLuaJITLogger() {
  try { return require('./luajit-logger'); }
  catch { return null; }
}
function loadTraceReconstruct() {
  try { return require('./trace-reconstruct'); }
  catch { return {reconstructTrace: () => ({ok: false, source: null, stats: {reason: 'unavailable'}})}; }
}

// Optional: a stripped image without the guard module still dumps, but a
// non-yielding target is then only stopped by the wall clock.
function loadLoopGuard() {
  try { return require('./loop-guard'); }
  catch { return {instrumentLoops: (source) => ({source, instrumented: false, loops: 0, skipped: 0, reason: 'unavailable'})}; }
}

function findLuau() {
  const search = [__dirname, process.cwd(), path.resolve(__dirname, '..', 'DiscordBot'), '/app'];
  try { return require.resolve('luau-web', { paths: search }); }
  catch (cause) {
    throw Object.assign(new Error('Arena Env Luau runtime (luau-web) is not installed.'), { code: 'DUMPER_UNAVAILABLE', cause });
  }
}

// How many times a run handed source to a loader, and how the run ended. Both come from
// the diagnostics the worker already returns, so nothing is inferred from the text.
function capturesOf(run) {
  try { return Number(JSON.parse(run.diagnostics).captures) || 0; } catch { return 0; }
}
function evidenceOf(run) {
  try {
    const d = JSON.parse(run.diagnostics);
    return {dynamic: Number(d.dynamicSourceCaptures) || 0, remote: Number(d.remoteLoadAttempts) || 0};
  } catch { return {dynamic: 0, remote: 0}; }
}
function statusOf(run) {
  try { return String(JSON.parse(run.diagnostics).status || ''); } catch { return ''; }
}

// OS isolation for the Luau child. Modes via host env
// ARENA_ENV_OS_SANDBOX only; a sample cannot read or set host env, so
// it can never weaken its own isolation:
//   required - default: bubblewrap or refuse the job (fail closed, no
//              unsandboxed retry);
//   off      - never isolate (host operator's explicit legacy choice);
//   auto     - isolate whenever bubblewrap actually works on this host,
//              proven by a cached one-time probe, and fall back to the
//              stripped-environment child only when it cannot. Host
//              opt-in only, never the default.
let isolationProbeCache = null;
// Container hosts (Railway, this VM class) refuse mounting a fresh /proc
// inside bubblewrap ("Can't mount proc on /newroot/proc: Operation not
// permitted"), which used to disable the Logger sandbox entirely there:
// auto mode fell back to the weaker stripped-environment child and
// required mode failed every job. An empty tmpfs /proc is the documented
// retry (see DiscordBot/src/process-runner.js): same --unshare-all (no
// network), same read-only binds, same cleared environment -- only the
// child's own process table is hidden instead of mounted, which is
// strictly less exposure. Probe both shapes once and use whichever the
// host allows; if neither works, required mode still fails closed.
// usrmerge hosts (Debian/Railway): /bin, /lib, /lib64 are symlinks into
// /usr; ro-binding the symlink path breaks exec in bubblewrap and used to
// fail this probe, dropping the Logger to an unisolated child.
function systemBinds() {
  const binds = ['--ro-bind-try', '/usr', '/usr'];
  for (const [link, target] of [['/bin', 'usr/bin'], ['/lib', 'usr/lib'], ['/lib64', 'usr/lib64'], ['/sbin', 'usr/sbin']]) {
    let isLink = false;
    try { isLink = fs.lstatSync(link).isSymbolicLink(); } catch { /* absent */ }
    if (isLink) binds.push('--symlink', target, link);
    else binds.push('--ro-bind-try', link, link);
  }
  return binds;
}

function probeIsolation(binary) {
  if (isolationProbeCache && isolationProbeCache.binary === binary) return isolationProbeCache.procMode;
  let procMode = null;
  for (const mode of ['proc', 'tmpfs']) {
    try {
      const { spawnSync } = require('node:child_process');
      const probe = spawnSync(binary, [
        '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
        ...systemBinds(),
        '--tmpfs', '/tmp', ...(mode === 'proc' ? ['--proc', '/proc'] : ['--tmpfs', '/proc']),
        '--dev', '/dev',
        '--', '/usr/bin/true',
      ], { timeout: 5000, stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
      if (probe.status === 0) { procMode = mode; break; }
    } catch { /* try the next shape */ }
  }
  isolationProbeCache = { binary, procMode };
  return procMode;
}

function luauIsolation(runtimePath, env = process.env, termux = false) {
  // Termux mode is an explicit operator choice (the CLI detected Termux
  // or was passed --termux); bubblewrap cannot exist there. The child
  // runs under Node's permission model plus the network guard instead
  // (Env/termux-isolation.js) -- weaker than bubblewrap, stated as such,
  // and still fail-closed: no permission model, no run. A sample cannot
  // select this; it is an option from the host caller only.
  if (termux === true) {
    const { termuxForkOptions } = require('./termux-isolation');
    const readDirs = [__dirname];
    try {
      const realRuntime = fs.realpathSync(runtimePath);
      const parts = realRuntime.split(path.sep);
      const nmIndex = parts.lastIndexOf('node_modules');
      if (nmIndex > 0) readDirs.push(parts.slice(0, nmIndex + 1).join(path.sep) || path.sep);
    } catch { /* termuxForkOptions refuses an empty allowlist */ }
    readDirs.push(
      path.join(__dirname, '..', 'node_modules'),
      path.join(__dirname, '..', '..', 'node_modules'),
      '/app/node_modules',
    );
    return termuxForkOptions({
      readDirs,
      extraExecArgv: ['--max-old-space-size=192', '--wasm-max-mem-pages=4096'],
    });
  }
  const mode = String(env.ARENA_ENV_OS_SANDBOX || 'required').trim().toLowerCase();
  if (mode === 'off' || mode === '0' || mode === 'false') return null;
  const required = mode === 'required';
  if (process.platform !== 'linux') {
    if (required) throw Object.assign(new Error('Luau OS sandbox requires Linux and bubblewrap.'), {code:'DUMPER_SANDBOX_UNAVAILABLE'});
    return null;
  }
  const binary = env.SANDBOX_BWRAP || ['/usr/bin/bwrap', '/usr/local/bin/bwrap'].find(p => fs.existsSync(p));
  if (!binary || !path.isAbsolute(binary) || !fs.existsSync(binary)) {
    if (required) throw Object.assign(new Error('Luau OS sandbox requires an absolute bubblewrap path.'), {code:'DUMPER_SANDBOX_UNAVAILABLE'});
    return null;
  }
  // Module root differs by layout: source checkout keeps DiscordBot/
  // node_modules beside Env/, but the Docker image ships Env at
  // /app/tools/Env with dependencies at /app/node_modules. Hard-coding the
  // checkout path made required mode refuse every Logger job in production
  // (DUMPER_SANDBOX_UNAVAILABLE) even though bubblewrap itself worked.
  // Derive the root from the resolved runtime path first, then try the
  // known layouts; the runtime must live under the chosen root.
  let realRuntime;
  try { realRuntime = fs.realpathSync(runtimePath); } catch {
    if (required) throw Object.assign(new Error('Luau runtime is outside the isolated module directory.'), {code:'DUMPER_SANDBOX_UNAVAILABLE'});
    return null;
  }
  const candidates = [];
  const parts = realRuntime.split(path.sep);
  const nmIndex = parts.lastIndexOf('node_modules');
  if (nmIndex > 0) candidates.push(parts.slice(0, nmIndex + 1).join(path.sep) || path.sep);
  candidates.push(
    path.join(__dirname, '..', 'DiscordBot', 'node_modules'),
    path.join(__dirname, '..', '..', 'node_modules'),
    '/app/node_modules',
  );
  let moduleRoot = null; let realRoot = null;
  for (const candidate of candidates) {
    try {
      const real = fs.realpathSync(candidate);
      if (realRuntime.startsWith(real + path.sep)) { moduleRoot = candidate; realRoot = real; break; }
    } catch { /* try the next layout */ }
  }
  if (!moduleRoot) {
    if (required) throw Object.assign(new Error('Luau runtime is outside the isolated module directory.'), {code:'DUMPER_SANDBOX_UNAVAILABLE'});
    return null;
  }
  const procMode = probeIsolation(binary);
  if (!procMode) {
    if (required) throw Object.assign(new Error('Luau OS sandbox could not start on this host (bubblewrap refused both /proc shapes); no unsandboxed retry was attempted.'), {code:'DUMPER_SANDBOX_UNAVAILABLE'});
    return null;
  }
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    ...systemBinds(),
    '--ro-bind-try','/etc/ld.so.cache','/etc/ld.so.cache',
    '--ro-bind',__dirname,__dirname,
    // Bind the real module root at its own path and, when the layout path
    // is a symlink alias, at that alias too so the child's absolute
    // runtimePath resolves inside the sandbox.
    '--ro-bind',realRoot,realRoot,
    ...(moduleRoot !== realRoot ? ['--ro-bind-try',realRoot,moduleRoot] : []),
    '--tmpfs','/tmp',...(procMode === 'proc' ? ['--proc','/proc'] : ['--tmpfs','/proc']),
    '--dev','/dev','--chdir','/tmp',
    '--setenv','PATH','/usr/bin:/bin','--setenv','LANG','C.UTF-8',
    '--setenv','NODE_CHANNEL_FD','3','--setenv','NODE_CHANNEL_SERIALIZATION_MODE','json',
    '--',process.execPath,'--max-old-space-size=192','--wasm-max-mem-pages=4096'];
  return {execPath:binary, execArgv:args};
}

const WORKER_PROGRESS_STAGES = new Set([
  'Hooking environment',
  'Executing script',
  'Capturing dumped output',
]);


// Live-request guard. The runtime's request() surface is opt-in and no
// production caller enables it today (tools.js builds explicit option
// objects without a liveRequest function, and dumper.js passes options
// through), but dumpLuau used to accept any function a caller handed it
// and forward the sample's method/url/body unchecked: an SSRF/exfil
// channel waiting for a caller to wire a bare fetch into it. The guard
// makes enabling deliberate and bounded:
//   - default disabled: a function alone no longer enables anything;
//     the caller must also pass liveRequests === true and a non-empty
//     liveRequestHosts allowlist (exact host, or *.domain for
//     subdomains only);
//   - https only, port 443 only, no credentials in the URL, no
//     localhost/.local/.internal-style names, no private, loopback,
//     link-local, CGNAT or metadata IP literals;
//   - method allowlist, request body capped, response body capped,
//     total requests per dump capped;
//   - only method/url/body reach the caller's function: sample-supplied
//     headers (credential headers included) are never forwarded.
// Residual limit, stated plainly: this validates the hostname string;
// the caller's fetch must still resolve/pin DNS itself or a rebinding
// host could answer with a private address. No caller fetches today.
const LIVE_REQUEST_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const LIVE_REQUEST_MAX_BODY_BYTES = 256 * 1024;
const LIVE_REQUEST_MAX_RESPONSE_BYTES = 1024 * 1024;
const LIVE_REQUEST_MAX_REQUESTS = 64;

function isPrivateIpLiteral(host) {
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if ([a, b, Number(v4[3]), Number(v4[4])].some((n) => n > 255)) return true;
    return a === 0 || a === 10 || a === 127
      || (a === 169 && b === 254) // link-local incl. cloud metadata
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127) // CGNAT
      || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19))
      || a >= 224; // multicast/reserved
  }
  if (host.includes(':')) {
    const h = host.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === '::1' || h === '::') return true;
    if (/^fe[89ab]/.test(h)) return true; // link-local fe80::/10
    if (/^f[cd]/.test(h)) return true; // unique-local fc00::/7
    const mapped = h.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
    if (mapped) return isPrivateIpLiteral(mapped[1]);
    return true; // any other IP literal must be allowlisted by name, not address
  }
  return false;
}

function liveRequestHostAllowed(host, allowlist) {
  return allowlist.some((entry) => {
    if (typeof entry !== 'string') return false;
    const rule = entry.trim().toLowerCase();
    if (!rule) return false;
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(1); // .domain
      return host.length > suffix.length && host.endsWith(suffix);
    }
    return host === rule;
  });
}

/**
 * Validate one sample-issued request against the caller's allowlist.
 * Returns { ok: true, method, url, body } or { ok: false, reason }.
 * Reasons are shape labels only; the URL/body are never echoed.
 */
function validateLiveRequest(request, allowlist) {
  if (!request || typeof request !== 'object') return { ok: false, reason: 'shape' };
  const method = String(request.method || 'GET').toUpperCase();
  if (!LIVE_REQUEST_METHODS.has(method)) return { ok: false, reason: 'method' };
  const body = typeof request.body === 'string' ? request.body : '';
  if (Buffer.byteLength(body, 'utf8') > LIVE_REQUEST_MAX_BODY_BYTES) {
    return { ok: false, reason: 'body-too-large' };
  }
  let url;
  try { url = new URL(String(request.url || '')); } catch { return { ok: false, reason: 'url' }; }
  if (url.protocol !== 'https:') return { ok: false, reason: 'protocol' };
  if (url.username || url.password) return { ok: false, reason: 'url-credentials' };
  if (url.port && url.port !== '443') return { ok: false, reason: 'port' };
  const host = url.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost')
      || /\.(local|internal|home|lan|intranet|corp)$/.test(host)) {
    return { ok: false, reason: 'host' };
  }
  if (isPrivateIpLiteral(host)) return { ok: false, reason: 'private-address' };
  if (!Array.isArray(allowlist) || !liveRequestHostAllowed(host, allowlist)) {
    return { ok: false, reason: 'not-allowlisted' };
  }
  return { ok: true, method, url: url.toString(), body };
}

/**
 * Wrap a caller-supplied liveRequest function in the guard, or return
 * null when live requests are not deliberately enabled. A refused
 * request answers status 0 (the runtime's failed-request shape); the
 * sample is never told which rule refused it.
 */
function guardLiveRequest(fn, options = {}) {
  if (typeof fn !== 'function') return null;
  if (options.liveRequests !== true) return null;
  const allowlist = options.liveRequestHosts;
  if (!Array.isArray(allowlist) || allowlist.length === 0) return null;
  let used = 0;
  return async (request) => {
    used += 1;
    if (used > LIVE_REQUEST_MAX_REQUESTS) return { status: 0, body: '' };
    const checked = validateLiveRequest(request, allowlist);
    if (!checked.ok) return { status: 0, body: '' };
    const result = await fn({ method: checked.method, url: checked.url, body: checked.body });
    const status = Number(result?.status) || 0;
    let body = typeof result?.body === 'string' ? result.body : String(result?.body || '');
    if (Buffer.byteLength(body, 'utf8') > LIVE_REQUEST_MAX_RESPONSE_BYTES) {
      body = Buffer.from(body, 'utf8').subarray(0, LIVE_REQUEST_MAX_RESPONSE_BYTES).toString('utf8');
    }
    return { status: status >= 100 && status <= 599 ? status : 0, body };
  };
}

function runWorker(source, runtimePath, timeout, scenario, onStage, liveRequest) {
  return new Promise((resolve, reject) => {
    // V8's WASM page cap bounds luau-web's linear memory; a disposable process
    // isolates fatal OOM and is killed at the wall-clock deadline. These caps
    // are defense in depth, not an OS filesystem/network security sandbox.
    const termux = scenario?.termux === true;
    const isolation = luauIsolation(runtimePath, process.env, termux);
    try { onStage?.('Starting sandbox'); } catch { /* progress cannot fail the dump */ }
    const child = fork(path.join(__dirname, 'luau-child.js'), [], {
      ...(isolation || {execArgv: ['--max-old-space-size=192', '--wasm-max-mem-pages=4096']}),
      env: termux
        ? require('./termux-isolation').termuxChildEnv()
        : { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      detached: process.platform !== 'win32',
    });
    let finished = false;
    const timer = setTimeout(() => done(Object.assign(new Error('Arena Env Luau worker timed out; no complete trace is available.'), {code: 'ETIMEDOUT'})), timeout);
    function done(error, value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      if (child.exitCode === null && child.signalCode === null) {
        try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch {}
      }
      if (error) reject(error); else resolve(value);
    }
    child.on('message', async message => {
      if (message?.liveRequest === true) {
        let answer = { status: 0, body: '' };
        try {
          if (typeof liveRequest === 'function') {
            const result = await liveRequest({ method: message.method, url: message.url, body: message.body });
            const rawBody = String(result?.body || '');
            answer = { status: Number(result?.status) || 0,
              body: Buffer.byteLength(rawBody, 'utf8') > LIVE_REQUEST_MAX_RESPONSE_BYTES
                ? Buffer.from(rawBody, 'utf8').subarray(0, LIVE_REQUEST_MAX_RESPONSE_BYTES).toString('utf8')
                : rawBody };
          }
        } catch { /* answered as a failed request; the runtime decides */ }
        if (child.connected) {
          try { child.send({ liveResponse: true, ...answer }); } catch { /* child gone */ }
        }
        return;
      }
      if (message?.progress === true) {
        if (WORKER_PROGRESS_STAGES.has(message.stage)) {
          try { onStage?.(message.stage); } catch { /* progress cannot fail the dump */ }
        }
        return;
      }
      if (!message || message.ok !== true) return done(Object.assign(new Error('Arena Env Luau worker failed.'), {code: message?.code || 'DUMPER_LUAU_FAILED'}));
      done(null, message);
    });
    child.on('error', error => done(Object.assign(new Error('Luau worker could not start.'), {code: isolation ? 'DUMPER_SANDBOX_UNAVAILABLE' : 'DUMPER_LUAU_FAILED', cause: error})));
    child.on('exit', () => { if (!finished) done(Object.assign(new Error(isolation ? 'Luau sandbox failed or exited before producing a trace; no unsandboxed retry was attempted.' : 'Luau worker exited before producing a trace (possibly a resource limit).'), {code: isolation ? 'DUMPER_SANDBOX_UNAVAILABLE' : 'DUMPER_LUAU_FAILED'})); });
    child.send({ source, runtimePath, preludePath: scenario.preludePath || path.join(__dirname, 'luau-runtime.luau'), ...scenario, timeoutMs: timeout }, error => {
      if (error) done(Object.assign(new Error('Unable to send input to Luau worker.'), {code: isolation ? 'DUMPER_SANDBOX_UNAVAILABLE' : 'DUMPER_LUAU_FAILED'}));
    });
  });
}

/**
 * A chunked encrypted loader spends millions of loop iterations before the
 * payload starts: base85 chunks, decoy hashing, a key-schedule hash, and
 * several RC4-like layers over the whole stream. At the default budget the
 * run is cut inside the guard and the trace is empty, which reads as "the
 * file did nothing". When the loader shape is present structurally -- many
 * long encoded chunks plus hash/RC4 signals, never a banner -- the budget
 * scales with the chunk bytes. The runtime now also stops itself at a soft
 * deadline inside the host timeout and grants bounded extra iterations to
 * tasks that cooperatively wait, so a heavier base budget no longer risks
 * turning a clean loop-budget partial into a timeout with no trace: the
 * worst case is a soft-deadline partial with the observations collected.
 * The cap still bounds a non-waiting spin. An explicit caller budget
 * always wins, and a very short timeout keeps the default.
 */
function chunkedLoaderLoopBudget(source, timeoutMs) {
  if (typeof source !== 'string' || timeoutMs < 10000) return null;
  // Level-0 long strings count too: a loader chunked into plain [[...]]
  // blocks is the same shape as one using [==[...]==], and requiring the
  // equals signs missed it entirely. The signal requirement below still
  // keeps ordinary long text from raising the budget on its own.
  // Linear scans, not lazy regexes: a backtracking search for the closing
  // bracket over tens of kilobytes per chunk took seconds on exactly the
  // large-chunk shape this function exists to detect.
  const chunks = [];
  for (let at = source.indexOf('['); at !== -1; at = source.indexOf('[', at + 1)) {
    let level = 0;
    while (source[at + 1 + level] === '=') level++;
    if (source[at + 1 + level] !== '[') continue;
    const bodyStart = at + 2 + level;
    const close = `]${'='.repeat(level)}]`;
    const bodyEnd = source.indexOf(close, bodyStart);
    if (bodyEnd === -1) break;
    if (bodyEnd - bodyStart >= 1000) chunks.push(source.slice(bodyStart, bodyEnd));
    at = bodyEnd + close.length - 1;
  }
  // The same payload also ships as a table of long quoted strings; a
  // quoted chunk cannot contain an unescaped quote or newline, so a
  // thousand-character run inside quotes is encoded data, not prose.
  for (const quote of ['"', "'"]) {
    for (let at = source.indexOf(quote); at !== -1; at = source.indexOf(quote, at + 1)) {
      let end = at + 1;
      while (end < source.length && source[end] !== quote
          && source[end] !== '\\' && source[end] !== '\n') end++;
      if (source[end] === quote && end - at - 1 >= 1000) {
        chunks.push(source.slice(at + 1, end));
        at = end;
      }
    }
  }
  const chunkBytes = chunks.reduce((total, chunk) => total + chunk.length, 0);
  // Many chunks, or a few very large ones: both are the chunked shape.
  // The signal requirement below still keeps long innocent text out.
  if (chunks.length < 8 && !(chunks.length >= 4 && chunkBytes >= 50000)) return null;
  const signals = [
    /0x6A09E667/.test(source) && /0xBB67AE85/.test(source),
    // Bounded identifiers: an unbounded \w+ backtracks quadratically
    // over a long alphanumeric chunk (tens of seconds on a 240 KB
    // few-huge-chunks file), which is exactly the shape detected here.
    /for\s+\w{1,32}\s*=\s*0\s*,\s*255\s+do/.test(source)
      && /\w{1,32}\[\w{1,32}\]\s*,\s*\w{1,32}\[\w{1,32}\]\s*=/.test(source),
    (source.match(/\\\d{1,3}/g) || []).length >= 50
      || (source.match(/\\x[0-9a-fA-F]{2}/g) || []).length >= 50,
    // Dense bit operations / byte reconstruction is the other half of
    // most decrypt loops, whatever hash constants they use.
    (source.match(/bit32\./g) || []).length >= 10
      || (source.match(/string\.(?:char|byte)\s*\(/g) || []).length >= 10,
  ].filter(Boolean).length;
  if (signals < 2) return null;
  // Capped at the worker's current 10M clamp; the adaptive retry below
  // detects that clamp from diagnostics and escalates from the actual
  // budget, so raising the worker clamp later needs no host change.
  return Math.max(2000000, Math.min(10000000, chunkBytes * 24));
}

// --- Host-side adaptive retry and output cleanup ---------------------------
// A finite guard can exhaust the default loop budget (or park its payload
// beyond the default drain window) and end as an empty partial even though
// a larger bounded budget would reach the payload. The host therefore
// re-runs the same sandboxed worker with an escalated budget/window when
// the diagnostics prove a cutoff of that kind, keeps whichever run scored
// best, and records every attempt. Explicit caller budgets always win, the
// caller's wall-clock deadline still bounds the total, and a retry never
// weakens isolation: it is the identical worker with different numbers.
// The runtime itself caps the budget at 50M and stops at a soft deadline
// inside the caller's wall clock, so a larger host cap cannot overrun the
// caller's timeout -- it only stops a finite-but-heavy guard from being
// cut at 10M while most of the deadline sits unused. Escalation steps
// x5 (2M -> 10M -> 50M); the retry loop additionally requires real time
// remaining before the largest step.
const MAX_LOOP_BUDGET = 50000000;
const MAX_DRAIN_WINDOW = 3600;
const MAX_ADAPTIVE_RETRIES = 3;

function parseDiagnostics(run) {
  try { return JSON.parse(run.diagnostics); } catch { return null; }
}

// Evidence first (a captured dynamic layer outweighs any trace length),
// then a clean finish, then trace size. Used only to compare runs of the
// same file under the same identity, never across executor candidates.
function scoreRun(run) {
  const d = parseDiagnostics(run) || {};
  return (Number(d.dynamicSourceCaptures) || 0) * 100000
    + (Number(d.remoteLoadAttempts) || 0) * 10000
    + (d.status === 'completed' ? 1000 : 0)
    - (d.loopCut ? 500 : 0)
    - (d.schedulerLimit ? 250 : 0)
    // Queued-but-unobserved tasks outweigh trace length: a drained run
    // with a short trace observed strictly more of the program than a
    // spammy run that left fifty tasks beyond the window unexecuted.
    - Math.min(Number(d.pendingTasks) || 0, 50) * 20
    + Math.min(Number(run.lines) || 0, 900)
    // Tie-breaks only (each capped below one pending task): a run that
    // explored further before the same cutoff, logged more function
    // entries, or truncated fewer captures observed strictly more.
    + Math.min(Number(d.loopUsed) || 0, MAX_LOOP_BUDGET) / MAX_LOOP_BUDGET * 10
    + Math.min(Number(d.nameLoggerEntries) || 0, 1000) / 1000 * 5
    - Math.min(Number(d.truncatedDynamicSources) || 0, 5);
}

// What escalation, if any, the diagnostics justify. Returns null when the
// run ended for a reason a bigger budget cannot change (runtime error,
// clean completion with nothing queued, output/callback caps).
function escalationFor(diagnostics, current, explicit) {
  if (!diagnostics) return null;
  const next = {loopBudget: current.loopBudget, drainWindow: current.drainWindow, reasons: []};
  // loopCut is also set for output-limit and soft-deadline cutoffs, where
  // a bigger loop budget changes nothing and the retry only burns the
  // remaining deadline reproducing the same cutoff. Escalate the budget
  // only when the budget itself was the proven cutoff (older diagnostics
  // without a cutoffReason keep the loopCut reading).
  // Anti Loops: status is loop_budget for every cutoff, so the proven
  // cutoffReason decides. A print-flood / output-limit / soft-deadline
  // stop must never escalate the loop budget and re-run the flood.
  const budgetCut = (diagnostics.cutoffReason === 'loop-budget'
    || (diagnostics.loopCut === true && !diagnostics.cutoffReason))
    && !(Number(diagnostics.printCalls) > 60000);
  // A silent spin with no evidence at all (no dynamic capture, nothing
  // queued) gets one escalation step, not the full climb to 50M: a
  // deliberate `while true do end` otherwise holds the bot ~11s. A
  // chunked-loader guard is evidence by shape and keeps the full climb,
  // as does any run that captured or queued real work.
  const hasEvidence = (Number(diagnostics.dynamicSourceCaptures) || 0) > 0
    || (Number(diagnostics.captures) || 0) > 0
    || (Number(diagnostics.pendingTasks) || 0) > 0
    || explicit.chunkedLoader === true;
  const budgetCap = hasEvidence ? MAX_LOOP_BUDGET : 10000000;
  if (budgetCut
      && !explicit.loopBudget && current.loopBudget < budgetCap) {
    next.loopBudget = Math.min(budgetCap, current.loopBudget * 5);
    next.reasons.push('loop-budget');
  }
  const queued = (Number(diagnostics.pendingTasks) || 0) > 0 || diagnostics.schedulerLimit === true;
  if (queued && !explicit.drainWindow && (current.drainWindow ?? 60) < MAX_DRAIN_WINDOW) {
    // Straight to the cap: virtual time is free and the resume, loop and
    // soft-deadline caps still bound the run, while the old 900 step made
    // a payload queued past it (task.delay(2000)) pay for a whole extra
    // re-run that was guaranteed to cut at the same place. The best trace
    // is kept either way, so a wider window can only add evidence.
    next.drainWindow = MAX_DRAIN_WINDOW;
    next.reasons.push('drain-window');
  }
  return next.reasons.length ? next : null;
}

// Identical dynamic-source excerpts (the same layer handed to loadstring
// repeatedly, common in nested loaders) are kept once in full; later copies
// become a one-line reference. A copy that differs only in line-leading
// whitespace and blank lines (the same layer re-emitted with different
// indentation) is referenced too, and says so, so the normalization is
// never silent. The capture count in diagnostics is untouched, so nothing
// about how often the layer ran is hidden.
function dedupeDynamicCaptures(output) {
  const seen = new Map();
  const keptNormalized = [];
  let deduped = 0;
  const text = String(output).replace(
    /--\[(=*)\[ Arena Env: source passed to loadstring[^\n]*\n([\s\S]*?)\n\]\1\]/g,
    (block, _level, body) => {
      const exactKey = `exact:${crypto.createHash('sha256').update(body).digest('hex')}`;
      const normalized = body.split('\n').map(line => line.trim()).filter(Boolean).join('\n');
      const normalizedKey = `norm:${crypto.createHash('sha256').update(normalized).digest('hex')}`;
      if (seen.has(exactKey)) {
        deduped++;
        return `-- Arena Env: identical dynamic source captured again (same as capture #${seen.get(exactKey)}); duplicate excerpt omitted by host`;
      }
      if (seen.has(normalizedKey)) {
        deduped++;
        return `-- Arena Env: dynamic source captured again, identical to capture #${seen.get(normalizedKey)} after whitespace normalization; duplicate excerpt omitted by host`;
      }
      // A nested loader often re-emits an inner layer that already
      // appeared verbatim inside an earlier, larger capture. When the
      // whole normalized body is a contiguous part of a kept capture,
      // reference it instead of printing it again; a later capture that
      // adds anything new is always kept in full.
      if (normalized.length >= 40 && normalized.includes('\n')) {
        const container = keptNormalized.find(kept => kept.text.includes(normalized));
        if (container) {
          deduped++;
          return `-- Arena Env: dynamic source captured again, already contained verbatim in capture #${container.number}; duplicate excerpt omitted by host`;
        }
      }
      const number = keptNormalized.length + 1;
      seen.set(exactKey, number);
      seen.set(normalizedKey, number);
      keptNormalized.push({number, text: normalized});
      return block;
    });
  return {text, deduped};
}

// Fold long runs of byte-identical consecutive trace lines (print spam,
// repeated name-logger entries from a frame callback) into the first line
// plus an explicit count. Lines inside a long-bracket comment/string are
// captured content, never folded. The folded count is reported in
// diagnostics, so the trace stays honest about how much was observed.
const FOLD_MIN_RUN = 4;
// A frame callback commonly emits several trace lines per frame
// (name-logger entry, a few calls, a print); period 8 covers that shape
// while the repeat scan stays linear-ish via the precomputed table below.
const FOLD_MAX_PERIOD = 8;
// A watchdog/anti-tamper re-check block (create probes, heartbeat waits,
// destroy, scheduler order probe) repeats as an ~18-line numeric-varying
// block hundreds of times; exact folding's period cap cannot see it and
// the payload lines drown. Numeric block folding scans wider periods,
// still requiring at least 6 repeats and quoting the last block.
const FOLD_MAX_NUMERIC_PERIOD = 32;
const NUMERIC_TOKEN = /(?<![\w.])-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
function foldRepeatedLines(output) {
  const lines = String(output).split('\n');
  const out = [];
  let folded = 0;
  let foldedNumeric = 0;
  let longLevel = null;
  let i = 0;
  const opensLong = (line) => {
    const open = /--\[(=*)\[|\[(=*)\[/.exec(line);
    if (!open) return null;
    const level = open[1] ?? open[2];
    return line.slice(open.index + open[0].length).includes(`]${level}]`) ? null : level;
  };
  // Precomputed once: the period scan would otherwise re-run these
  // regexes for every candidate block at every position.
  const longOpen = lines.map(opensLong);
  // Recorder-assigned trace variables (v123) renumber every repeat of a
  // watchdog block, so they normalize with the numeric literals.
  const numericNorm = lines.map(line => line.replace(/\bv\d+\b/g, 'v#').replace(NUMERIC_TOKEN, '#'));
  while (i < lines.length) {
    const line = lines[i];
    if (longLevel !== null) {
      out.push(line);
      if (line.includes(`]${longLevel}]`)) longLevel = null;
      i++;
      continue;
    }
    if (longOpen[i] !== null) { longLevel = longOpen[i]; out.push(line); i++; continue; }
    if (line.trim() === '') { out.push(line); i++; continue; }
    // Longest fold at this position: a block of 1..6 lines repeated at
    // least FOLD_MIN_RUN times (print spam is period 1; a frame callback
    // is period 2..6). Blank lines may sit inside the block (a print
    // followed by a blank separator) as long as the block has real
    // content. Blocks containing a long-bracket opener are captured
    // content and never fold.
    let best = null;
    for (let period = 1; period <= FOLD_MAX_PERIOD; period++) {
      if (i + period * FOLD_MIN_RUN > lines.length) break;
      let usable = true;
      let hasContent = false;
      for (let k = 0; k < period; k++) {
        if (longOpen[i + k] !== null) { usable = false; break; }
        if (lines[i + k].trim() !== '') hasContent = true;
      }
      if (!usable || !hasContent) continue;
      let repeats = 1;
      outer: while (i + (repeats + 1) * period <= lines.length) {
        for (let k = 0; k < period; k++) {
          if (lines[i + repeats * period + k] !== lines[i + k]) break outer;
        }
        repeats++;
      }
      if (repeats >= FOLD_MIN_RUN && (!best || repeats * period > best.repeats * best.period)) {
        best = {period, repeats};
      }
    }
    if (best) {
      for (let k = 0; k < best.period; k++) out.push(lines[i + k]);
      folded += (best.repeats - 1) * best.period;
      out.push(`-- Arena Env: host folded ${best.repeats - 1} identical repeat(s) of the preceding ${best.period} trace line(s) here (observed ${best.repeats} times in total)`);
      i += best.repeats * best.period;
      continue;
    }
    // Counter block: a multi-line frame block repeated with only numeric
    // literals changing (`print("tick", i)` + `print("frame")` per
    // frame). Exact folding cannot see it and single-line counter
    // folding is broken by the interleaved lines, so the whole trace
    // used to stay unfolded. First block shown, last block quoted in
    // the note, count explicit -- same honesty rule as below.
    let bestNumeric = null;
    for (let period = 2; period <= FOLD_MAX_NUMERIC_PERIOD; period++) {
      if (i + period * 6 > lines.length) break;
      let usable = true;
      let hasNumeric = false;
      let hasContent = false;
      for (let k = 0; k < period; k++) {
        if (longOpen[i + k] !== null) { usable = false; break; }
        if (lines[i + k].trim() !== '') hasContent = true;
        if (numericNorm[i + k] !== lines[i + k]) hasNumeric = true;
      }
      if (!usable || !hasContent || !hasNumeric) continue;
      let repeats = 1;
      outerNumeric: while (i + (repeats + 1) * period <= lines.length) {
        for (let k = 0; k < period; k++) {
          if (longOpen[i + repeats * period + k] !== null
              || numericNorm[i + repeats * period + k] !== numericNorm[i + k]) break outerNumeric;
        }
        repeats++;
      }
      if (repeats >= 6 && (!bestNumeric || repeats * period > bestNumeric.repeats * bestNumeric.period)) {
        bestNumeric = {period, repeats};
      }
    }
    if (bestNumeric) {
      // A pure single-line counter run covering at least as many lines
      // folds tighter below; do not let the block form pre-empt it.
      let singleRun = 1;
      while (i + singleRun < lines.length
          && longOpen[i + singleRun] === null
          && numericNorm[i + singleRun] === numericNorm[i]) singleRun++;
      if (singleRun >= 8 && singleRun >= bestNumeric.repeats * bestNumeric.period) {
        bestNumeric = null;
      }
    }
    if (bestNumeric) {
      const {period, repeats} = bestNumeric;
      for (let k = 0; k < period; k++) out.push(lines[i + k]);
      folded += (repeats - 1) * period;
      foldedNumeric += (repeats - 1) * period;
      const lastBlock = lines.slice(i + (repeats - 1) * period, i + repeats * period)
        .map(entry => entry.trim()).join(' / ').slice(0, 200);
      out.push(`-- Arena Env: host folded ${repeats - 1} further repeat(s) of the preceding ${period} trace line(s) here, differing only in numeric literals (observed ${repeats} times in total; last: ${lastBlock})`);
      i += repeats * period;
      continue;
    }
    // Anti Loops print cycle: a flood loop prints a small cycle of
    // messages with a counter and a short random suffix
    // (`print("Im Cooked", 41, "xYzA")`), so exact and numeric folding
    // both miss it and thousands of spam lines ship. Consecutive
    // print/warn lines whose templates (numbers and short quoted tokens
    // normalized) cycle through at most 8 distinct shapes over at least
    // 100 lines fold to the first cycle plus an explicit count and the
    // last line. Distinct evidence prints (a test file's per-check
    // lines) have distinct templates and never fold here.
    if (/^(?:print|warn)\(/.test(line)) {
      const templateOf = (entry) => entry
        .replace(NUMERIC_TOKEN, '#')
        .replace(/"[A-Za-z0-9]{1,8}"/g, '"?"');
      const templates = new Set();
      let run = 0;
      while (i + run < lines.length && longOpen[i + run] === null
          && /^(?:print|warn)\(/.test(lines[i + run])) {
        const template = templateOf(lines[i + run]);
        if (!templates.has(template) && templates.size >= 8) break;
        templates.add(template);
        run++;
      }
      if (run >= 100 && run >= templates.size * 8) {
        const shown = Math.min(templates.size, run);
        for (let k = 0; k < shown; k++) out.push(lines[i + k]);
        folded += run - shown;
        foldedNumeric += run - shown;
        const last = lines[i + run - 1].trim().slice(0, 160);
        out.push(`-- Arena Env: anti-loop fold: ${run - shown} further print/warn line(s) here cycled through ${templates.size} message shape(s) (observed ${run} times in total; last: ${last})`);
        i += run;
        continue;
      }
    }
    // Counter spam: consecutive lines identical except for numeric
    // literals (a Heartbeat tick printing its frame count). The first
    // and last observed lines are both shown with the count, so the
    // range that was folded stays visible instead of being hidden.
    const normalized = numericNorm[i];
    if (normalized !== line && /[A-Za-z]/.test(normalized)) {
      let run = 1;
      while (i + run < lines.length
          && longOpen[i + run] === null
          && numericNorm[i + run] === normalized) run++;
      // Numeric-only runs need a longer run before folding: a handful of
      // distinct values (timestamps, ids) is evidence, not spam.
      if (run >= 8) {
        out.push(line);
        folded += run - 1;
        foldedNumeric += run - 1;
        const last = lines[i + run - 1].trim().slice(0, 160);
        out.push(`-- Arena Env: host folded ${run - 1} further line(s) here differing only in numeric literals (observed ${run} times in total; last: ${last})`);
        i += run;
        continue;
      }
    }
    out.push(line);
    i++;
  }
  return {text: out.join('\n'), folded, foldedNumeric};
}

const CUTOFF_EXPLANATIONS = {
  'loop-budget': 'The target was still looping when the simulated loop budget ran out; anything after that loop was not observed. This trace is partial.',
  'soft-deadline': 'The run reached its soft wall-clock deadline and stopped with the observations collected so far. This trace is partial.',
  'output-limit': 'The trace reached its output limit and stopped recording; later behavior was not observed. This trace is partial.',
  'print-flood': 'Anti Loops stopped the target after a print/warn flood; the printed lines are sampled and counted, not listed in full. This trace is partial.',
};

async function dumpLuau(source, options = {}) {
  if (typeof source !== 'string' || Buffer.byteLength(source, 'utf8') > 4 * 1024 * 1024) {
    throw Object.assign(new Error('Arena Env input must be text at most 4 MiB.'), {code: 'DUMPER_INPUT_LIMIT'});
  }
  const originalSource = source;
  // LuaJIT samples (bit/ffi/jit surface or LuaJIT bytecode) run under a
  // real LuaJIT recorder instead of the Luau simulation; detection is
  // structural and a Luau file with Roblox surface is never rerouted.
  const luajitLogger = options.luajit === false ? null : loadLuaJITLogger();
  if (luajitLogger && options.runtime !== 'luau') {
    const detection = luajitLogger.detectLuaJIT(source);
    if (detection.isLuaJIT) {
      return scrubLoggerResult(await luajitLogger.runLuaJITLogger(source, {
        timeoutMs: options.timeoutMs, loopBudget: options.loopBudget, detection,
        termux: options.termux === true}));
    }
  }
  // Closure instrumentation first, on the untouched source, so recorded
  // constants/upvalues are the target's own and never the loop guard's or
  // name logger's injected calls. It only rewrites units that mention the
  // introspection surface; the register hook name is random per run.
  const closureHookName = options.closureInstrumentation === false
    ? null : `__arena_closure_${crypto.randomBytes(12).toString('hex')}`;
  const closureInstrumentation = closureHookName
    ? loadClosureInstrument().instrumentClosures(source, {hookName: closureHookName})
    : {source, instrumented: 0, functions: 0, skipped: 0, reason: 'disabled'};
  if (closureInstrumentation.instrumented) source = closureInstrumentation.source;
  // Best-effort loop budgets: a non-yielding guard is otherwise only stopped by
  // the wall clock, which discards the whole trace. Instrumentation can be
  // switched off, and its scope is reported so a partial rewrite is not hidden.
  const instrumented = options.loopGuard === false
    ? {source, instrumented: false, loops: 0, skipped: 0, reason: 'disabled'}
    : loadLoopGuard().instrumentLoops(source);
  if (instrumented.instrumented) source = instrumented.source;
  const nameHookName = options.nameLogger === true
    ? `__arena_name_logger_${crypto.randomBytes(12).toString('hex')}` : null;
  const nameInstrumentation = nameHookName
    ? instrumentNameCalls(source, {hookName:nameHookName, sourceKind:'input'})
    : {source, instrumented:0, functions:0, skipped:0, reason:'disabled'};
  if (nameInstrumentation.instrumented) source = nameInstrumentation.source;
  const runtimePath = findLuau();
  const timeout = Math.max(1, Math.min(Number(options.timeoutMs) || 45000, 120000));
  const deadline = Date.now() + timeout;
  const selected = loadProfile(options.profile || 'default');
  const scheduler = options.scheduler || selected.scheduler;
  if (!['immediate', 'deterministic'].includes(scheduler)) throw Object.assign(new Error('Unknown Arena Env scheduler.'), {code: 'DUMPER_OPTION_INVALID'});
  const profile = {...selected, scheduler};
  // Asking for an executor name is a separate axis from the world profile: it
  // decides what `identifyexecutor()` answers, not how many players exist.
  const plan = resolveExecutorCandidates({executor: options.executor, version: options.executorVersion, source});
  // A file that uses executor decode interfaces (crypt.base64decode,
  // base64_decode, syn.crypt..., lz4decompress) without asking for an
  // identity gets that arithmetic surface alone: no executor name is
  // claimed. An explicit executor choice wins: a pinned/auto profile
  // already installs the surface, and `off` means no surface at all.
  const decodeSurface = options.decodeSurface === true
    || (options.decodeSurface === undefined && plan.mode === 'off'
      && !(typeof options.executor === 'string' && /^off$/i.test(options.executor.trim()))
      && wantsDecodeSurface(source));
  // Executor APIs without an identity gate (writefile/hookfunction/gethui/
  // request shape) get the simulated surface with the default simulated
  // profile identity, so identifyexecutor exists like on a real executor.
  // Decode arithmetic alone still claims no identity. Explicit
  // `off` still means no surface at all.
  const executorApiSurface = options.executorApiSurface === true
    || (options.executorApiSurface === undefined && plan.mode === 'off'
      && !(typeof options.executor === 'string' && /^off$/i.test(options.executor.trim()))
      && wantsExecutorApiSurface(source));
  const instrumentation = {instrumented: instrumented.instrumented, loops: instrumented.loops, skipped: instrumented.skipped, reason: instrumented.reason || null};
  // This internal option is for explicitly scoped simulated runs only. Never
  // derive a universe/GameId from a PlaceId or accept unsafe integer coercions.
  let simulationIdentity;
  if (options.simulationIdentity !== undefined) {
    const identity = options.simulationIdentity;
    if (!identity || !Number.isSafeInteger(identity.placeId) || identity.placeId <= 0 ||
        (identity.gameId !== undefined && (!Number.isSafeInteger(identity.gameId) || identity.gameId <= 0)) ||
        typeof identity.jobId !== 'string' || !/^[a-f0-9-]{36}$/.test(identity.jobId) ||
        typeof identity.hwid !== 'string' || !/^(?:arena-[a-f0-9]{32}|[a-f0-9]{32,64}|[a-f0-9-]{36})$/i.test(identity.hwid))
      throw Object.assign(new Error('Invalid simulated identity.'), {code:'DUMPER_OPTION_INVALID'});
    simulationIdentity = {placeId:identity.placeId, gameId:identity.gameId, jobId:identity.jobId, hwid:identity.hwid};
  }
  const chunkedBudget = chunkedLoaderLoopBudget(originalSource, timeout);
  const loopBudget = Number.isSafeInteger(options.loopBudget) && options.loopBudget >= 1 && options.loopBudget <= MAX_LOOP_BUDGET
    ? options.loopBudget
    : (chunkedBudget ?? 2000000);
  // A chunked-loader guard (CatFuscator shape) parks its payload behind
  // repeated multi-second task.wait probes; the default 60-virtual-second
  // drain window cuts the trace inside that guard. Virtual time is free,
  // and the resume/loop/soft-deadline caps still bound the run, so these
  // loaders drain across a wider window. An explicit caller value wins.
  const drainWindow = Number.isFinite(options.drainWindow)
    ? Math.max(60, Math.min(3600, options.drainWindow))
    : (chunkedBudget !== null ? 900 : undefined);
  const liveRequest = guardLiveRequest(options.liveRequest, options);
  const runOptions = {profile, simulationIdentity, decodeSurface, executorApiSurface, liveRequests: liveRequest !== null, trace: options.trace === true, psuTrace: options.psuTrace === true, compat: options.compat === true, guardExports: true, instrumentation, loopBudget, loopGuardEnabled: options.loopGuard !== false, nameLogger:nameHookName !== null, nameHookName, closureHookName, drainWindow, termux: options.termux === true};
  // One run per candidate identity, stopping at the first that captured source. The file
  // is retried only when it mentions a client check at all, so an ordinary file pays
  // nothing for this. The run kept is the one with evidence, and every attempt is
  // recorded, because an answer that changed along the way has to be visible.
  const attempts = [];
  // Retrying only makes sense for a file that gates on its client; anything else is run
  // once, with the first shipped name answering if it asks later.
  const retryable = wantsClientIdentity(source);
  // `off` asks for no surface at all: one run, no identity.
  const list = plan.list.length ? plan.list : [null];
  let baseline, baselineExecutor = null, bestRank = -1;
  for (let index = 0; index < list.length; index++) {
    if (plan.mode === 'auto' && index > 0) {
      if (!retryable) break;
      const left = deadline - Date.now();
      if (left < 6000 || attempts.length >= MAX_AUTO_ATTEMPTS) break;
    }
    const candidate = list[index];
    const budget = plan.mode === 'auto' && index > 0
      ? Math.max(4000, Math.min(timeout, deadline - Date.now()))
      : timeout;
    let run;
    try { run = await runWorker(source, runtimePath, budget, {...runOptions, executor: candidate}, options.onStage, liveRequest); }
    catch (error) {
      if (!baseline) throw error;
      // A later timeout must not discard an earlier useful observation.
      const status = error?.code === 'ETIMEDOUT' ? 'timeout' : 'failed';
      attempts.push({name: candidate ? candidate.name : null, captures:0, dynamic:0, remote:0, status});
      break;
    }
    const evidence = evidenceOf(run);
    attempts.push({name: candidate ? candidate.name : null, captures: capturesOf(run),
      dynamic:evidence.dynamic, remote:evidence.remote, status: statusOf(run)});
    // A remote placeholder is useful evidence, but it is not decoded source.
    // Prefer an actual dynamic source capture; keep the earliest equally useful
    // trace so a less complete retry never silently replaces it.
    const rank = evidence.dynamic > 0 ? 2 : evidence.remote > 0 ? 1 : 0;
    if (rank > bestRank) { baseline = run; baselineExecutor = candidate; bestRank = rank; }
    if (evidence.dynamic > 0) break;
  }
  let executor = baselineExecutor;
  let output = baseline.output;
  let diagnostics;
  try { diagnostics = JSON.parse(baseline.diagnostics); }
  catch { throw Object.assign(new Error('Arena Env could not encode diagnostics.'), {code: 'DUMPER_LUAU_FAILED'}); }
  // Adaptive retry: only on a proven budget/window cutoff, only inside the
  // caller's remaining deadline, and the best-scoring run is kept, so a
  // retry can add evidence but never replace a better trace with a worse
  // one. Every attempt is recorded in diagnostics.hostAttempts.
  // The worker may clamp the requested budget below what the host asked
  // for; diagnostics.baseLoopBudget is what the runtime actually got.
  // Escalation math and attempt records use the actual budget, so the
  // host never claims (or re-requests) a budget that was not granted.
  const actualBudgetOf = (diag, requested) =>
    (Number(diag?.baseLoopBudget) > 0 ? Number(diag.baseLoopBudget) : requested);
  const hostAttempts = [{
    kind: 'baseline', loopBudget, actualBudget: actualBudgetOf(diagnostics, loopBudget),
    drainWindow: drainWindow ?? null,
    status: diagnostics.status || '', cutoff: diagnostics.cutoffReason || '',
    loopUsed: Number(diagnostics.loopUsed) || 0, score: scoreRun(baseline),
    lines: baseline.lines,
    dynamic: Number(diagnostics.dynamicSourceCaptures) || 0,
    pending: Number(diagnostics.pendingTasks) || 0, kept: true,
  }];
  let adaptiveImproved = false;
  if (options.adaptiveRetry !== false) {
    const explicit = {
      chunkedLoader: chunkedBudget !== null,
      loopBudget: Number.isSafeInteger(options.loopBudget),
      // A deterministic scheduler is an explicit choice to leave queued
      // tasks unexecuted; widening the drain window would override it.
      drainWindow: Number.isFinite(options.drainWindow) || scheduler === 'deterministic',
    };
    let current = {loopBudget: actualBudgetOf(diagnostics, loopBudget), drainWindow};
    let maxActualBudget = current.loopBudget;
    let bestScore = scoreRun(baseline);
    let latestDiagnostics = diagnostics;
    for (let retry = 0; retry < MAX_ADAPTIVE_RETRIES; retry++) {
      const next = escalationFor(latestDiagnostics, current, explicit);
      if (!next) break;
      const remaining = deadline - Date.now();
      // The largest budget step only pays off with real time left; with
      // a short remainder it would just re-cut at the soft deadline.
      const needed = next.loopBudget > 10000000 && next.reasons.includes('loop-budget') ? 10000 : 3000;
      if (remaining < needed) {
        hostAttempts.push({kind: 'adaptive-retry', reasons: next.reasons,
          loopBudget: next.loopBudget, drainWindow: next.drainWindow ?? null,
          status: 'skipped', reason: 'time-budget', kept: false});
        break;
      }
      let run;
      try {
        run = await runWorker(source, runtimePath, Math.min(remaining, timeout), {
          ...runOptions, executor, loopBudget: next.loopBudget, drainWindow: next.drainWindow,
        }, options.onStage, liveRequest);
      } catch (error) {
        hostAttempts.push({kind: 'adaptive-retry', reasons: next.reasons,
          loopBudget: next.loopBudget, drainWindow: next.drainWindow ?? null,
          status: error?.code === 'ETIMEDOUT' ? 'timeout' : 'failed', kept: false});
        break;
      }
      const runDiagnostics = parseDiagnostics(run);
      const score = scoreRun(run);
      const kept = score > bestScore;
      const actualBudget = actualBudgetOf(runDiagnostics, next.loopBudget);
      const clampedByWorker = actualBudget < next.loopBudget;
      hostAttempts.push({kind: 'adaptive-retry', reasons: next.reasons,
        loopBudget: next.loopBudget, actualBudget, clampedByWorker,
        drainWindow: next.drainWindow ?? null,
        status: runDiagnostics?.status || '', cutoff: runDiagnostics?.cutoffReason || '',
        loopUsed: Number(runDiagnostics?.loopUsed) || 0, score,
        lines: run.lines,
        dynamic: Number(runDiagnostics?.dynamicSourceCaptures) || 0,
        pending: Number(runDiagnostics?.pendingTasks) || 0, kept});
      current = {loopBudget: actualBudget, drainWindow: next.drainWindow};
      const exploredFurther = actualBudget > maxActualBudget;
      maxActualBudget = Math.max(maxActualBudget, actualBudget);
      if (kept) {
        for (const attempt of hostAttempts) if (attempt !== hostAttempts[hostAttempts.length - 1]) attempt.kept = false;
        baseline = run;
        output = run.output;
        diagnostics = runDiagnostics;
        bestScore = score;
        adaptiveImproved = true;
      }
      // A still-cut run may justify one more escalation (drain 900 -> 3600)
      // even when it did not beat the best trace; escalationFor returns
      // null once nothing more can grow. A worker-clamped budget that
      // explored no further than an earlier attempt will clamp again, so
      // stop instead of re-running the same effective budget.
      if (!runDiagnostics) break;
      if (clampedByWorker && !exploredFurther
          && next.reasons.includes('loop-budget')) break;
      latestDiagnostics = runDiagnostics;
    }
  }
  // Early-tamper diagnostic rerun: a guard that throws "Tamper Detected"
  // after a handful of recorded calls decided from reads the normal trace
  // does not log (property reads, rawget/getfenv, missing globals). One
  // bounded rerun with PSU tracing in the same isolated worker captures
  // that read list as labelled diagnostics; it never replaces the kept
  // trace and is not recovered source. Ordinary/short errors, captured
  // payloads and live-request runs never pay for it.
  let tamperDiagnosticSection = null;
  let tamperDiagnosticRecord = null;
  const tamperError = String(diagnostics.error || '');
  if (options.tamperDiagnostic !== false && !runOptions.psuTrace
      && diagnostics.status === 'runtime_error'
      && /tamper|integrity|guard|detected|exploit|anti[- ]?cheat|spoof|modified|unauthorized|invalid environment|unsupported environment/i.test(tamperError)
      && (Number(baseline.lines) || 0) <= 60
      && (Number(diagnostics.captures) || 0) === 0
      && (Number(diagnostics.dynamicSourceCaptures) || 0) === 0
      && liveRequest === null
      && deadline - Date.now() >= 4000) {
    const keptRecord = hostAttempts.find(a => a.kept) || hostAttempts[0] || {};
    try {
      const run = await runWorker(source, runtimePath,
        Math.min(deadline - Date.now() - 500, 20000), {
          ...runOptions, executor, psuTrace: true,
          loopBudget: keptRecord.actualBudget || keptRecord.loopBudget || loopBudget,
          drainWindow: keptRecord.drainWindow ?? drainWindow,
        }, options.onStage);
      const psuLines = String(run.output || '').split('\n')
        .filter(line => line.startsWith('-- PSU logger:'));
      // Dedupe in first-seen order but keep the repeat count: a guard
      // polling the same read 500 times is different evidence from one
      // read, and the count is what shows the polling shape.
      const counts = new Map();
      for (const line of psuLines) counts.set(line, (counts.get(line) || 0) + 1);
      const uniqueLines = [...counts.keys()];
      const capped = [];
      let bytes = 0;
      for (const line of uniqueLines) {
        const shown = counts.get(line) > 1 ? `${line} (x${counts.get(line)})` : line;
        if (capped.length >= 200 || bytes + shown.length > 32768) break;
        capped.push(shown); bytes += shown.length + 1;
      }
      diagnostics.tamperDiagnostic = {
        status: 'completed', psuLines: psuLines.length,
        shownLines: capped.length, truncated: capped.length < uniqueLines.length,
        synthetic: true,
      };
      hostAttempts.push({kind: 'tamper-diagnostic', status: 'completed',
        psuLines: psuLines.length, kept: false});
      if (capped.length) {
        tamperDiagnosticSection = '\n-- Arena Env tamper diagnostic (PSU rerun, synthetic; '
          + 'reads the guard could see, not recovered source). Guard error: '
          + JSON.stringify(tamperError.slice(0, 200)) + ':\n'
          + capped.join('\n')
          + (capped.length < uniqueLines.length
            ? `\n-- Arena Env tamper diagnostic truncated (${uniqueLines.length - capped.length} further PSU line(s) omitted)` : '');
      }
    } catch (error) {
      diagnostics.tamperDiagnostic = {status: error?.code === 'ETIMEDOUT' ? 'timeout' : 'failed',
        reason: String(error?.code || error?.message || error).slice(0, 160), synthetic: true};
      hostAttempts.push({kind: 'tamper-diagnostic',
        status: diagnostics.tamperDiagnostic.status, kept: false});
    }
  }
  tamperDiagnosticRecord = diagnostics.tamperDiagnostic || null;
  // Auto-repair: a runtime error used to end the observation, so the
  // payload after the erroring statement was never seen. Re-run the
  // same file in the same sandbox with one targeted, recorded repair
  // at a time (fabricated service/class/member, stub for a proven
  // missing global, or skipping the single erroring line), keeping
  // whichever trace observed strictly more. The first run above is
  // always untouched; a completed or budget-cut run is never repaired,
  // and live-request runs are excluded because their tickets are
  // single-use. Every action lands in diagnostics.autoRepair and in
  // the trace header, so a repaired observation is never mistaken for
  // an untouched one.
  let autoRepair = null;
  const repairModule = options.autoRepair === false ? null : loadErrorRepair();
  const waitMissed = Array.isArray(diagnostics.missingLookups)
    && diagnostics.missingLookups.some(e => e && e.kind === 'wait');
  if (repairModule && (diagnostics.status === 'runtime_error'
        || (Number(diagnostics.taskErrors) > 0 && diagnostics.taskError)
        || (diagnostics.status === 'completed' && waitMissed))
      && liveRequest === null) {
    const state = repairModule.newRepairState();
    const keptRecord = hostAttempts.find(a => a.kept) || hostAttempts[0] || {};
    const repairRunOptions = {
      ...runOptions, executor,
      loopBudget: keptRecord.actualBudget || keptRecord.loopBudget || loopBudget,
      drainWindow: keptRecord.drainWindow ?? drainWindow,
    };
    let bestScore = scoreRun(baseline);
    let latestDiagnostics = diagnostics;
    let keptRepair = false;
    let repairAttempts = 0;
    let lastSupposed = null;
    for (let step = 0; step < repairModule.MAX_REPAIRS; step++) {
      const action = repairModule.nextRepair(latestDiagnostics, source, state);
      if (!action) break;
      const remaining = deadline - Date.now();
      if (remaining < 3000) {
        hostAttempts.push({kind: 'auto-repair', repair: action.kind,
          status: 'skipped', reason: 'time-budget', kept: false});
        break;
      }
      repairModule.applyRepair(state, action);
      repairAttempts++;
      let run;
      try {
        // Per-round cap: one repair run may not eat the whole remaining
        // deadline while further rounds could still be planned; the
        // last possible round gets everything that is left.
        const roundCap = step < repairModule.MAX_REPAIRS - 1 && remaining > 8000
          ? Math.max(4000, Math.floor((remaining - 1000) * 0.6))
          : Math.max(1000, remaining - 1000);
        run = await runWorker(repairModule.repairedSource(source, state),
          runtimePath, roundCap,
          {...repairRunOptions, repair: repairModule.repairPlan(state)},
          options.onStage);
      } catch (error) {
        // A skipped line that unbalances the chunk is recorded and
        // excluded; planning continues from the same error with the
        // next strategy instead of delivering a syntax failure.
        if (error?.code === 'SYNTAX_INVALID' && action.kind === 'skip-line') {
          state.failedSkips.push(action.line);
          state.skipLines = state.skipLines.filter(line => line !== action.line);
          action.failed = 'syntax';
          hostAttempts.push({kind: 'auto-repair', repair: action.kind,
            status: 'syntax-invalid', kept: false});
          continue;
        }
        hostAttempts.push({kind: 'auto-repair', repair: action.kind,
          status: error?.code === 'ETIMEDOUT' ? 'timeout' : 'failed', kept: false});
        break;
      }
      const runDiagnostics = parseDiagnostics(run);
      if (!runDiagnostics) break;
      if (runDiagnostics.supposed) lastSupposed = runDiagnostics.supposed;
      const score = scoreRun(run);
      // A task-error repair may add no lines yet still observe the
      // payload the erroring task was carrying; fewer task errors at
      // no worse score is strictly more observation.
      const kept = score > bestScore
        || (score >= bestScore
          && (Number(runDiagnostics.taskErrors) || 0)
            < (Number(diagnostics.taskErrors) || 0));
      hostAttempts.push({kind: 'auto-repair', repair: action.kind,
        status: runDiagnostics.status || '', cutoff: runDiagnostics.cutoffReason || '',
        score, lines: run.lines, kept});
      if (kept) {
        for (const attempt of hostAttempts) {
          if (attempt !== hostAttempts[hostAttempts.length - 1]) attempt.kept = false;
        }
        baseline = run;
        output = run.output;
        diagnostics = runDiagnostics;
        bestScore = score;
        keptRepair = true;
      }
      latestDiagnostics = runDiagnostics;
      if (runDiagnostics.status !== 'runtime_error'
          && !(Number(runDiagnostics.taskErrors) > 0 && runDiagnostics.taskError)) break;
    }
    if (state.actions.length) {
      autoRepair = {
        attempts: repairAttempts,
        actions: state.actions,
        finalStatus: diagnostics.status || '',
        kept: keptRepair,
        stubCalls: Number(diagnostics.repairStubCalls) || 0,
        supposed: diagnostics.supposed || lastSupposed || null,
      };
    }
  }
  if (tamperDiagnosticRecord && !diagnostics.tamperDiagnostic) diagnostics.tamperDiagnostic = tamperDiagnosticRecord;
  if (diagnostics.error) {
    diagnostics.diagnosis = diagnoseRuntimeError({message: diagnostics.error, runtime: 'luau', status: diagnostics.status, source: originalSource});
  }
  if (options.compat === true) diagnostics.compat = true;
  // Keep remote placeholders separate from real dynamic source passed to the
  // loader: HttpGet is simulated and cannot demonstrate a recovered layer.
  if (diagnostics.dynamicSourceCaptures > 0 || diagnostics.remoteLoadAttempts > 0) {
    output = `-- Arena Env: ${diagnostics.dynamicSourceCaptures || 0} dynamic source capture(s); `
      + `${diagnostics.remoteLoadAttempts || 0} remote load attempt(s) not fetched; `
      + `${diagnostics.truncatedDynamicSources || 0} captured source excerpt(s) truncated.\n` + output;
  }
  // Host cleanup of the rendered trace: duplicate dynamic excerpts and long
  // identical-line runs are folded with explicit counts (see helpers above).
  // Synthetic exploration/entry traces appended later are not folded.
  // Reconstruction consumes the raw rendered trace (before host folding)
  // so its own watchdog folding sees every repeat with an exact count.
  const rawTrace = output;
  const dedupedCaptures = dedupeDynamicCaptures(output);
  output = dedupedCaptures.text;
  const foldedLines = foldRepeatedLines(output);
  output = foldedLines.text;
  diagnostics.hostAttempts = hostAttempts;
  if (autoRepair) diagnostics.autoRepair = autoRepair;
  diagnostics.host = {
    adaptiveRetries: hostAttempts.filter(a => a.kind === 'adaptive-retry' && a.status !== 'skipped').length,
    adaptiveImproved,
    dedupedCaptures: dedupedCaptures.deduped,
    foldedLines: foldedLines.folded,
    foldedNumericLines: foldedLines.foldedNumeric || 0,
    antiLoop: {
      printCalls: Number(diagnostics.printCalls) || 0,
      printSuppressed: Number(diagnostics.printSuppressed) || 0,
      printFlood: diagnostics.cutoffReason === 'print-flood',
    },
  };
  if (diagnostics.cutoffReason && CUTOFF_EXPLANATIONS[diagnostics.cutoffReason]) {
    diagnostics.cutoffExplanation = CUTOFF_EXPLANATIONS[diagnostics.cutoffReason];
  } else if ((Number(diagnostics.pendingTasks) || 0) > 0) {
    diagnostics.cutoffExplanation = 'Simulated tasks were still queued beyond the drain window when the run ended; their behavior was not observed. This trace is partial.';
  }
  // Self-explaining output: whoever opens the delivered file (without the
  // diagnostics JSON) can see why the trace is partial, what the host
  // already retried, and what cleanup folded -- instead of guessing
  // whether a short trace means the file did nothing.
  const keptAttempt = hostAttempts.findIndex(a => a.kept) + 1;
  const noteworthy = diagnostics.cutoffReason || (Number(diagnostics.pendingTasks) || 0) > 0
    || hostAttempts.length > 1 || instrumentation.skipped > 0 || autoRepair
    || dedupedCaptures.deduped > 0 || foldedLines.folded > 0;
  if (noteworthy && output) {
    const parts = [];
    if (diagnostics.cutoffReason) parts.push(`partial trace, cutoff: ${diagnostics.cutoffReason}`);
    else if ((Number(diagnostics.pendingTasks) || 0) > 0) {
      parts.push(`partial trace, ${diagnostics.pendingTasks} simulated task(s) still queued beyond the drain window`);
    }
    if (hostAttempts.length > 1) {
      parts.push(`${hostAttempts.length} host attempt(s), kept #${keptAttempt} `
        + `(${hostAttempts.map(a => `${a.kind} budget=${a.actualBudget ?? a.loopBudget ?? '-'} drain=${a.drainWindow ?? '-'} ${a.status}`).join('; ')})`);
    }
    if (instrumentation.skipped > 0) {
      parts.push(`loop guard covered ${instrumentation.loops - instrumentation.skipped}/${instrumentation.loops} loop(s)`);
    }
    if (autoRepair) {
      parts.push(`auto-repair ${autoRepair.kept ? 'kept' : 'attempted'}: `
        + autoRepair.actions.map(a => a.detail).join('; ')
        + `; final status ${autoRepair.finalStatus}`);
    }
    if (dedupedCaptures.deduped > 0) parts.push(`${dedupedCaptures.deduped} duplicate dynamic capture(s) referenced, not reprinted`);
    if (foldedLines.folded > 0) parts.push(`${foldedLines.folded} repeated trace line(s) folded with counts above`);
    if (parts.length) output += `\n-- Arena Env host: ${parts.join('; ')}`;
  }
  // The diagnostics carry the simulated identity as well, so a consumer that only
  // reads diagnostics still learns the environment impersonated a client.
  if (executor) diagnostics.executor = { name: executor.name, version: executor.version, simulated: true };
  diagnostics.executorMode = plan.mode;
  if (decodeSurface && !executor) diagnostics.decodeSurface = true;
  if (executorApiSurface && !executor) diagnostics.executorApiSurface = true;
  if (plan.mode === 'auto') diagnostics.executorAttempts = attempts;
  diagnostics.loopGuard = instrumentation;
  diagnostics.closureInstrumentation = {
    instrumented: closureInstrumentation.instrumented,
    functions: closureInstrumentation.functions,
    skipped: closureInstrumentation.skipped,
    reason: closureInstrumentation.reason || null,
    dynamic: diagnostics.dynamicClosureInstrumentation || null,
  };
  diagnostics.nameLogger = {
    enabled: nameHookName !== null,
    hookInstrumented: nameInstrumentation.instrumented,
    functionsSeen: nameInstrumentation.functions,
    functionsSkipped: nameInstrumentation.skipped,
    reason: nameInstrumentation.reason,
    runtimeEntries: Number(diagnostics.nameLoggerEntries) || 0,
    limited: diagnostics.nameLoggerLimited === true,
  };
  let explored = 0;
  const scenarios = [];
  // Replay must use the kept attempt's budget/window: when an adaptive
  // retry escalated the loop budget to reach the payload, replaying with
  // the original budget cuts before the handler even registers and every
  // exploration is skipped as "replay registration changed".
  const keptAttemptRecord = hostAttempts.find(a => a.kept) || hostAttempts[0] || {};
  const replayOptions = {
    ...runOptions, executor,
    loopBudget: keptAttemptRecord.actualBudget || keptAttemptRecord.loopBudget || loopBudget,
    drainWindow: keptAttemptRecord.drainWindow ?? drainWindow,
  };
  // Uncaptured handler bodies are the missing piece of most decodes
  // (guard-shaped traces and ordinary GUI scripts alike), and the reader
  // should not need a flag to get them: auto-explore a bounded number
  // whenever the trace registered a handler whose body was not captured
  // and the time budget allows a replay. Probe handlers (attribute/
  // property changed signals) are watchdog scaffolding and are filtered
  // out below; traces with no uncaptured handler pay nothing.
  const autoExplore = options.exploreEvents === undefined
    && options.reconstruct !== false && options.trace !== true
    && rawTrace.includes('function body not captured')
    && baseline.fingerprints.length > 0
    && deadline - Date.now() >= 15000;
  if ((options.exploreEvents || autoExplore) && output) {
    const isProbeFingerprint = (fp) => /Get(?:Attribute|Property)ChangedSignal/.test(fp);
    const pool = baseline.fingerprints
      .map((fingerprint, index) => ({ fingerprint, index }))
      .filter(c => !autoExplore || !isProbeFingerprint(c.fingerprint));
    const candidates = pool.slice(0, autoExplore ? 2 : 4);
    if (autoExplore) diagnostics.autoExplored = candidates.length;
    for (let i = 0; i < candidates.length; i++) {
      const remaining = deadline - Date.now();
      if (remaining < 100) { diagnostics.explorationLimit = true; output += '\n-- Arena Env: exploration stopped at time budget'; break; }
      let trace, status = 'completed';
      try {
        const scenario = await runWorker(source, runtimePath, Math.min(remaining, 8000), {
          ...replayOptions, exploreIndex: candidates[i].index + 1,
          exploreFingerprint: candidates[i].fingerprint,
        }, options.onStage);
        trace = scenario.scenario || '-- Arena Env: no synthetic trace available';
        if (trace.includes('-- Arena Env: synthetic callback skipped: replay registration changed')) status = 'skipped';
        else if (trace.includes('-- Arena Env: synthetic callback error:')) status = 'callback_error';
      } catch (error) {
        status = error.code === 'ETIMEDOUT' ? 'timeout' : 'failed';
        if (status === 'timeout') diagnostics.explorationLimit = true;
        trace = status === 'timeout' ? '-- Arena Env: synthetic callback timed out' : '-- Arena Env: synthetic replay failed';
      }
      if (Buffer.byteLength(trace, 'utf8') > 65536) {
        trace = Buffer.from(trace, 'utf8').subarray(0, 65536).toString('utf8') + '\n-- Arena Env: synthetic trace truncated';
      }
      // Exploration is deliberately an inert comment, not part of the baseline
      // program. Untrusted text cannot escape its chosen long-comment delimiter.
      const comment = luaLongString(` Arena Env: synthetic exploration ${i + 1}; fresh isolated process; synthetic arguments where known; not an observed event\n${trace}\n`);
      output += `\n--${comment}`;
      const signalMatch = /\.([A-Za-z_]\w*):(?:Connect|Once|ConnectParallel)\b/.exec(candidates[i].fingerprint)
        || /:(Get(?:Attribute|Property)ChangedSignal)\b/.exec(candidates[i].fingerprint);
      scenarios.push({index: candidates[i].index + 1, status, synthetic: true, trace,
        signal: signalMatch ? signalMatch[1] : null});
      explored++;
    }
    if (!autoExplore && baseline.fingerprints.length > candidates.length) {
      diagnostics.explorationLimit = true;
      output += '\n-- Arena Env: additional callback candidates omitted (limit 4)';
    }
  }
  if (diagnostics.returnsFunction === true && options.entryCall !== false) {
    const remaining = deadline - Date.now();
    if (remaining > 500) {
      let trace = '';
      let status = 'completed';
      try {
        const run = await runWorker(source, runtimePath, Math.min(remaining, 15000), {
          ...replayOptions, entryCall: true,
        }, options.onStage);
        trace = run.scenario || '';
        if (trace.includes('-- Arena Env: synthetic entry error:')) status = 'error';
      } catch (error) {
        status = error.code === 'ETIMEDOUT' ? 'timeout' : 'failed';
        trace = status === 'timeout'
          ? '-- Arena Env: synthetic entry call timed out'
          : '-- Arena Env: synthetic entry call failed';
      }
      if (Buffer.byteLength(trace, 'utf8') > 65536) {
        trace = Buffer.from(trace, 'utf8').subarray(0, 65536).toString('utf8') + '\n-- Arena Env: synthetic entry trace truncated';
      }
      const comment = luaLongString(` Arena Env: synthetic entry call of the function this file returned; fresh isolated process; no arguments; not an observed event\n${trace}\n`);
      output += `\n--${comment}`;
      diagnostics.entryCall = { status, synthetic: true };
      scenarios.push({ index: 0, kind: 'entry', status, synthetic: true, trace });
    } else {
      diagnostics.entryCall = { status: 'skipped', synthetic: true, reason: 'time-budget' };
    }
  }
  // Same top-level shape as the legacy backend: callers should not need to know
  // which runtime produced the trace to check whether loops were bounded.
  // Generic pack capture: a self-decrypting pack that handed a large
  // runner chunk to loadstring only left a 32 KiB excerpt in the trace.
  // Re-run the same sample under the LuaJIT recorder (same sandbox
  // rules, no network) to capture the whole chunk and large blob
  // arguments as labelled artifacts. Failure or a segmented pack that
  // never materialises a runner is recorded honestly and the Luau
  // trace stands unchanged.
  let packArtifacts = [];
  // VM packs (flattened state machine over a dense blob, or many dense
  // encoded chunks behind a key schedule) interpret internally and
  // never hand a runner to loadstring, so the dynamic-capture trigger
  // alone never fired for them. Structural pack shape is the second
  // trigger; a banner or name alone never qualifies.
  const packShape = luajitLogger && typeof luajitLogger.looksLikePack === 'function'
    ? luajitLogger.looksLikePack(originalSource) : null;
  if (luajitLogger && options.packCapture !== false && options.trace !== true
      && (packShape
        || ((Number(diagnostics.dynamicSourceCaptures) || 0) > 0
          && ((Number(diagnostics.truncatedDynamicSources) || 0) > 0
            || /source passed to loadstring/.test(rawTrace))))
      && deadline - Date.now() >= 5000) {
    try {
      const capture = await luajitLogger.runLuaJITLogger(originalSource, {
        timeoutMs: Math.min(30000, Math.max(3000, deadline - Date.now())),
        detection: {isLuaJIT: false, bytecode: false, score: 0, signals: ['pack-capture']}});
      // A recorder that could not run at all (no LuaJIT binary on the
      // host) answers diagnostics without a packCapture shape; treating
      // that as a failed capture used to throw here and skip the Luau
      // boundary-recorder fallback below entirely.
      const captureDiagnostics = (capture.stats && capture.stats.diagnostics) || {};
      diagnostics.packCapture = captureDiagnostics.packCapture
        || {stage: 'luajit-recorder', capturedRunner: false, capturedBlob: false,
          constants: [], envGets: [], errorCodes: [], prints: []};
      diagnostics.packCapture.status = captureDiagnostics.status || 'unknown';
      packArtifacts = capture.artifacts || [];
      const pack = diagnostics.packCapture;
      // Luau boundary recorder fallback: VM packs LuaJIT cannot compile
      // (upvalue limit) or whose fingerprint needs Luau/Roblox surface
      // still cross string.char/table.concat/buffer.readstring/getfenv
      // in Luau. Merge its constants/prints/env lookups/artifacts with
      // the LuaJIT recorder evidence; neither replaces the Luau trace.
      if (packShape && !pack.capturedRunner && !pack.capturedBlob
          && deadline - Date.now() >= 5000) {
        try {
          const luauCapture = await runPackRecorderLuau(originalSource, {
            timeoutMs: Math.min(30000, Math.max(3000, deadline - Date.now()))});
          const ld = luauCapture.diagnostics || {};
          pack.luauRecorder = {status: ld.status || 'unknown',
            error: String(ld.error || '').slice(0, 200),
            constants: (ld.constants || []).length,
            constantsSuppressed: ld.constantsSuppressed || 0,
            constantsSuppressedByKind: ld.constantsSuppressedByKind || {},
            constantsSuppressedByReason: ld.constantsSuppressedByReason || {},
            binaryConstants: ld.binaryConstants || [],
            prints: ld.prints || [], envGets: (ld.envGets || []).length,
            envSets: ld.envSets || []};
          pack.constants = [...new Set([...(pack.constants || []), ...(ld.constants || [])])];
          pack.envGets = [...new Set([...(pack.envGets || []), ...(ld.envGets || [])])];
          pack.errorCodes = [...new Set([...(pack.errorCodes || []), ...(ld.errorCodes || [])])];
          pack.prints = [...(pack.prints || []), ...(ld.prints || [])];
          for (const artifact of luauCapture.artifacts || []) {
            packArtifacts.push({...artifact, name: `luau-${artifact.name}`});
            if (artifact.kind === 'chunk') { pack.capturedRunner = true; pack.runnerBytes = Math.max(pack.runnerBytes || 0, artifact.bytes); }
            if (artifact.kind === 'blob') { pack.capturedBlob = true; pack.blobBytes = Math.max(pack.blobBytes || 0, artifact.bytes); }
          }
          // Stage C in Luau when Stage B found detachable checks but
          // the LuaJIT patched rerun produced no payload prints.
          const patchedArtifact = packArtifacts.find(a => a.kind === 'patched-runner');
          if (patchedArtifact && !(pack.stageC && pack.stageC.prints && pack.stageC.prints.length)
              && deadline - Date.now() >= 5000) {
            const stageC = await runPackRecorderLuau(patchedArtifact.content.toString('utf8'), {
              timeoutMs: Math.min(30000, Math.max(3000, deadline - Date.now()))});
            const sd = stageC.diagnostics || {};
            pack.stageC = {...(pack.stageC || {}), luauStatus: sd.status || 'unknown',
              luauPrints: sd.prints || [], luauConstants: sd.constants || []};
            for (const artifact of stageC.artifacts || []) {
              packArtifacts.push({...artifact, name: `stagec-luau-${artifact.name}`, kind: `stagec-${artifact.kind}`});
            }
          }
        } catch (luauError) {
          pack.luauRecorder = {status: 'failed',
            reason: String(luauError?.code || luauError?.message || luauError).slice(0, 160)};
        }
      }
      if (pack.capturedRunner || pack.capturedBlob) {
        output += `\n-- Arena Env pack capture: runner ${pack.runnerBytes} bytes, `
          + `blob ${pack.blobBytes} bytes captured whole as labelled artifacts`;
        if (pack.constants && pack.constants.length) {
          output += `\n-- Arena Env pack capture: ${pack.constants.length} assembled constant string(s) also captured at the boundary`;
        }
      } else if (pack.constants && pack.constants.length) {
        output += `\n-- Arena Env pack capture (${pack.shape || 'pack'}): no runner/blob materialised, `
          + `but ${pack.constants.length} assembled constant string(s) and `
          + `${(pack.envGets || []).length} environment lookup(s) were captured at the boundary as labelled artifacts`;
      } else {
        output += `\n-- Arena Env pack capture: no whole runner/blob materialised under the recorder `
          + `(status ${pack.status || 'unknown'}; segmented, environment-bound or interpreter-limited pack); trace excerpt stands`;
      }
      if (pack.constants && pack.constants.length) {
        const constantsContent = Buffer.from(JSON.stringify({
          kind: 'pack-capture-constants', partial: true,
          note: 'Assembled constant strings and environment lookups observed in the isolated recorder; labelled capture, not recovered source.',
          shape: pack.shape || null, status: pack.status,
          luauRecorder: pack.luauRecorder || null,
          constants: pack.constants, envGets: pack.envGets || [],
          errorCodes: pack.errorCodes || [], prints: pack.prints || [],
          patches: pack.patches || [], stageC: pack.stageC || null,
        }, null, 2), 'utf8');
        packArtifacts.push({name: 'logger-capture-constants.json', kind: 'constants',
          bytes: constantsContent.length,
          sha256: require('node:crypto').createHash('sha256').update(constantsContent).digest('hex'),
          content: constantsContent});
      }
      const stageCPrints = [...((pack.stageC && pack.stageC.prints) || []),
        ...((pack.stageC && pack.stageC.luauPrints) || [])];
      if (stageCPrints.length) {
        output += `\n-- Arena Env pack capture Stage C observed print(s): `
          + stageCPrints.map(line => JSON.stringify(line)).join(', ');
      }
    } catch (error) {
      diagnostics.packCapture = {stage: 'luajit-recorder', status: 'failed',
        reason: String(error?.code || error?.message || error).slice(0, 160),
        capturedRunner: false, capturedBlob: false};
    }
  }
  if (tamperDiagnosticSection) output += tamperDiagnosticSection;
  const stats = {lines: baseline.lines, remotes: null, strings: null, callbackCandidates: baseline.fingerprints.length, explored, diagnostics,
    loopGuard: {instrumented: instrumentation.instrumented === true, loops: instrumentation.loops || 0,
      skipped: instrumentation.skipped || 0, reason: instrumentation.reason || null,
      sourceRewritten: instrumentation.instrumented === true}};
  let resultSource = output;
  if (options.trace === true) {
    let trace;
    try { trace = JSON.parse(baseline.trace); }
    catch { throw Object.assign(new Error('Arena Env could not encode the structured trace.'), {code: 'DUMPER_LUAU_FAILED'}); }
    const coverage = {};
    for (const event of trace.events || []) coverage[event.type] = (coverage[event.type] || 0) + 1;
    // `partial` is a permanent statement about what this artifact is: an
    // observation, never the full original program. `observationComplete` is the
    // separate, per-run answer to "did the run end on its own or get cut off?" so
    // a consumer can distinguish a finished trace from a bounded one.
    resultSource = JSON.stringify({schemaVersion: 1, kind: 'arena-env-trace', partial: true,
      observationComplete: trace.complete === true, cutoffReason: diagnostics.cutoffReason || '',
      runtime: 'luau-web', profile, stats, diagnostics, coverage, trace, scenarios, renderedTrace: output,
      eventEncoding: 'Arguments, returned values, and assigned values are rendered Luau expressions; they are not lossless typed snapshots.',
      disclaimer: 'Observed behavior in a simulated environment; not original source and not a replay-safe script.'}, null, 2);
  }
  // Reconstructed pseudo-source rides beside the trace, never replaces it:
  // the default output, EnvLogger scoring and Anti Loops are untouched.
  // Fail-closed inside reconstructTrace (coverage/parse/size) yields null.
  let reconstructed = null;
  let reconstructedStats = null;
  if (options.reconstruct !== false && options.trace !== true && rawTrace) {
    try {
      const outcome = loadTraceReconstruct().reconstructTrace(
        {text: rawTrace}, {cutoffReason: diagnostics.cutoffReason || '', diagnostics,
          exploredHandlers: scenarios.filter(s => s.signal && s.status === 'completed')
            .map(s => ({signal: s.signal, trace: s.trace}))});
      reconstructed = outcome.ok ? outcome.source : null;
      reconstructedStats = outcome.stats;
    } catch {
      reconstructedStats = {reason: 'reconstruct-failed'};
    }
    stats.reconstructed = reconstructedStats;
  }
  return scrubLoggerResult({ source: resultSource, stats, log: [], recoveredFrom: 'luau-logger', layers: null, runtime: 'luau-web', profile, trace: baseline.trace, reconstructed, reconstructedStats, artifacts: packArtifacts });
}

// Luau boundary recorder for VM packs the LuaJIT recorder cannot
// compile (Luau upvalue limits, Roblox fingerprint surface). Same
// isolated worker, same sandbox, different prelude: spies at the
// environment boundary instead of the full ArenaEnv simulation.
async function runPackRecorderLuau(source, options = {}) {
  const runtimePath = findLuau();
  const timeout = Math.max(1000, Math.min(Number(options.timeoutMs) || 30000, 120000));
  const instrumented = options.loopGuard === false
    ? {source, instrumented: false}
    : loadLoopGuard().instrumentLoops(source);
  const run = await runWorker(instrumented.instrumented ? instrumented.source : source,
    runtimePath, timeout,
    {preludePath: path.join(__dirname, 'pack-recorder.luau'),
     loopBudget: options.loopBudget || 10000000, termux: options.termux === true},
    null, null);
  let diagnostics = {};
  try { diagnostics = JSON.parse(run.diagnostics); } catch { /* keep empty */ }
  const artifacts = [];
  if (run.trace) {
    for (const record of String(run.trace).split('\n@@PACK-ARTIFACT@@\n')) {
      const match = /^(\w+)\n(\d+)\n/.exec(record);
      if (!match) continue;
      const content = Buffer.from(record.slice(match[0].length), 'utf8');
      artifacts.push({name: `logger-capture-${match[1]}-${artifacts.length + 1}.${match[1] === 'chunk' ? 'lua' : 'bin'}`,
        kind: match[1], bytes: content.length,
        sha256: crypto.createHash('sha256').update(content).digest('hex'), content});
    }
  }
  return scrubLoggerResult({source: run.output, diagnostics, artifacts});
}

module.exports = {dumpLuau, runPackRecorderLuau, chunkedLoaderLoopBudget, luauIsolation,
  guardLiveRequest, validateLiveRequest,
  scoreRun, escalationFor, dedupeDynamicCaptures, foldRepeatedLines};
