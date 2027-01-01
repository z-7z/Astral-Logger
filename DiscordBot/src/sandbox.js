'use strict';

// A disposable boundary for an engine that runs a stranger's file.
//
// The rule this file implements is the one that was asked for: **an engine sees the
// files it was given, and nothing else.** Not the repository, not the bot's source,
// not `/proc/1/environ` where the Discord token lives. When the engine exits, its
// directory is deleted, and whatever it produced is scanned before it is returned.
//
// Three pieces:
//
//   1. `wrapInvocation()` — runs the engine under bubblewrap when it is available.
//      `/usr`, `/bin`, `/lib*` are read-only, the engine's own directory is
//      read-only, the job directory is the only writable path, `/tmp` is a fresh
//      tmpfs, `/proc` is the child's own process table, and the network is off.
//      Without bubblewrap nothing is faked: the mode is `none`, the startup report
//      says so, and `SECURITY.md` explains what that means.
//   2. `createSandboxDir()` — the per-job directory, holding a copy of the input and
//      nothing from the repository. Deleting it is part of the job, not an
//      afterthought.
//   3. `scanSandboxResult()` — after the run, the output and the engine's console are
//      checked. A configured secret, a process-table dump, a passwd line or an
//      environment block means the run is refused rather than returned: the point of
//      the sandbox is that "it answered" is not the same as "the answer is safe".
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { containsConfiguredSecret } = require('./sensitive-output');

const DEFAULT_ENV = Object.freeze({
  PATH: '/usr/local/bin:/usr/bin:/bin',
  LANG: 'C.UTF-8',
  PYTHONDONTWRITEBYTECODE: '1',
});

function whichBinary(names, env = process.env) {
  const dirs = String(env.PATH || '/usr/local/bin:/usr/bin:/bin').split(path.delimiter).filter(Boolean);
  for (const name of names) {
    if (name.includes('/')) { if (fs.existsSync(name)) return name; continue; }
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* keep looking */ }
    }
  }
  return null;
}

/**
 * `bwrap` when it exists, otherwise `none`. `unshare` is not used as a fallback on
 * purpose: it gives a new mount namespace but the same mounts, so the repository
 * would still be readable and calling that a sandbox would be a lie.
 */
function detectSandbox({ env = process.env, exists = fs.existsSync } = {}) {
  const requested = String(env.SANDBOX || 'auto').trim().toLowerCase();
  // SANDBOX=none/off is ignored: isolation is mandatory for sample execution,
  // so a stray host variable cannot silently drop the boundary.
  const bwrap = requested === 'bwrap' ? (env.SANDBOX_BWRAP || whichBinary(['bwrap'], env)) : whichBinary(['bwrap', '/usr/bin/bwrap', '/usr/local/bin/bwrap'], env);
  if (bwrap && exists(bwrap)) {
    return { mode: 'bwrap', binary: bwrap, network: String(env.SANDBOX_NET || 'off').toLowerCase() === 'on' };
  }
  return { mode: 'none', reason: 'bubblewrap is not installed' };
}

let cached = null;
function sandboxPlan() {
  if (!cached) cached = detectSandbox();
  return cached;
}

/**
 * Wrap one invocation. Returns `{command, args, cwd, mode}` — unchanged when there is
 * no sandbox, so the caller does not branch.
 */
const SECRET_ENV_NAME = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|KEY|DSN|SESSION|COOKIE|CREDENTIALS?|WEBHOOK|AUTH)(?:$|_)/i;
// Interpreter hook variables turn a child process into code execution even
// when every secret is stripped (NODE_OPTIONS=--require ..., a Python
// startup file, a .NET startup hook, a preloaded shared library). They are
// never legitimate engine input, so they never ride into a child either.
const HOOK_ENV_NAME = /^(?:NODE_OPTIONS|PYTHONSTARTUP|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|DOTNET_STARTUP_HOOKS|LD_[A-Z_]+|DYLD_[A-Z_]+)$/;
// The one deliberate exception: a script key the user supplied for their
// own FlowAuth exchange, handed to that one child on purpose. It is not a
// host secret and upstream is its only reader.
const CHILD_ENV_EXEMPT = new Set(['FLOWAUTH_SCRIPT_KEY']);
function isBlockedChildEnvName(name) {
  if (CHILD_ENV_EXEMPT.has(name)) return false;
  return SECRET_ENV_NAME.test(name) || HOOK_ENV_NAME.test(name);
}

// System directories: on usrmerge hosts (Debian/Railway) /bin, /lib and
// /lib64 are symlinks into /usr; ro-binding the symlink path itself breaks
// exec inside bubblewrap, which used to fail the isolation probe and drop
// engines to an unisolated child. Recreate the symlinks instead.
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

function wrapInvocation({ command, args = [], cwd, engineDir = null, extraRoBinds = [], extraBinds = [], env = DEFAULT_ENV, proc = true, network = false } = {}, plan = sandboxPlan()) {
  if (plan.mode !== 'bwrap') return { command, args, cwd, mode: plan.mode };
  const workdir = cwd || process.cwd();
  // Network is per-run opt-in, never global: SANDBOX_NET=on is only the
  // operator ceiling that lets a caller ask (FlowAuth's upstream chain is
  // the one caller that must fetch). Every other engine stays offline
  // even on a host where that ceiling is raised.
  const shareNet = network === true && plan.network === true;
  const wrapped = [
    '--unshare-all',
    ...(shareNet ? ['--share-net'] : []),
    '--die-with-parent',
    '--new-session',
    // The interpreter and the engine's own files: readable, never writable.
    ...systemBinds(),
    '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
    '--ro-bind-try', '/etc/alternatives', '/etc/alternatives',
    '--ro-bind-try', '/etc/ssl/certs', '/etc/ssl/certs',
  ];
  // /tmp is a fresh tmpfs FIRST: job directories live under /tmp, and a tmpfs
  // mounted after their bind would hide them (bwrap then fails to chdir).
  // /proc is the child's own when the host allows mounting it; container
  // hosts (Railway) refuse that mount, so callers may retry with an empty
  // tmpfs /proc instead -- never with the host's /proc.
  wrapped.push('--tmpfs', '/tmp');
  // Bind order is the security boundary. The job directory is writable,
  // then the engine tree is mounted READ-ONLY over it, then the explicit
  // writable job binds go on last. The old order (engine ro-bind first,
  // workdir bind last) silently made the whole engine tree -- and, for
  // cwd=toolsRoot/repoRoot invocations, every tool and the bot data dir
  // beside it -- writable by sample-driven code, which could plant a
  // modified worker file for a later in-process job to execute with the
  // bot's environment. The one shape that stays writable is a disposable
  // per-job copy used as both cwd and engineDir with no separate job
  // bind (FlowAuth): there is nothing shared in it to protect.
  wrapped.push('--bind', workdir, workdir);
  const engineIsJobCopy = engineDir && path.resolve(engineDir) === path.resolve(workdir)
    && !(extraBinds && extraBinds.length);
  if (engineDir && !engineIsJobCopy) wrapped.push('--ro-bind-try', engineDir, engineDir);
  // Additional read-only dependency directories (e.g. vendored Python deps).
  for (const dir of extraRoBinds || []) {
    if (typeof dir === 'string' && dir) wrapped.push('--ro-bind-try', dir, dir);
  }
  // Writable job directories (input/output) outside the engine cwd.
  for (const dir of extraBinds || []) {
    if (typeof dir === 'string' && dir) wrapped.push('--bind-try', dir, dir);
  }
  wrapped.push(
    ...(proc ? ['--proc', '/proc'] : ['--tmpfs', '/proc']),
    '--dev', '/dev',
    '--chdir', workdir,
  );
  // Clear the parent environment first: without --clearenv bubblewrap
  // inherits the bot's full env (token included) and --setenv only adds.
  wrapped.push('--clearenv');
  for (const [name, value] of Object.entries(env)) {
    // Defence in depth: a caller env must never carry a host secret in.
    if (isBlockedChildEnvName(name)) continue;
    wrapped.push('--setenv', name, String(value));
  }
  wrapped.push('--', command, ...args);
  return { command: plan.binary, args: wrapped, cwd: workdir, mode: 'bwrap' };
}

/**
 * Isolation for a Node `fork()` worker that runs sample-derived code in a
 * WASM VM (legacy Logger, Polsec, tamper candidate). A stripped env alone
 * is not a boundary: the child could still read any host file it can name
 * and open network connections. Returns fork options that run the worker
 * under the same bubblewrap boundary as runProcess (cleared env, own
 * /proc or empty tmpfs, fresh /tmp, no network, engine + node_modules
 * read-only), or throws SANDBOX_UNAVAILABLE -- fail closed, no plain fork.
 */
let forkProbeCache = null;
function forkIsolation({ scriptDir, execArgv = [], extraRoBinds = [], setEnv = {}, termux = false } = {}, plan = sandboxPlan()) {
  // Termux mode (explicit operator choice via the CLI): bubblewrap does
  // not exist there, so the legacy child runs under Node's permission
  // model plus the network guard instead -- weaker than bubblewrap and
  // labelled as such, still fail-closed when unavailable. Reads are
  // limited to the engine directories the bubblewrap path would bind
  // read-only: the script dir, the caller's extra binds, and every
  // ancestor node_modules. Writes, child processes, addons, WASI, the
  // inspector and the network are not granted.
  if (termux === true) {
    const candidates = [
      path.join(__dirname, '..', '..', 'Env', 'termux-isolation.js'),
      path.join(process.env.TOOLS_ROOT || path.join(__dirname, '..', '..', 'tools'), 'Env', 'termux-isolation.js'),
      '/app/tools/Env/termux-isolation.js',
    ];
    const target = candidates.find((candidate) => fs.existsSync(candidate));
    if (!target) {
      throw Object.assign(new Error('Termux isolation module (Env/termux-isolation.js) is unavailable on this host'),
        { code: 'SANDBOX_UNAVAILABLE' });
    }
    const readDirs = [scriptDir, path.dirname(target), ...(extraRoBinds || [])];
    let dir = scriptDir ? path.resolve(scriptDir) : null;
    while (dir && dir !== path.dirname(dir)) {
      readDirs.push(path.join(dir, 'node_modules'));
      dir = path.dirname(dir);
    }
    readDirs.push('/app/node_modules');
    return require(target).termuxForkOptions({ readDirs, extraExecArgv: execArgv });
  }
  if (plan.mode !== 'bwrap' || !plan.binary) {
    throw Object.assign(new Error('bubblewrap sandbox is unavailable on this host'),
      { code: 'SANDBOX_UNAVAILABLE' });
  }
  if (!forkProbeCache || forkProbeCache.binary !== plan.binary) {
    const { spawnSync } = require('node:child_process');
    let procMode = null;
    for (const mode of ['proc', 'tmpfs']) {
      try {
        const probe = spawnSync(plan.binary, [
          '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
          ...systemBinds(), '--tmpfs', '/tmp',
          ...(mode === 'proc' ? ['--proc', '/proc'] : ['--tmpfs', '/proc']),
          '--dev', '/dev', '--', '/usr/bin/true',
        ], { timeout: 5000, stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
        if (probe.status === 0) { procMode = mode; break; }
      } catch { /* try the next shape */ }
    }
    forkProbeCache = { binary: plan.binary, procMode };
  }
  if (!forkProbeCache.procMode) {
    throw Object.assign(new Error('bubblewrap sandbox could not start on this host'),
      { code: 'SANDBOX_UNAVAILABLE' });
  }
  const binds = [];
  const seen = new Set();
  const addRo = (dir) => {
    if (!dir || seen.has(dir)) return;
    try { if (!fs.statSync(dir).isDirectory()) return; } catch { return; }
    seen.add(dir);
    binds.push('--ro-bind', dir, dir);
  };
  addRo(scriptDir);
  // Node module resolution from the worker script: every ancestor
  // node_modules that exists (checkout and Docker layouts differ).
  let dir = scriptDir ? path.resolve(scriptDir) : null;
  while (dir && dir !== path.dirname(dir)) {
    addRo(path.join(dir, 'node_modules'));
    dir = path.dirname(dir);
  }
  addRo('/app/node_modules');
  for (const dir of extraRoBinds || []) addRo(dir);
  const args = [
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    ...systemBinds(),
    '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
    ...binds,
    '--tmpfs', '/tmp',
    ...(forkProbeCache.procMode === 'proc' ? ['--proc', '/proc'] : ['--tmpfs', '/proc']),
    '--dev', '/dev', '--chdir', '/tmp',
    '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'NODE_CHANNEL_FD', '3',
    '--setenv', 'NODE_CHANNEL_SERIALIZATION_MODE', 'json',
    // Caller-named non-secret paths/flags only (e.g. TOOLS_ROOT so the
    // legacy Logger child can find Env/ in the Docker layout). Secret-like
    // names are refused even if a caller passes them.
    ...Object.entries(setEnv || {})
      .filter(([name, value]) => /^[A-Z][A-Z0-9_]*$/.test(name) && value !== undefined && value !== null && !isBlockedChildEnvName(name))
      .flatMap(([name, value]) => ['--setenv', name, String(value)]),
    '--', process.execPath, ...execArgv,
  ];
  return { execPath: plan.binary, execArgv: args, cwd: '/tmp' };
}

/**
 * The per-job directory: the input, copied in, and nothing else. The caller deletes
 * it; `destroySandbox()` is exported so the deletion is a named step rather than a
 * stray `rm` in a `finally`.
 */
function createSandboxDir({ inputPath, inputBuffer = null, prefix = 'sandbox-' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (inputPath) fs.copyFileSync(inputPath, path.join(dir, path.basename(inputPath)));
  if (inputBuffer) fs.writeFileSync(path.join(dir, 'input.lua'), inputBuffer, { mode: 0o600 });
  return dir;
}

function destroySandbox(dir) {
  if (!dir) return false;
  try { fs.rmSync(dir, { recursive: true, force: true }); return true; } catch { return false; }
}

/**
 * Evidence that a run reached outside its directory. These are shapes a successful
 * escape leaves behind, not things a normal deobfuscation prints.
 */
const HOST_EVIDENCE = [
  { id: 'passwd', re: /root:[x*]?:0:0:/ },
  { id: 'proc-environ', re: /(?:DISCORD_TOKEN|PASTEFY_TOKEN|GEMINI_API_KEY|GITHUB_TOKEN)\s*=/ },
  { id: 'proc-maps', re: /\/proc\/\d+\/(?:maps|environ|cmdline)/ },
  { id: 'host-env', re: /(?:^|\n)(?:PWD|HOME|USER|PATH)=[^\n]*\n(?:HOME|USER|PATH)=/ },
  { id: 'repo-source', re: /DiscordBot\/(?:src|package\.json)|Deobfuscations\/|node_modules\/(?:discord\.js|ws)\// },
];

/**
 * @returns {{verdict:'clean'|'refused', reasons:string[]}}
 *   `refused` means the run's text is not returned at all — not scrubbed, refused,
 *   because a scrub would still ship a file the sandbox failed to contain.
 */
function scanSandboxResult({ stdout = '', stderr = '', output = '', env = process.env } = {}) {
  const text = [String(stdout), String(stderr), String(output)].join('\n');
  if (!text.trim()) return { verdict: 'clean', reasons: [] };
  const reasons = [];
  if (containsConfiguredSecret(text, env)) reasons.push('configured-secret');
  for (const { id, re } of HOST_EVIDENCE) if (re.test(text)) reasons.push(id);
  return reasons.length ? { verdict: 'refused', reasons } : { verdict: 'clean', reasons: [] };
}

/** One line for the startup report: what the boundary actually is right now. */
function describeSandbox(plan = sandboxPlan()) {
  if (plan.mode === 'bwrap') {
    return `bwrap (own /tmp and the job dir only, engine and /usr read-only, network ${plan.network ? 'on' : 'off'})`;
  }
  return `none (${plan.reason || 'unavailable'}) — engines share the bot's filesystem; see SECURITY.md`;
}

module.exports = {
  detectSandbox, sandboxPlan, wrapInvocation, createSandboxDir, destroySandbox,
  scanSandboxResult, describeSandbox, HOST_EVIDENCE, DEFAULT_ENV,
  forkIsolation, isBlockedChildEnvName, SECRET_ENV_NAME,
};
