'use strict';
// Runs untrusted Luau in a disposable worker. The parent enforces a hard wall
// clock timeout by terminating the worker, including for non-yielding Luau.
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { callbackTable } = require('./callback-sources');
const { instrumentNameCalls } = require('./luau-name-logger');
const { instrumentLoops } = require('./loop-guard');
let instrumentClosures = null;
try { instrumentClosures = require('./closure-instrument').instrumentClosures; } catch { instrumentClosures = null; }

function reportStage(stage) {
  try { parentPort.postMessage({ progress: true, stage }); } catch { /* parent may be closing */ }
}

(async () => {
  let state;
  try {
    const { LuauState } = await import(pathToFileURL(workerData.runtimePath).href);
    state = await LuauState.createAsync();
    let target;
    if (workerData.guardExports === true) {
      // Named `debug.sethook` would let a target disable or spy on the loop
      // budget, so it is reported as absent in the target's environment.
      state.env.set('__arena_no_sethook', true, true);
    }
    try { target = state.loadstring(workerData.source, '=target', true); }
    catch (error) {
      parentPort.postMessage({ ok: false, code: 'SYNTAX_INVALID', message: String(error.message || error) });
      return;
    }
    state.env.set('__arena_target', target, true);
    const profile = workerData.profile || {name: 'default', playerCount: 1, scheduler: 'immediate', clockStep: 0.05, epoch: 1700000000};
    state.env.set('__arena_profile_name', profile.name, true);
    state.env.set('__arena_player_count', profile.playerCount, true);
    state.env.set('__arena_scheduler', profile.scheduler, true);
    state.env.set('__arena_clock_step', profile.clockStep, true);
    state.env.set('__arena_epoch', profile.epoch, true);
    if (workerData.simulationIdentity) {
      state.env.set('__arena_place_id', workerData.simulationIdentity.placeId, true);
      if (workerData.simulationIdentity.gameId) state.env.set('__arena_game_id', workerData.simulationIdentity.gameId, true);
      state.env.set('__arena_job_id', workerData.simulationIdentity.jobId, true);
      state.env.set('__arena_hwid', workerData.simulationIdentity.hwid, true);
    }
    if (workerData.executorApiSurface === true) {
      // Executor APIs without a named profile: the surface is simulated
      // and identifyexecutor answers the default simulated profile.
      state.env.set('__arena_executor_api_surface', true, true);
    }
    if (workerData.decodeSurface === true) {
      // Decode arithmetic without an executor identity: crypt/base64/lz4 are
      // simulated, identifyexecutor stays absent.
      state.env.set('__arena_decode_surface', true, true);
    }
    if (workerData.executor && typeof workerData.executor.name === 'string') {
      // The runtime keeps the surface opt-in: without a name, the environment
      // answers exactly as it did before this option existed.
      state.env.set('__arena_executor_name', workerData.executor.name, true);
      state.env.set('__arena_executor_version', String(workerData.executor.version || '1.0.0'), true);
    }
    // Auto-repair reruns only: the host planner proved these exact
    // repairs from the untouched first run's error. Absent on a first
    // run, so the environment answers honestly by default.
    if (workerData.repair && typeof workerData.repair === 'object') {
      const names = Array.isArray(workerData.repair.globals)
        ? workerData.repair.globals.filter(n => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n)).slice(0, 32)
        : [];
      if (names.length) state.env.set('__arena_repair_globals', names.join(','), true);
      state.env.set('__arena_repair_permissive_services', workerData.repair.permissiveServices === true, true);
      state.env.set('__arena_repair_permissive_classes', workerData.repair.permissiveClasses === true, true);
      state.env.set('__arena_repair_permissive_members', workerData.repair.permissiveMembers === true, true);
      state.env.set('__arena_repair_tolerant_stdlib', workerData.repair.tolerantStdlib === true, true);
      state.env.set('__arena_repair_suppose_wait', workerData.repair.supposeWait === true, true);
      state.env.set('__arena_repair_suppose_find', workerData.repair.supposeFind === true, true);
      state.env.set('__arena_repair_suppose_values', workerData.repair.supposeValues === true, true);
    }
    state.env.set('__arena_entry_call', workerData.entryCall === true, true);
    state.env.set('__arena_live_requests', workerData.liveRequests === true, true);
    if (Number.isFinite(workerData.timeoutMs)) state.env.set('__arena_timeout_ms', workerData.timeoutMs, true);
    if (Number.isFinite(workerData.drainWindow)) state.env.set('__arena_drain_window', Math.max(60, Math.min(3600, workerData.drainWindow)), true);
    state.env.set('__arena_trace', workerData.trace === true, true);
    state.env.set('__arena_psu_trace', workerData.psuTrace === true, true);
    state.env.set('__arena_compat', workerData.compat === true, true);
    state.env.set('__arena_name_logger', workerData.nameLogger === true, true);
    if (workerData.nameLogger === true && typeof workerData.nameHookName === 'string') {
      state.env.set('__arena_name_hook_name', workerData.nameHookName, true);
    }
    if (typeof workerData.closureHookName === 'string') {
      state.env.set('__arena_closure_hook_name', workerData.closureHookName, true);
    }
    if (workerData.loopGuardEnabled !== false) {
      const budget = Number.isSafeInteger(workerData.loopBudget) && workerData.loopBudget >= 1 && workerData.loopBudget <= 50000000 ? workerData.loopBudget : 2000000;
      state.env.set('__arena_loop_budget', budget, true);
    }
    const dynamicLoopGuard = {compiledUnits: 0, instrumentedUnits: 0, loops: 0, skippedLoops: 0, unsupportedUnits: 0, omittedUnits: 0};
    const dynamicClosure = {units: 0, instrumented: 0, functions: 0, skipped: 0};
    if (workerData.exploreIndex) {
      state.env.set('__arena_explore_index', workerData.exploreIndex, true);
      state.env.set('__arena_explore_fingerprint', workerData.exploreFingerprint, true);
    }
    state.env.set('__arena_compile', (src, chunkName) => {
      // Cap matches the 4 MiB dump input limit: a verified stage-2 runtime
      // (~1.2 MB) loadstring'd by its wrapper must compile, or the run dies
      // before its first request with only a generic trace error.
      if (typeof src !== 'string' || Buffer.byteLength(src) > 4 * 1024 * 1024) return [null, 'Dynamic source exceeds the limit or is not a string'];
      // Closure instrumentation first, on the untouched dynamic source, for
      // the same reason as the main unit: constants/upvalues stay the
      // target's own. Units without the introspection surface are unchanged.
      if (instrumentClosures && typeof workerData.closureHookName === 'string') {
        try {
          const closed = instrumentClosures(src, {hookName: workerData.closureHookName});
          if (closed.instrumented) {
            src = closed.source;
            dynamicClosure.units += 1;
            dynamicClosure.instrumented += closed.instrumented;
            dynamicClosure.functions += closed.functions;
            dynamicClosure.skipped += closed.skipped;
          }
        } catch { /* uninstrumented dynamic source still compiles below */ }
      }
      if (workerData.nameLogger === true && typeof workerData.nameHookName === 'string') {
        const observed = instrumentNameCalls(src, {hookName:workerData.nameHookName, sourceKind:'dynamic'});
        if (observed.instrumented) src = observed.source;
      }
      if (workerData.loopGuardEnabled !== false) {
        if (dynamicLoopGuard.compiledUnits >= 32) {
          dynamicLoopGuard.omittedUnits += 1;
        } else {
          dynamicLoopGuard.compiledUnits += 1;
          try {
            const guarded = instrumentLoops(src, {maxNodes: 100000, maxLoops: 128});
            dynamicLoopGuard.loops += guarded.loops || 0;
            dynamicLoopGuard.skippedLoops += guarded.skipped || 0;
            if (guarded.instrumented) {
              src = guarded.source;
              dynamicLoopGuard.instrumentedUnits += 1;
            } else if (guarded.loops && guarded.reason === 'unsupported-syntax') {
              dynamicLoopGuard.unsupportedUnits += 1;
            }
          } catch { dynamicLoopGuard.unsupportedUnits += 1; }
        }
      }
      // Honour the caller's chunkname exactly as Luau loadstring does: it
      // is what error messages and debug.info report, and a guard that
      // fingerprints error text (the classic loadstring pcall probe) must
      // see its own name, never this recorder's. No name means the empty
      // chunkname a client reports as [string ""]; luau-web spells an empty
      // name "none", so the literal form is passed instead. Bounded and
      // control-free so a crafted name cannot forge trace lines.
      let chunk = '@[string ""]';
      if (typeof chunkName === 'string' && chunkName.length <= 256
          && !/[\u0000-\u001f\u007f]/.test(chunkName)) {
        chunk = chunkName === '' ? '@[string ""]' : chunkName;
      }
      try { return [state.loadstring(src, chunk, true), null]; }
      catch (error) { return [null, String(error.message || error).slice(0, 1000)]; }
    }, true);
    state.env.set('__arena_report_progress', stage => {
      if (stage === 'Hooking environment' || stage === 'Executing script') reportStage(stage);
    }, true);
    const runtime = fs.readFileSync(workerData.preludePath, 'utf8');
    const sourceMap = callbackTable(workerData.source);
    let result = await state.loadstring('local __arena_callback_map = ' + sourceMap + '\n' + runtime, '=arena-env', true)();
    // Live-request runs suspend inside the same Luau state: the request is
    // handed to the host, answered there, and the exact thread resumes with
    // the response. Re-running from scratch would replay single-use tickets.
    for (let hop = 0; workerData.liveRequests === true && hop < 64; hop += 1) {
      let live = null;
      try { live = JSON.parse(String(Array.isArray(result) ? result[5] || '' : '')).liveRequest || null; }
      catch { live = null; }
      if (!live) break;
      const answer = await new Promise((resolve) => {
        const onMessage = (message) => {
          if (message?.liveResponse !== true) return;
          parentPort.off('message', onMessage);
          resolve(message);
        };
        parentPort.on('message', onMessage);
        // Bounded channel: an oversized body never reaches the host guard.
        const liveBody = typeof live.body === 'string' && Buffer.byteLength(live.body, 'utf8') <= 256 * 1024
          ? live.body : '';
        parentPort.postMessage({ liveRequest: true, method: live.method, url: live.url, body: liveBody });
      });
      state.env.set('__arena_live_status', Number(answer.status) || 0, true);
      const answerBody = String(answer.body || '');
      state.env.set('__arena_live_body',
        Buffer.byteLength(answerBody, 'utf8') > 1024 * 1024
          ? Buffer.from(answerBody, 'utf8').subarray(0, 1024 * 1024).toString('utf8')
          : answerBody, true);
      result = await state.loadstring(
        'return __arena_live_resume(__arena_live_status, __arena_live_body)', '=arena-live', true)();
    }
    const output = Array.isArray(result) ? result[0] : result;
    const lines = Array.isArray(result) ? Number(result[1]) || 0 : 0;
    const fingerprints = Array.isArray(result) ? String(result[2] || '').split(',').filter(Boolean).map(hex => Buffer.from(hex, 'hex').toString('utf8')) : [];
    const scenario = Array.isArray(result) ? String(result[3] || '') : '';
    const trace = Array.isArray(result) ? String(result[4] || '') : '';
    let diagnostics = Array.isArray(result) ? String(result[5] || '') : '';
    try {
      const parsed = JSON.parse(diagnostics);
      parsed.dynamicLoopGuard = {...dynamicLoopGuard};
      parsed.dynamicClosureInstrumentation = {...dynamicClosure};
      diagnostics = JSON.stringify(parsed);
    } catch { /* retain raw runtime diagnostics if the payload is malformed */ }
    reportStage('Capturing dumped output');
    parentPort.postMessage({ ok: true, output: String(output || ''), lines, fingerprints, scenario, trace, diagnostics });
  } catch (error) {
    parentPort.postMessage({ ok: false, code: 'DUMPER_LUAU_FAILED', message: String(error.message || error) });
  } finally {
    if (state && !state.destroyed) state.destroy();
  }
})().catch((error) => parentPort.postMessage({ ok: false, code: 'DUMPER_LUAU_FAILED', message: String(error.message || error) }));
