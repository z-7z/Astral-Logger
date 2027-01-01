'use strict';

// Termux isolation: the alternative boundary for hosts where bubblewrap
// cannot exist (Android/Termux has no usable user namespaces for it).
//
// This is NOT bubblewrap and is never presented as equal to it. It is a
// real, layered boundary, chosen explicitly by the operator (the CLI
// detects Termux, or `--termux` is passed) and never by the sample:
//
//   1. a disposable child process, in its own process group, killed as a
//      group at the caller's wall-clock timeout;
//   2. a cleared environment (PATH/LANG only) -- no host variables, no
//      tokens, no interpreter hooks ride into the child;
//   3. Node's permission model: filesystem reads are allowed only inside
//      the engine directories handed in here (Env/, Core/src/ for
//      the legacy child, and node_modules). Writes, child processes,
//      native addons, WASI and the inspector are not granted;
//   4. Env/termux-guard.js preloaded into the child (and inherited by
//      its worker threads): the permission model does not cover the
//      network, so net/dns/http/https/http2/dgram/tls/fetch/WebSocket
//      entry points throw instead of connecting, and worker creation
//      cannot smuggle in a replacement execArgv that would drop the
//      permission flags;
//   5. V8 heap and WASM memory caps, same numbers as the bubblewrap path.
//
// What it does not give, stated plainly: no mount/network namespace, no
// private /proc, and the child runs as the same Android app user. A
// native-code escape from the WASM VM would land in a process that can
// still be denied files by the permission model, but it is not the
// kernel boundary bubblewrap provides on Linux. Outside Termux the
// default stays bubblewrap, fail-closed, exactly as before; this module
// is only reached when the operator asked for Termux mode.
//
// If the running Node has no permission model at all, this throws
// DUMPER_SANDBOX_UNAVAILABLE instead of running the sample unisolated.

const fs = require('node:fs');
const path = require('node:path');

/**
 * True when the environment looks like Termux: TERMUX_VERSION is set by
 * Termux itself, and PREFIX points inside the Termux app directory
 * (/data/data/com.termux/files/usr). Either signal is enough; a sample
 * cannot set host environment variables, so it cannot fake this.
 */
function isTermuxEnv(env = process.env) {
  if (!env || typeof env !== 'object') return false;
  if (typeof env.TERMUX_VERSION === 'string' && env.TERMUX_VERSION.trim() !== '') return true;
  const prefix = typeof env.PREFIX === 'string' ? env.PREFIX : '';
  return /(^|\/)com\.termux(\/|$)/.test(prefix);
}

/**
 * The permission-model flag this Node understands. It shipped as
 * --experimental-permission (Node 20-22) and was stabilised as
 * --permission (Node 23+); Termux's nodejs-lts can be either, so ask the
 * runtime instead of guessing from the version number. Null means this
 * Node cannot isolate this way at all.
 */
function permissionFlag() {
  const allowed = process.allowedNodeEnvironmentFlags;
  if (allowed && allowed.has('--permission')) return '--permission';
  if (allowed && allowed.has('--experimental-permission')) return '--experimental-permission';
  return null;
}

function sandboxUnavailable(message) {
  return Object.assign(new Error(message), { code: 'DUMPER_SANDBOX_UNAVAILABLE' });
}

/**
 * Fork options ({execPath, execArgv, cwd}) that run a worker script under
 * the Termux boundary. `readDirs` is the complete filesystem read
 * allowlist: directories that do not exist are dropped, and an empty
 * allowlist is a refusal, not an unrestricted child. `guardPath` defaults
 * to the guard beside this module; it must live inside an allowed
 * directory or the child could not load it.
 */
function termuxForkOptions({ readDirs = [], guardPath = null, extraExecArgv = [] } = {}) {
  const flag = permissionFlag();
  if (!flag) {
    throw sandboxUnavailable(
      'Termux isolation requires a Node.js build with the permission model '
      + '(--permission / --experimental-permission); refusing to run the sample without isolation.');
  }
  const allowed = process.allowedNodeEnvironmentFlags;
  const dirs = [];
  const seen = new Set();
  for (const dir of readDirs) {
    if (typeof dir !== 'string' || !dir) continue;
    let real;
    try { real = fs.realpathSync(dir); } catch { continue; }
    try { if (!fs.statSync(real).isDirectory()) continue; } catch { continue; }
    if (seen.has(real)) continue;
    seen.add(real);
    dirs.push(real);
  }
  if (!dirs.length) {
    throw sandboxUnavailable('Termux isolation has no readable engine directory; refusing to run the sample without isolation.');
  }
  const guard = guardPath || path.join(__dirname, 'termux-guard.js');
  let realGuard;
  try { realGuard = fs.realpathSync(guard); } catch {
    throw sandboxUnavailable('Termux network guard (Env/termux-guard.js) is missing; refusing to run the sample without isolation.');
  }
  if (!dirs.some((dir) => realGuard === dir || realGuard.startsWith(dir + path.sep))) {
    throw sandboxUnavailable('Termux network guard is outside the readable engine directories; refusing to run the sample without isolation.');
  }
  const execArgv = [
    flag,
    // Worker threads are how the Luau child runs the VM; they inherit
    // these flags (and the guard preload) unless given a replacement
    // execArgv, which the guard strips.
    '--allow-worker',
    ...dirs.map((dir) => `--allow-fs-read=${dir}`),
  ];
  // Explicit denials where this Node spells them; the permission model
  // already withholds these grants, naming them keeps a future default
  // change from silently widening the boundary.
  for (const denial of ['--no-allow-child-process', '--no-allow-addons', '--no-allow-wasi', '--no-allow-inspector']) {
    if (allowed && allowed.has(denial)) execArgv.push(denial);
  }
  execArgv.push('--require', realGuard, ...extraExecArgv);
  return { execPath: process.execPath, execArgv, cwd: dirs[0], termux: true };
}

/** The cleared child environment for Termux mode: PATH and LANG, nothing else. */
function termuxChildEnv(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    // Windows children still get a cleared environment, but Node and the
    // WASM runtime need SystemRoot/TEMP to exist at all there.
    const out = { PATH: env.PATH || '', LANG: 'C.UTF-8' };
    for (const name of ['SystemRoot', 'TEMP', 'TMP']) {
      if (typeof env[name] === 'string' && env[name]) out[name] = env[name];
    }
    return out;
  }
  const prefix = env && typeof env.PREFIX === 'string' && /(^|\/)com\.termux(\/|$)/.test(env.PREFIX)
    ? env.PREFIX.replace(/\/+$/, '')
    : null;
  return {
    PATH: prefix ? `${prefix}/bin:/usr/bin:/bin` : '/usr/bin:/bin',
    LANG: 'C.UTF-8',
  };
}

module.exports = { isTermuxEnv, permissionFlag, termuxForkOptions, termuxChildEnv };
