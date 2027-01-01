'use strict';

// Preloaded (--require) into every Termux-mode child process, and
// inherited by its worker threads through the shared execArgv.
//
// Node's permission model covers the filesystem, child processes,
// addons, WASI and the inspector -- but not the network. This guard is
// the network half of the Termux boundary: every outbound entry point a
// JS-level escape could reach throws ERR_NETWORK_DISABLED instead of
// connecting. It also pins worker creation to the inherited execArgv,
// because a worker started with a replacement execArgv would otherwise
// drop the permission flags and this preload (that is exactly what
// Node's --allow-worker security warning is about).
//
// The sample itself runs inside a WASM VM with no JS surface; this is
// defence in depth for the process around it, not the only wall.

function networkDisabled() {
  throw Object.assign(
    new Error('network access is disabled in Termux isolation'),
    { code: 'ERR_NETWORK_DISABLED' });
}
function rejectedNetwork() {
  return Promise.reject(Object.assign(
    new Error('network access is disabled in Termux isolation'),
    { code: 'ERR_NETWORK_DISABLED' }));
}

// Patch a module's entry points in place. Modules are required lazily by
// name so a stripped Node build missing one surface cannot break startup;
// a surface that does not exist cannot be used to connect either.
function deny(moduleName, methods) {
  let mod;
  try { mod = require(moduleName); } catch { return; }
  for (const method of methods) {
    try {
      if (typeof mod[method] === 'function') mod[method] = networkDisabled;
    } catch { /* frozen export: the permission model still applies */ }
  }
}

deny('node:net', ['connect', 'createConnection', 'createServer']);
deny('node:tls', ['connect', 'createServer']);
deny('node:dgram', ['createSocket']);
deny('node:http', ['request', 'get', 'createServer']);
deny('node:https', ['request', 'get', 'createServer']);
deny('node:http2', ['connect', 'createServer', 'createSecureServer']);

// DNS is exfiltration even without a socket of one's own.
try {
  const dns = require('node:dns');
  for (const method of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny',
    'resolveCname', 'resolveMx', 'resolveNs', 'resolvePtr', 'resolveSoa',
    'resolveSrv', 'resolveTxt', 'reverse']) {
    try { if (typeof dns[method] === 'function') dns[method] = networkDisabled; } catch { /* frozen */ }
  }
  if (dns.promises) {
    for (const method of Object.keys(dns.promises)) {
      try {
        if (typeof dns.promises[method] === 'function') dns.promises[method] = rejectedNetwork;
      } catch { /* frozen */ }
    }
  }
} catch { /* no dns module: nothing to deny */ }

// Globals that bypass the modules above.
try { globalThis.fetch = rejectedNetwork; } catch { /* read-only global */ }
try {
  globalThis.WebSocket = class WebSocket {
    constructor() { networkDisabled(); }
  };
} catch { /* read-only global */ }

// Pin workers to the inherited execArgv (permission flags + this guard).
// The engine's own workers pass workerData/env/resourceLimits only; a
// caller-supplied execArgv is dropped, never honoured.
try {
  const workerThreads = require('node:worker_threads');
  const RealWorker = workerThreads.Worker;
  class GuardedWorker extends RealWorker {
    constructor(filename, options = {}) {
      const pinned = { ...(options || {}) };
      delete pinned.execArgv;
      super(filename, pinned);
    }
  }
  workerThreads.Worker = GuardedWorker;
} catch { /* worker_threads unavailable: the VM child cannot start either */ }
