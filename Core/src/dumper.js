'use strict';

/**
 * Environment Logger / Dumper front-end.
 *
 * This runs the uploaded script inside an isolated Lua VM (wasmoon = Lua 5.4
 * compiled to WebAssembly) together with Astral, an "environment logger" that
 * builds a *fake* Roblox environment (proxy `game`, `workspace`, `Instance`,
 * `Enum`, ...) and records everything the script touches, then prints the
 * recorded calls back as Luau source.
 *
 * Important, and deliberately surfaced to the end user:
 * `--dump` output is generated from the script's OBSERVED BEHAVIOUR, not by
 * decompiling it. It is not the original source, and a script that never runs
 * (syntax error, an executor-only guard, an empty top level) produces nothing.
 *
 * Isolation: wasmoon's Lua has its own virtual filesystem. There is no host
 * filesystem access (verified: /etc/passwd and the repo are invisible from
 * inside), no sockets, and no Roblox. `os.execute` is compiled out of the
 * wasm build. Note that `os.exit` inside the target still terminates that VM
 * instance — we run one fresh engine per request and never reuse it, so the
 * blast radius is the single throw-away VM.
 */

const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DUMPER_PROGRESS_STAGES = new Set([
  'Starting sandbox',
  'Hooking environment',
  'Executing script',
  'Capturing dumped output',
]);
// Kolenv ships as a standalone tool under Env/ (like Clyde/ and MoonSec/), not
// as a bot-internal asset, so it can also be run by hand:
//   lua Env/Kolenv.lua input.lua output.luau
//
// Deployment note: a source checkout keeps Env/ at ../../Env, but the Docker
// image copies only Core/src to /app/src and places the tool at
// /app/tools/Env. Resolving a single hard-coded path therefore made `.dump`
// report DUMPER_UNAVAILABLE on Railway/Render even though the files shipped.
// Candidates are tried in order; the first one that exists wins.
const DUMPER_CANDIDATES = (process.env.DUMPER_SCRIPT ? [process.env.DUMPER_SCRIPT] : []).concat([
  path.join(REPO_ROOT, 'Env', 'ArenaEnv.lua'),
  path.join(REPO_ROOT, 'Env', 'Kolenv.lua'),
  path.join(process.env.TOOLS_ROOT || path.join(REPO_ROOT, 'tools'), 'Env', 'ArenaEnv.lua'),
  path.join(process.env.TOOLS_ROOT || path.join(REPO_ROOT, 'tools'), 'Env', 'Kolenv.lua'),
  '/app/tools/Env/ArenaEnv.lua',
  '/app/tools/Env/Kolenv.lua',
  path.join(__dirname, '..', 'vendor', 'dumper', 'kolenv.lua'),
]);

const COMPAT_CANDIDATES = (process.env.DUMPER_COMPAT ? [process.env.DUMPER_COMPAT] : []).concat([
  path.join(REPO_ROOT, 'Env', 'compat.lua'),
  path.join(process.env.TOOLS_ROOT || path.join(REPO_ROOT, 'tools'), 'Env', 'compat.lua'),
  '/app/tools/Env/compat.lua',
]);

function resolveFirstExisting(candidates) {
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // unreadable candidate: keep looking
    }
  }
  return candidates[0];
}

const DUMPER_SCRIPT = resolveFirstExisting(DUMPER_CANDIDATES);

// The Luau backend runs in its own worker and is resolved lazily, just like
// the optional layer unwrapper. Both checkout and container layouts work.
const LUAU_DUMPER_CANDIDATES = [
  path.join(REPO_ROOT, 'Env', 'luau-dumper.js'),
  path.join(process.env.TOOLS_ROOT || path.join(REPO_ROOT, 'tools'), 'Env', 'luau-dumper.js'),
  '/app/tools/Env/luau-dumper.js',
];
function dumpWithLuau(source, options) {
  // `exploreCallbacks` used to be legacy-only. Both backends can now replay a
  // registered callback, so the Luau path treats the flag as a request for its
  // isolated synthetic-event exploration and says so in the diagnostics.
  const normalized = options.exploreCallbacks && !options.exploreEvents
    ? {...options, exploreEvents: true}
    : options;
  const exploreAlias = normalized !== options;
  const target = resolveFirstExisting(LUAU_DUMPER_CANDIDATES);
  let backend;
  try { backend = require(target); }
  catch (cause) { throw Object.assign(new Error(`Astral Luau backend is unavailable at ${target}: ${cause && cause.message ? cause.message : cause}`), {code: 'DUMPER_UNAVAILABLE', cause}); }
  return Promise.resolve(backend.dumpLuau(source, normalized)).then((result) => {
    if (exploreAlias && result && result.stats && result.stats.diagnostics) {
      result.stats.diagnostics.exploreCallbacks = 'aliased-to-exploreEvents';
    }
    return result;
  });
}

// The Luau chain lives beside Kolenv (Env/), which the Docker image ships at
// /app/tools/Env while the bot code runs from /app/src. Pointing a relative
// require at the source-checkout layout therefore threw MODULE_NOT_FOUND at
// startup and took the whole bot down — not just `.dump`. Resolve it by
// candidate instead, and require it lazily so a missing file only disables the
// extra unwrapping.
const CHAIN_CANDIDATES = (process.env.DUMPER_CHAIN ? [process.env.DUMPER_CHAIN] : []).concat([
  path.join(REPO_ROOT, 'Env', 'luau-chain.js'),
  path.join(process.env.TOOLS_ROOT || path.join(REPO_ROOT, 'tools'), 'Env', 'luau-chain.js'),
  '/app/tools/Env/luau-chain.js',
]);

const DIAGNOSIS_CANDIDATES = (process.env.DUMPER_DIAGNOSIS ? [process.env.DUMPER_DIAGNOSIS] : []).concat([
  path.join(REPO_ROOT, 'Env', 'error-diagnosis.js'),
  path.join(process.env.TOOLS_ROOT || path.join(REPO_ROOT, 'tools'), 'Env', 'error-diagnosis.js'),
  '/app/tools/Env/error-diagnosis.js',
]);

let diagnosisModule;
function loadDiagnosisModule() {
  if (diagnosisModule !== undefined) return diagnosisModule;
  try {
    diagnosisModule = require(resolveFirstExisting(DIAGNOSIS_CANDIDATES));
  } catch {
    diagnosisModule = null;
  }
  return diagnosisModule;
}

let chainModule;
let chainLoadError = null;
function loadChainModule() {
  if (chainModule) return chainModule;
  if (chainLoadError) return null;
  const target = resolveFirstExisting(CHAIN_CANDIDATES);
  try {
    chainModule = require(target);
    return chainModule;
  } catch (error) {
    chainLoadError = error;
    return null;
  }
}
// Compatibility shim: fills the gaps between a stock Lua VM and the Luau/Roblox
// surface obfuscated scripts assume (loadstring, typeof, bit32, task, ...).
// Loaded before Kolenv so its globals are visible through Kolenv's sandbox.
const COMPAT_SCRIPT = resolveFirstExisting(COMPAT_CANDIDATES);

// wasmoon is required lazily so that a checkout without the optional wasm
// runtime still boots the bot; only `.dump` becomes unavailable.
function loadLuaFactory() {
  try {
    // eslint-disable-next-line global-require
    return require('wasmoon').LuaFactory;
  } catch (error) {
    throw Object.assign(
      new Error(`Environment dumper runtime is not installed (wasmoon): ${error.message}`),
      { code: 'DUMPER_UNAVAILABLE', cause: error },
    );
  }
}

/**
 * Kolenv is published in a prettified form whose Luau-only syntax some Lua
 * builds reject. It parses cleanly as Lua 5.1, so no rewriting is needed today;
 * this hook exists so a future vendored revision can be normalised in one place.
 */
function prepareDumperSource(source) {
  return source;
}

// Installed after compat.lua and before Kolenv. Obuscators like Clyde Maximum
// do not touch the Roblox environment at top level: they decode an inner VM into
// a *source string* and hand it to load()/loadstring() at runtime. Capturing
// those strings is often the only observable behaviour worth reporting, and for
// Maximum it yields the entire 161 KB decoded payload.
const CAPTURE_HOOK = `
__dumperCaptured = {}
local __realLoad = load
local __realLoadstring = loadstring
-- Only text is compiled here. A Lua 5.4 binary chunk is machine code for the VM:
-- it cannot be read by the recorder around it, and a chunk assembled by hand is
-- the one kind of input that can reach the interpreter's own bugs. Source is a
-- string, so every sample that decodes itself to source still arrives.
local function __textMode(source, mode)
  if type(source) == "string" and #source > 0 and string.byte(source, 1) == 27 then
    return nil, "binary chunks are not executed here"
  end
  if type(mode) == "string" and string.find(mode, "b", 1, true) then mode = "t" end
  return mode or "t"
end
local function __capture(source, name, fn, mode, env)
  local textMode, why = __textMode(source, mode)
  if textMode == nil then return nil, why end
  if type(source) == "string" and #source > 64 then
    table.insert(__dumperCaptured, source)
  end
  -- An explicit nil environment is not the same as none: Lua 5.4 sets the
  -- chunk's _ENV to whatever is passed, so a nil fourth argument would leave
  -- every name in the loaded chunk resolving against nil.
  local ok, result
  if env == nil then
    ok, result = pcall(fn, source, name, textMode)
  else
    ok, result = pcall(fn, source, name, textMode, env)
  end
  if not ok then return nil, result end
  return result
end
load = function(source, name, mode, env) return __capture(source, name, __realLoad, mode, env) end
if type(__realLoadstring) == "function" then
  loadstring = function(source, name) return __capture(source, name, __realLoadstring) end
end
`;

const HELPERS = `
local __flush = io and io.write or print
`;

function buildHarness(source) {
  // The target is embedded as a Lua long-bracket literal. A `]=]` sequence in
  // the payload could close it early, so bump the level until it cannot.
  let equals = '=';
  while (source.includes(`]${equals}]`)) equals += '=';
  return `${HELPERS}
local __target = [${equals}[
${source}
]${equals}]
local __compiled, __err = load(__target, "@dump_target")
if not __compiled then
  return "COMPILE_ERROR:" .. tostring(__err)
end
return "OK"
`;
}

/**
 * @returns {Promise<{source: string, stats: object, log: string[]}>}
 */
async function dumpEnvironmentInProcess(source, options = {}) {
  if (options.runtime === 'legacy' && (options.trace || options.profile || options.scheduler || options.compat || options.executor || options.decodeSurface)) {
    throw Object.assign(new Error('Trace, profiles, and deterministic scheduling require the Luau runtime.'), {code: 'DUMPER_OPTION_UNSUPPORTED'});
  }
  if (options.exploreEvents && options.runtime === 'legacy') throw Object.assign(new Error('Isolated exploration requires Luau.'), {code: 'DUMPER_OPTION_UNSUPPORTED'});
  // The executor surface lives in the Luau runtime: the Lua 5.4 environment has its own
  // answers and does not take a name, so asking for one selects the backend that does.
  if (options.executor && !options.runtime) options = {...options, runtime: 'luau'};
  // A file that asks which client it is in is the case this surface exists for, so it is
  // enabled without a flag: the identity the file itself asks for is tried first, then the
  // shipped names. Explicit `--legacy` and `--executor off` are left alone.
  if (options.executor === undefined && options.runtime !== 'legacy' && looksLikeClientCheck(source)) {
    options = {...options, runtime: 'luau', executor: 'auto'};
  }
  if (options.runtime !== 'legacy' && options.executor === undefined) {
    const route = decodeRoute(source);
    if (route) {
      options = {...options, runtime: 'luau',
        ...(route === 'decode-surface' ? {decodeSurface: true} : {})};
    } else if (executorApiRoute(source)) {
      // Executor APIs with no identity gate are observed on the Luau backend,
      // where the simulated surface lives; no client name is claimed.
      options = {...options, runtime: 'luau', executorApiSurface: true};
    }
  }
  // Termux mode: the Luau backend isolates its own child under the Node
  // permission model, so it is the default there too. The legacy WASM
  // backend runs in this process, so in Termux mode it is only allowed
  // inside the already-isolated legacy child (termuxChild, set by
  // dumper-child.js itself) -- never in the CLI/host process.
  if (options.termux === true && options.runtime !== 'legacy') return dumpWithLuau(source, options);
  if (options.termux === true && options.termuxChild !== true) {
    throw Object.assign(new Error('Legacy dumper in Termux mode runs only inside its isolated child process.'),
      {code: 'DUMPER_SANDBOX_UNAVAILABLE'});
  }
  if ((options.termux !== true && String(process.env.ARENA_ENV_OS_SANDBOX || 'required').trim().toLowerCase() === 'required') || options.runtime === 'luau' || options.exploreEvents || options.trace || options.profile || options.scheduler || options.compat) return dumpWithLuau(source, options);
  if (options.runtime && options.runtime !== 'legacy') throw Object.assign(new Error('Unknown dumper runtime.'), {code: 'DUMPER_UNAVAILABLE'});
  const stage = (name) => { try { options.onStage?.(name); } catch {} };
  stage('Starting sandbox');
  const LuaFactory = loadLuaFactory();
  const dumperPath = options.dumperScript || DUMPER_SCRIPT;
  let dumperSource;
  try {
    dumperSource = await fs.promises.readFile(dumperPath, 'utf8');
  } catch (error) {
    throw Object.assign(
      new Error(`Environment dumper script is missing at ${dumperPath}`),
      { code: 'DUMPER_UNAVAILABLE', cause: error },
    );
  }

  const engine = await new LuaFactory().createEngine();
  try {
    const logs = [];
    try {
      // Keep the VM's own chatter out of the user-facing result.
      engine.global.set('print', (...args) => logs.push(args.join('\t')));
      engine.global.set('warn', (...args) => logs.push(args.join('\t')));
    } catch {
      // Older wasmoon builds may not allow rebinding; harmless.
    }

    const FS = engine.cmodule?.module?.FS;
    if (!FS) {
      throw Object.assign(new Error('Environment dumper filesystem is unavailable.'), { code: 'DUMPER_UNAVAILABLE' });
    }

    // 1. Compile-check the target first so a syntax error becomes a clear
    //    message instead of a silent empty dump.
    const originalSource = source;
    let loopGuardModule = null;
    try { loopGuardModule = require(path.join(__dirname, '..', '..', 'Env', 'loop-guard')); } catch { loopGuardModule = null; }
    const loopInstrumentation = options.loopGuard === false
      ? { source, instrumented: false, loops: 0, skipped: 0, reason: 'disabled' }
      : loopGuardModule
        ? loopGuardModule.instrumentLoops(source)
        : { source, instrumented: false, loops: 0, skipped: 0, reason: 'unavailable' };
    if (loopInstrumentation.instrumented) source = loopInstrumentation.source;
    const check = await runScript(engine, buildHarness(source), options);
    if (typeof check === 'string' && check.startsWith('COMPILE_ERROR:')) {
      if (options.runtime === 'legacy') {
        throw Object.assign(new Error('Lua 5.4 parse error: ' + check.slice('COMPILE_ERROR:'.length).trim()), { code: 'SYNTAX_INVALID' });
      }
      // Luau-only input must execute in an actual Luau VM, not be rewritten or
      // treated as Lua 5.4. Legacy-compatible input keeps the existing logger.
      return dumpWithLuau(source, options);
    }

    // 2. Make the target reachable, then load the compat shim, then Kolenv.
    //    Order matters: Kolenv's entry point is `proxyTable.dump_file(arg[1])`,
    //    so `arg` must already point at the target before it is evaluated, and
    //    the shim must be in place before any script touches the VM.
    FS.writeFile('/target.lua', source);
    engine.global.set('arg', ['/target.lua', '/out.lua']);
    engine.global.set('__arena_explore_callbacks', options.exploreCallbacks === true);
    engine.global.set('__arena_loop_instrumented', loopInstrumentation.instrumented === true);
    // Give the in-process guard a deadline inside the host timeout so a runaway
    // loop ends with a bounded partial trace instead of a killed run.
    engine.global.set('__arena_loop_time_budget', Math.max(0.15, ((options.timeoutMs || 3000) / 1000) * 0.6));

    // Capture hook goes in between: after compat (so load/loadstring exist) and
    // before Kolenv (which runs the target immediately).
    await runScript(engine, CAPTURE_HOOK, options);
    // AST work is bounded in a separate worker; failure merely omits snippets.
    try {
      const { callbackTableAsync } = require(path.join(path.dirname(dumperPath), 'callback-sources.js'));
      const table = await callbackTableAsync(source, Math.min(options.timeoutMs || 3000, 3000));
      await runScript(engine, `__arena_callback_map = ${table}`, options);
    } catch { /* optional; never guess a callback body */ }

    for (const scriptPath of [options.compatScript || COMPAT_SCRIPT, dumperPath]) {
      let chunk;
      try {
        chunk = await fs.promises.readFile(scriptPath, 'utf8');
      } catch (error) {
        if (scriptPath === (options.compatScript || COMPAT_SCRIPT)) continue; // shim is optional
        throw Object.assign(new Error('Environment dumper script is missing.'), { code: 'DUMPER_UNAVAILABLE', cause: error });
      }
      if (scriptPath === dumperPath) {
        stage('Hooking environment');
        stage('Executing script');
      }
      await runScript(engine, prepareDumperSource(chunk), options);
    }

    let output = '';
    try {
      output = FS.readFile('/out.lua', { encoding: 'utf8' }) || '';
    } catch {
      output = '';
    }

    // Never fall back to the logger's own diagnostics: those are dumper status
    // lines ("input: normalize", "done: lines=0"), not generated Luau. An empty
    // /out.lua means the script had no observable behaviour, and the caller turns
    // that into an explicit DUMPER_EMPTY instead of shipping a misleading file.
    const stats = parseStats(logs);
    const legacyRuntimeError = /^-- Runtime: (.+)$/m.exec(output);
    const diagnosisModuleForRun = legacyRuntimeError ? loadDiagnosisModule() : null;
    if (diagnosisModuleForRun) {
      stats.diagnosis = diagnosisModuleForRun.diagnoseRuntimeError({ message: legacyRuntimeError[1], runtime: 'lua54', source: originalSource });
    }
    // One place builds the public loop-guard record so legacy and Luau report
    // the same keys; a caller that only sees `stats.loopGuard` can tell whether
    // the run was bounded by injection or by the wall clock.
    const loopGuardRecord = () => ({
      instrumented: loopInstrumentation.instrumented === true,
      loops: loopInstrumentation.loops || 0,
      skipped: loopInstrumentation.skipped || 0,
      reason: loopInstrumentation.reason || null,
      sourceRewritten: loopInstrumentation.instrumented === true && source !== originalSource,
    });
    stats.loopGuard = loopGuardRecord();

    // 3. If the logger observed nothing, the script may still have built source
    //    at runtime and handed it to load()/loadstring(). That is the case for
    //    every Clyde Maximum sample: the outer stub only decodes a 161 KB inner
    //    VM and runs it, so the Roblox environment is never touched.
    let recoveredFrom = 'logger';
    let layers = null;
    if (!output.trim()) {
      const payload = await captureRuntimePayload(source, options);
      if (payload) {
        output = payload;
        recoveredFrom = 'runtime-load';

        // The captured payload is usually not the final source: it is another
        // loader that decodes the next layer. Those layers are Luau (digit
        // separators, 0b literals) and need a real Luau VM, so keep unwrapping
        // there while it remains purely data-driven.
        //
        // Everything here is optional. If the chain module or the Luau runtime is
        // missing (a stripped image, an npm install without optional deps), `.dump`
        // must still return the payload it already recovered.
        const chainMod = loadChainModule();
        if (chainMod) {
          try {
            const chain = await chainMod.unwrapLayers(payload, { maxLayers: options.maxLayers || 12 });
            const first = chainMod.assessReadability(payload);
            const best = chainMod.assessReadability(chain.source);

            // Only replace the payload when unwrapping actually produced readable
            // source. If every layer is still an encoded decoder, the honest answer
            // is the layer we already have plus a clear explanation — not a bigger
            // blob pretending to be a result.
            if (chain.layers.length && best.readable && !first.readable) {
              output = chain.source;
              recoveredFrom = 'runtime-chain';
              layers = { count: chain.layers.length, sizes: chain.layers.map((l) => l.bytes), stopped: chain.stopped, readable: true };
            } else {
              layers = {
                count: chain.layers.length,
                sizes: chain.layers.map((l) => l.bytes),
                stopped: chain.stopped,
                readable: false,
                blocked: best.hints,
              };
            }
          } catch (error) {
            if (options.debug) options.debug(`luau chain failed: ${error.message}`);
          }
        } else if (options.debug) {
          options.debug(`luau chain unavailable: ${chainLoadError && chainLoadError.message}`);
        }
      }
    }

    stage('Capturing dumped output');
    return { source: output.trim(), stats, log: logs, recoveredFrom, layers };
  } finally {
    try { engine.global.close(); } catch { /* VM may already be terminated */ }
  }
}

async function runScript(engine, source, options) {
  const timeout = options.timeoutMs || 45000;
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('dumper timed out'), { code: 'ETIMEDOUT' })), timeout);
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([engine.doString(source), timeoutPromise]);
  } catch (error) {
    if (error.code === 'ETIMEDOUT') throw error;
    // A failure inside the *target* is expected and recorded by Kolenv as a
    // Runtime comment; only surface a real harness problem.
    if (/Program terminated/.test(String(error.message || ''))) {
      throw Object.assign(new Error('the script called os.exit and terminated the dumper VM'), { code: 'DUMPER_TERMINATED' });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pulls the largest runtime-compiled chunk out of the VM, ignoring the input
 * itself (which the harness also loads). Returns null when nothing was built.
 */
/**
 * Second pass: run the target in a FRESH VM with only the compat shim and a
 * capture hook on load()/loadstring() — no logger, no fake Roblox. Obfuscators
 * that unpack an inner VM at runtime decode it into a plain source string and
 * hand it straight to the loader, so this sees the real payload.
 *
 * The input itself is always among the captured chunks (the harness loads it),
 * and integrity probes are tiny, so both are filtered out.
 */
async function captureRuntimePayload(source, options = {}) {
  const LuaFactory = loadLuaFactory();
  const engine = await new LuaFactory().createEngine();
  try {
    const logs = [];
    try {
      engine.global.set('print', (...args) => logs.push(args.join('\t')));
    } catch {
      // ignore
    }
    await runScript(engine, 'arg = nil', options);

    for (const candidate of [options.compatScript || COMPAT_SCRIPT]) {
      try {
        await runScript(engine, await fs.promises.readFile(candidate, 'utf8'), options);
      } catch {
        // the shim is optional
      }
    }
    await runScript(engine, CAPTURE_HOOK, options);

    // Load and run the target. Failures are expected (the script wants Roblox);
    // whatever it decoded before failing is still worth reporting.
    let eq = '=';
    while (source.includes(`]${eq}]`)) eq += '=';
    const runner = `
      local ok, err = pcall(function()
        local chunk = load([${eq}[
  ${source}
  ]${eq}], "@dump_target")
        if chunk then chunk() end
      end)
      return tostring(ok) .. "|" .. tostring(err)
    `;
    try {
      const outcome = await runScript(engine, runner, options);
      if (options.debug) options.debug(`runtime pass: ${String(outcome).slice(0, 200)}`);
    } catch (error) {
      if (options.debug) options.debug(`runtime pass threw: ${error.message}`);
    }

    return await readCapturedChunks(engine, source, options.debug);
  } finally {
    try { engine.global.close(); } catch { /* VM may already be terminated */ }
  }
}

async function readCapturedChunks(engine, originalSource, debug) {
  let count = 0;
  try {
    count = Number(await engine.doString('return #__dumperCaptured'));
  } catch {
    return null;
  }
  if (!count) return null;

  let best = '';
  if (debug) debug(`captured ${count} chunk(s), input len ${originalSource.length}`);
  for (let i = 1; i <= count; i++) {
    let value;
    try {
      value = await engine.doString(`return __dumperCaptured[${i}]`);
    } catch {
      continue;
    }
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (debug) debug(`chunk ${i}: len=${trimmed.length} sameAsInput=${trimmed === originalSource.trim()}`);
    if (trimmed === originalSource.trim()) continue;
    // Tiny chunks are usually integrity probes ("return 947"), not payloads.
    if (trimmed.length < 512) continue;
    if (trimmed.length > best.length) best = trimmed;
  }
  return best || null;
}

function parseStats(logs) {
  const stats = { lines: 0, remotes: 0, strings: 0 };
  for (const line of logs) {
    const match = /^done: lines=(\d+) remotes=(\d+) strings=(\d+)/.exec(String(line).trim());
    if (match) {
      stats.lines = Number(match[1]);
      stats.remotes = Number(match[2]);
      stats.strings = Number(match[3]);
    }
  }
  return stats;
}

// Luau has its own disposable, capped child. The legacy/auto path also needs
// an outer process: a synchronous infinite WASM loop cannot be interrupted by
// Promise.race on the bot's own event loop.
// The marker this module uses to decide whether a rescue is worth a run. A file that
// only prints the identity is left alone; a file that compares it is the case here.
const CAPTURED = /(?:Astral|Arena)(?: Env)?: source passed to loadstring/;

function looksLikeClientCheck(source) {
  if (typeof source !== 'string') return false;
  try {
    return require(path.join(REPO_ROOT, 'Env', 'executor-profile.js')).wantsClientIdentity(source);
  } catch {
    return false;
  }
}

// Decode-interface use is not an identity check: the file calls
// crypt.base64decode / base64_decode / syn.crypt... / lz4decompress (or
// defers its loader to a frame signal, or decodes through EncodingService)
// and expects arithmetic, not a client name. Those shapes are observed on
// the Luau backend, where the decode surface is real; no executor identity
// is claimed for them.
function decodeRoute(source) {
  if (typeof source !== 'string') return null;
  try {
    const profile = require(path.join(REPO_ROOT, 'Env', 'executor-profile.js'));
    if (profile.wantsDecodeSurface(source)) return 'decode-surface';
    if (profile.wantsLuauDecodeRoute(source)) return 'luau-decode';
  } catch { /* detection is best-effort; the legacy path still runs */ }
  return null;
}

function executorApiRoute(source) {
  if (typeof source !== 'string') return false;
  try {
    return require(path.join(REPO_ROOT, 'Env', 'executor-profile.js'))
      .wantsExecutorApiSurface(source);
  } catch { return false; }
}

function capturedDynamicSource(text) {
  return typeof text === 'string' && CAPTURED.test(text);
}

async function dumpPrimary(source, options = {}) {
  // Unset means required, matching luau-dumper and the production image:
  // the legacy WASM backend is an explicit operator opt-out ('off'/'auto'),
  // never the accidental default when a host variable is lost.
  const osSandboxMode = String(process.env.ARENA_ENV_OS_SANDBOX || 'required').trim().toLowerCase();
  // Termux mode is the operator's explicit alternative boundary (Node
  // permission model + network guard, weaker than bubblewrap): the Luau
  // backend is the default there, and explicit legacy runs in its own
  // isolated child below instead of being refused for lack of bubblewrap.
  const termux = options.termux === true;
  if (!termux && osSandboxMode === 'required' && options.runtime === 'legacy') {
    throw Object.assign(new Error('Legacy dumper is disabled when Luau OS isolation is required.'), {code:'DUMPER_SANDBOX_UNAVAILABLE'});
  }
  if (typeof source !== 'string' || Buffer.byteLength(source, 'utf8') > 4 * 1024 * 1024) {
    throw Object.assign(new Error('Input exceeds the dumper limit.'), {code: 'DUMPER_INPUT_LIMIT'});
  }
  if (options.dumperScript && !require('node:fs').existsSync(options.dumperScript)) {
    throw Object.assign(new Error(`Astral dumper script is unavailable at ${options.dumperScript}`), {code: 'DUMPER_UNAVAILABLE'});
  }
  if (termux ? options.runtime !== 'legacy'
    : (osSandboxMode === 'required' || options.runtime === 'luau' || options.exploreEvents || options.trace || options.profile || options.scheduler || options.compat || options.executor || options.decodeSurface || options.executorApiSurface)) {
    // Required mode already runs the Luau backend in its own bubblewrap
    // child. Routing through the legacy fork first only added a second
    // sandbox whose --clearenv dropped TOOLS_ROOT, so in the Docker layout
    // (Env at /app/tools/Env, code at /app/src) the child could not resolve
    // luau-dumper.js and every .l failed DUMPER_UNAVAILABLE with no file.
    return dumpEnvironmentInProcess(source, options);
  }
  const timeout = Math.max(1, Math.min(Number(options.timeoutMs) || 45000, 120000));
  const forwarded = {};
  for (const key of ['timeoutMs', 'runtime', 'exploreCallbacks', 'exploreEvents', 'trace', 'profile', 'scheduler', 'compat', 'dumperScript', 'compatScript', 'maxLayers', 'loopGuard', 'executor', 'executorVersion', 'decodeSurface', 'executorApiSurface', 'termux']) {
    if (options[key] !== undefined) forwarded[key] = options[key];
  }
  const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
  if (termux) {
    // Scrubbed like the Luau child: PATH (Termux prefix first) and LANG
    // only -- no host variables ride into the legacy child either.
    const prefix = typeof process.env.PREFIX === 'string' && /(^|\/)com\.termux(\/|$)/.test(process.env.PREFIX)
      ? process.env.PREFIX.replace(/\/+$/, '') : null;
    if (prefix) env.PATH = `${prefix}/bin:/usr/bin:/bin`;
  } else {
    for (const key of ['TOOLS_ROOT', 'DUMPER_SCRIPT', 'DUMPER_COMPAT', 'DUMPER_CHAIN', 'ARENA_ENV_OS_SANDBOX']) if (process.env[key]) env[key] = process.env[key];
  }
  const stage = (name) => { try { options.onStage?.(name); } catch {} };
  const startedAt = Date.now();
  const legacy = await new Promise((resolve, reject) => {
    // Even the explicit legacy opt-out runs inside bubblewrap: env
    // stripping alone leaves the WASM child the host filesystem/network.
    let isolation;
    try {
      isolation = require('./sandbox').forkIsolation({
        scriptDir: __dirname,
        termux,
        execArgv: ['--max-old-space-size=192', '--wasm-max-mem-pages=4096'],
        // The legacy harness reads Env/ (ArenaEnv, compat, loop guard)
        // beside the bot tree in a checkout, under TOOLS_ROOT in Docker.
        setEnv: Object.fromEntries(['TOOLS_ROOT', 'DUMPER_SCRIPT', 'DUMPER_COMPAT', 'DUMPER_CHAIN', 'ARENA_ENV_OS_SANDBOX'].filter(k => env[k]).map(k => [k, env[k]])),
        extraRoBinds: [
          path.join(REPO_ROOT, 'Env'),
          path.join(process.env.TOOLS_ROOT || path.join(REPO_ROOT, 'tools'), 'Env'),
          ...(process.env.DUMPER_SCRIPT ? [path.dirname(process.env.DUMPER_SCRIPT)] : []),
        ],
      });
    } catch (cause) {
      throw Object.assign(new Error('Legacy dumper sandbox is unavailable on this host.'),
        { code: 'DUMPER_SANDBOX_UNAVAILABLE', cause });
    }
    const child = fork(path.join(__dirname, 'dumper-child.js'), [], {
      ...isolation, env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: process.platform !== 'win32',
    });
    let finished = false;
    const timer = setTimeout(() => done(Object.assign(new Error('Dumper timed out; no complete trace is available.'), {code: 'ETIMEDOUT'})), timeout);
    function done(error, value) {
      if (finished) return;
      finished = true; clearTimeout(timer);
      if (child.connected) child.disconnect();
      if (child.exitCode === null && child.signalCode === null) {
        try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch {}
      }
      if (error) reject(error); else resolve(value);
    }
    child.on('message', msg => {
      if (msg?.progress === true) {
        if (DUMPER_PROGRESS_STAGES.has(msg.stage)) stage(msg.stage);
        return;
      }
      if (!msg || msg.ok !== true) return done(Object.assign(new Error(msg?.message || 'Dumper worker failed.'), {code: msg?.code || 'DUMPER_LUAU_FAILED'}));
      done(null, msg.result);
    });
    child.on('error', error => done(Object.assign(new Error('Dumper worker could not start.'), {code: 'DUMPER_LUAU_FAILED', cause: error})));
    child.on('exit', () => { if (!finished) done(Object.assign(new Error('Dumper worker exited before producing a trace (possibly a resource limit).'), {code: 'DUMPER_LUAU_FAILED'})); });
    child.send({source, options: forwarded}, error => { if (error) done(Object.assign(new Error('Unable to send input to dumper worker.'), {code: 'DUMPER_LUAU_FAILED'})); });
  });
  // Lua 5.4 accepts Luau generalized table iteration syntactically, but then
  // fails at runtime. Retry only that concrete incompatibility, and only when
  // the caller did not explicitly request the legacy backend. Never run both
  // attempts concurrently or exceed the original time budget.
  if (!options.runtime && !options.exploreCallbacks && typeof legacy.source === 'string' &&
      /^-- Runtime: .*attempt to call a table value \(for iterator 'for iterator'\)/m.test(legacy.source)) {
    const remaining = timeout - (Date.now() - startedAt);
    if (remaining >= 1000) {
      try {
        const retry = await dumpWithLuau(source, {...options, runtime:'luau', compat:true, timeoutMs:remaining});
        retry.stats.diagnostics.compatRetry = true;
        // Keep both records: the retry rewrote the source again, so the legacy
        // injection result is what explains the first, inert trace.
        retry.stats.diagnostics.legacyLoopGuard = legacy.stats && legacy.stats.loopGuard ? legacy.stats.loopGuard : null;
        retry.stats.diagnostics.legacyStatus = legacy.stats && legacy.stats.diagnostics ? legacy.stats.diagnostics.status || null : null;
        // Keep the previous observation as inert, bounded comments rather
        // than silently replacing evidence from the first execution.
        const previous = legacy.source.slice(0, 16000).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '?')
          .split(/\r\n|\r|\n/).map(line => '-- | ' + line).join('\n');
        retry.source = '-- Astral: legacy table iteration failed; retried in Luau with altered introspection. Previous run is incomplete.\n' +
          '-- Astral: previous legacy trace (inert, bounded):\n' + previous + '\n' + retry.source;
        return retry;
      } catch { /* Preserve the original partial trace if retry cannot finish. */ }
    }
  }
  return legacy;
}

// ---------------------------------------------------------------------------
// Syntax rescue for strongly encrypted / wrapped inputs.
//
// A heavily protected file reaches `.l` in shapes neither backend compiles
// as-is: Luau-only syntax handed to the Lua 5.4 backend (or Lua 5.4-only
// syntax handed to Luau), a BOM/shebang header, a bare base64/hex/gzip blob
// with no loader around it, string.char byte soup, or raw bytecode. Every
// one of those used to end as SYNTAX_INVALID with no file attached. The
// rescue below is general and fail-closed: preprocess the header, try the
// other backend, retry without loop-guard instrumentation (the rewrite
// itself can break minified syntax), statically unwrap encoded layers
// (no execution; the decoded text only ever runs through the same sandbox
// dump as the original), and if nothing compiles, deliver a labeled
// partial inspection report instead of failing with no output.
const zlib = require('node:zlib');

function preprocessSource(source) {
  let text = String(source);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  // A shebang is only legal as the very first line, and only some loaders
  // accept it; both backends compile the rest identically without it.
  text = text.replace(/^#![^\r\n]*(?:\r\n|\r|\n)?/, '');
  return text;
}

function sourceLikeness(text) {
  if (typeof text !== 'string' || text.length < 8) return 0;
  const head = text.slice(0, 65536);
  let score = 0;
  for (const word of ['local ', 'function', 'return', 'end', 'print', 'game', 'workspace',
    'loadstring', 'GetService', 'Instance', 'task.', 'string.', 'table.', 'math.', 'pairs', 'ipairs']) {
    if (head.includes(word)) score++;
  }
  const printable = head.replace(/[^\x09\x0a\x0d\x20-\x7e]/g, '').length / head.length;
  if (printable < 0.9) score -= 4;
  return score;
}

function decodeLayerBuffer(buffer) {
  if (!buffer || buffer.length < 8 || buffer.length > 4 * 1024 * 1024) return null;
  let bytes = buffer;
  let compressed = false;
  try {
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) { bytes = zlib.gunzipSync(bytes, { maxOutputLength: 4 * 1024 * 1024 }); compressed = true; }
    else if (bytes[0] === 0x78 && (bytes[1] === 0x01 || bytes[1] === 0x5e || bytes[1] === 0x9c || bytes[1] === 0xda)) {
      bytes = zlib.inflateSync(bytes, { maxOutputLength: 4 * 1024 * 1024 }); compressed = true;
    }
  } catch { return null; }
  const text = bytes.toString('utf8');
  // A valid gzip/zlib stream is already a strong signal; one keyword is enough.
  if (sourceLikeness(text) >= (compressed ? 1 : 2)) return text;
  // An intermediate layer that is itself an encoded blob (double base64)
  // is kept so the recursion can peel it; it is never executed as-is.
  const compact = text.trim().replace(/\s+/g, '');
  if (compact.length >= 40 && /^[A-Za-z0-9+/=_-]+$/.test(compact)) return text;
  return null;
}

function staticUnwrapCandidates(source, depth = 0, seen = new Set()) {
  const out = [];
  if (depth > 4 || typeof source !== 'string') return out;
  const push = (text, how) => {
    if (!text || seen.has(text)) return;
    seen.add(text);
    out.push({ text, how });
    for (const inner of staticUnwrapCandidates(text, depth + 1, seen)) {
      out.push({ text: inner.text, how: `${how} -> ${inner.how}` });
    }
  };
  const trimmed = source.trim();
  // Whole-file base64 / hex blob with no loader around it.
  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length >= 40 && /^[A-Za-z0-9+/=_-]+$/.test(compact)) {
    try { push(decodeLayerBuffer(Buffer.from(compact.replace(/-/g, '+').replace(/_/g, '/'), 'base64')), 'base64'); } catch { /* not base64 */ }
  }
  if (compact.length >= 80 && compact.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(compact)) {
    try { push(decodeLayerBuffer(Buffer.from(compact, 'hex')), 'hex'); } catch { /* not hex */ }
  }
  // Long encoded string literals inside a wrapper that itself never compiled.
  const literals = source.match(/["'][A-Za-z0-9+/=_-]{80,}["']/g) || [];
  for (const literal of literals.slice(0, 8)) {
    try { push(decodeLayerBuffer(Buffer.from(literal.slice(1, -1), 'base64')), 'embedded-base64'); } catch { /* skip */ }
  }
  // string.char(104, 105, ...) byte soup.
  const charCalls = source.match(/string\.char\s*\(([\d\s,]{40,})\)/g) || [];
  for (const call of charCalls.slice(0, 4)) {
    const nums = (call.match(/\d+/g) || []).map(Number).filter(n => n >= 0 && n <= 255);
    if (nums.length >= 16) push(decodeLayerBuffer(Buffer.from(nums)), 'string.char');
  }
  // Reversed payload.
  if (trimmed.length >= 40 && sourceLikeness(trimmed) < 2) {
    const reversed = [...trimmed].reverse().join('');
    if (sourceLikeness(reversed) >= 2) push(reversed, 'reversed');
  }
  return out.slice(0, 12);
}

function syntaxInspectionReport(source, attempts) {
  const bytes = Buffer.byteLength(source, 'utf8');
  const lines = source.split(/\r\n|\r|\n/);
  const longest = lines.reduce((max, line) => Math.max(max, line.length), 0);
  const counts = new Map();
  for (const ch of source.slice(0, 262144)) counts.set(ch, (counts.get(ch) || 0) + 1);
  let entropy = 0;
  const total = Math.min(source.length, 262144) || 1;
  for (const count of counts.values()) { const p = count / total; entropy -= p * Math.log2(p); }
  const binary = /[\x00-\x08\x0e-\x1f\x7f]/.test(source.slice(0, 8192));
  const bytecode = source.startsWith('\x1bLua') || source.startsWith('\x1bLuau') || source.startsWith('\x1bLJ');
  const signals = [];
  if (bytecode) signals.push('compiled bytecode chunk (not source; bytecode is never executed here)');
  if (binary) signals.push('binary/non-text bytes present');
  if (/loadstring|load\s*\(/.test(source)) signals.push('dynamic loader call present');
  const b64 = source.match(/[A-Za-z0-9+/=]{200,}/g);
  if (b64) signals.push(`${b64.length} long base64-like blob(s), longest ${Math.max(...b64.map(s => s.length))} chars`);
  const hexEscapes = (source.match(/\\x[0-9a-fA-F]{2}|\\\d{1,3}/g) || []).length;
  if (hexEscapes) signals.push(`${hexEscapes} escaped byte(s) in string literals`);
  if ((source.match(/string\.char\s*\(/g) || []).length) signals.push('string.char byte construction present');
  const strings = [...new Set((source.match(/"([^"\\\n]{4,80})"|'([^'\\\n]{4,80})'/g) || [])
    .map(s => s.slice(1, -1))
    .filter(s => /^[\x20-\x7e]+$/.test(s) && !/^[A-Za-z0-9+/=]{40,}$/.test(s)))].slice(0, 40);
  const attemptLines = attempts.map(a => `--   ${a.how}: ${a.code}${a.message ? ` (${a.message})` : ''}`);
  return [
    '-- Astral: PARTIAL inspection report -- NOT deobfuscated, NOT recovered source.',
    '-- The input did not compile on either the Luau or the Lua 5.4 backend, and no',
    '-- statically unwrapped layer compiled either, so nothing was executed. This file',
    '-- records what the input is shaped like instead of failing with no output.',
    `-- bytes: ${bytes}; lines: ${lines.length}; longest line: ${longest}; entropy: ${entropy.toFixed(2)} bits/char`,
    ...(signals.length ? signals.map(s => `-- signal: ${s}`) : ['-- signal: none recognised']),
    '-- attempts:',
    ...attemptLines,
    ...(strings.length ? ['-- plain strings found:', ...strings.map(s => `--   ${JSON.stringify(s)}`)] : []),
    '-- Next step: send the loader that produces this file (or run .auto on it), so the',
    '-- layer that actually decodes it can be observed inside the sandbox.',
    'return { format = "astral-syntax-inspection", partial = true, executed = false }',
    '',
  ].join('\n');
}

async function syntaxRescue(source, options, startedAt, budget, firstError) {
  const attempts = [{ how: 'primary', code: firstError.code || 'SYNTAX_INVALID',
    message: String(firstError.message || '').replace(/[^\x20-\x7e]/g, '?').slice(0, 160) }];
  const remaining = () => budget - (Date.now() - startedAt);
  const tryDump = async (text, opts, how) => {
    if (remaining() < 1500) { attempts.push({ how, code: 'NO_BUDGET' }); return null; }
    try {
      const result = await dumpPrimary(text, { ...opts, timeoutMs: Math.max(1000, remaining()) });
      if (result && typeof result.source === 'string' && result.source.trim()) {
        result.source = `-- Astral: syntax rescue (${how}); the input as sent did not compile, `
          + 'so this trace is from the rescued form below. Partial trace, not original source.\n' + result.source;
        result.stats = result.stats || {};
        result.stats.diagnostics = { ...(result.stats.diagnostics || {}), syntaxRescue: { how, attempts } };
        return result;
      }
      attempts.push({ how, code: 'EMPTY_TRACE' });
    } catch (error) {
      attempts.push({ how, code: error.code || 'FAILED',
        message: String(error.message || '').replace(/[^\x20-\x7e]/g, '?').slice(0, 160) });
    }
    return null;
  };
  const cleaned = preprocessSource(source);
  const forms = cleaned !== source ? [{ text: cleaned, how: 'header-stripped' }] : [];
  forms.push({ text: cleaned, how: 'as-sent' });
  for (const form of forms) {
    for (const runtime of ['luau', 'legacy']) {
      if (runtime === 'legacy' && (options.trace || options.profile || options.scheduler || options.compat || options.exploreEvents)) continue;
      const rescued = await tryDump(form.text, { ...options, runtime }, `${form.how}/${runtime}`);
      if (rescued) return rescued;
    }
    // The loop-guard rewrite itself can break minified syntax; one unguarded
    // run is still bounded by the worker wall clock and sandbox.
    if (options.loopGuard !== false) {
      const rescued = await tryDump(form.text, { ...options, runtime: 'luau', loopGuard: false }, `${form.how}/luau-unguarded`);
      if (rescued) return rescued;
    }
    if (form.how === 'header-stripped') break;
  }
  for (const candidate of staticUnwrapCandidates(cleaned)) {
    const rescued = await tryDump(candidate.text, { ...options, runtime: undefined }, `unwrap:${candidate.how}`);
    if (rescued) return rescued;
    const inner = await tryDump(candidate.text, { ...options, runtime: 'luau', loopGuard: false }, `unwrap:${candidate.how}/luau-unguarded`);
    if (inner) return inner;
  }
  if (options.trace) throw firstError;
  return {
    source: syntaxInspectionReport(source, attempts),
    stats: { lines: 0, remotes: null, strings: null, callbackCandidates: 0, explored: 0,
      diagnostics: { status: 'partial', partial: true, syntaxRescue: { how: 'inspection-report', attempts } } },
    log: [], recoveredFrom: 'syntax-inspection', layers: null,
  };
}

/**
 * A file that asks which client it is in can return before it decodes anything, and the
 * trace then looks like a file that is still encoded. When the caller did not pin a name,
 * one automatic attempt is made on the Luau backend with the identity the file asks for
 * (then the shipped names). Only a run that actually captured source replaces the first
 * result, and the trace says the earlier attempt captured nothing.
 */
async function dumpEnvironmentInner(source, options = {}) {
  const startedAt = Date.now();
  const budget = Math.max(1, Math.min(Number(options.timeoutMs) || 45000, 120000));
  let result;
  try {
    result = await dumpPrimary(source, options);
  } catch (error) {
    // Strongly encrypted/wrapped inputs must not end as SYNTAX_INVALID with
    // no file: rescue across backends and encoded layers, else report.
    if (error.code !== 'SYNTAX_INVALID' && error.code !== 'INVALID_SOURCE') throw error;
    return syntaxRescue(source, options, startedAt, budget, error);
  }
  if (!result.source || !result.source.trim()) {
    // An empty trace can mean the wrong backend silently swallowed the
    // dialect (Lua 5.4 syntax under Luau and vice versa). One alternate
    // run; a genuinely inert file keeps its original empty result.
    if (!options.trace && !options.profile && !options.scheduler && !options.compat) {
      for (const alternate of ['luau', 'legacy']) {
        const remainingMs = budget - (Date.now() - startedAt);
        if (remainingMs < 3000) break;
        try {
          const retry = await dumpPrimary(source, { ...options, runtime: alternate, timeoutMs: remainingMs });
          if (retry.source && retry.source.trim()) {
            retry.source = `-- Astral: syntax rescue (empty trace on the first backend; `
              + `observed on ${alternate} instead). Partial trace, not original source.\n` + retry.source;
            return retry;
          }
        } catch { /* try the next backend */ }
      }
      // A strongly wrapped file that runs but observes nothing still gets a
      // labeled inspection file instead of DUMPER_EMPTY with no attachment.
      const looksWrapped = source.split(/\r\n|\r|\n/).some(line => line.length > 2000)
        || /[A-Za-z0-9+/=]{200,}/.test(source) || /loadstring/.test(source);
      if (looksWrapped) {
        return {
          source: syntaxInspectionReport(source, [{ how: 'primary+alternate', code: 'EMPTY_TRACE' }]),
          stats: { lines: 0, remotes: null, strings: null, callbackCandidates: 0, explored: 0,
            diagnostics: { status: 'partial', partial: true, syntaxRescue: { how: 'inspection-report-empty' } } },
          log: [], recoveredFrom: 'syntax-inspection', layers: null,
        };
      }
    }
  }
  // Auto-repair across backends: a legacy run cut by a runtime error
  // never observed the payload after it. The Luau backend re-runs with
  // targeted, recorded repairs (stub/fabricate/skip) and only replaces
  // the legacy trace when it observed strictly more. A pinned legacy
  // caller and an explicit autoRepair:false keep the original result.
  if (!options.runtime && options.autoRepair !== false
      && typeof result.source === 'string'
      && /^-- Runtime: /m.test(result.source)) {
    const remainingMs = budget - (Date.now() - startedAt);
    if (remainingMs >= 6000) {
      try {
        const retry = await dumpWithLuau(source, {...options, runtime:'luau', timeoutMs:remainingMs});
        const retryDiag = retry.stats && retry.stats.diagnostics ? retry.stats.diagnostics : {};
        const retryLines = typeof retry.source === 'string' ? retry.source.split(/\r?\n/).length : 0;
        const resultLines = result.source.split(/\r?\n/).length;
        if (retryDiag.status === 'completed' || retryLines > resultLines) {
          retryDiag.legacyRuntimeErrorRetry = true;
          retry.source = '-- Astral: the legacy run was cut by a runtime error; '
            + 'it was repeated automatically on the Luau backend with auto-repair.\n'
            + retry.source;
          return retry;
        }
      } catch { /* Preserve the original partial trace if retry cannot finish. */ }
    }
  }
  if (options.executor !== undefined || options.runtime === 'legacy') return result;
  if (!looksLikeClientCheck(source)) return result;
  if (capturedDynamicSource(result.source)) return result;
  const remaining = budget - (Date.now() - startedAt);
  if (remaining < 6000) return result;
  try {
    const retry = await dumpWithLuau(source, {...options, runtime: 'luau', executor: 'auto', timeoutMs: remaining});
    if (!capturedDynamicSource(retry.source)) return result;
    retry.stats.diagnostics.executorRescue = true;
    retry.stats.diagnostics.priorStatus = result.stats && result.stats.diagnostics ? result.stats.diagnostics.status || null : null;
    retry.source = '-- Astral: the first run returned before it captured any dynamic source; '
      + 'it was repeated automatically with a client identity the file accepts (see executorAttempts).\n'
      + retry.source;
    return retry;
  } catch {
    // A rescue that cannot finish leaves the first observation in place.
    return result;
  }
}

const DUMP_HEADER = '-- This File Dumped By Astral discord.gg/astrl';
async function dumpEnvironment(source, options = {}) {
  const result = await dumpEnvironmentInner(source, options);
  if (result && typeof result.source === 'string' && result.source.trim()
      && !result.source.startsWith(DUMP_HEADER)) {
    result.source = DUMP_HEADER + '\n' + result.source.replace(/^\n+/, '');
  }
  return result;
}

module.exports = { COMPAT_SCRIPT, DUMPER_CANDIDATES, DUMPER_SCRIPT, dumpEnvironment, dumpEnvironmentInProcess, parseStats, resolveFirstExisting, preprocessSource, staticUnwrapCandidates, syntaxInspectionReport };
