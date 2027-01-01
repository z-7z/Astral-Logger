'use strict';

// Auto-repair planning for the Luau Logger.
//
// A runtime error used to end the observation: everything after the
// erroring statement (usually the payload) was never seen. The repair
// loop in luau-dumper.js re-runs the same file inside the same sandbox
// with one targeted, recorded repair at a time, keeping the best trace:
//
//   1. unknown service / class / member -> the simulated environment
//      fabricates it (it already fabricates unknown service members;
//      these three were the hard-error exceptions);
//   2. a missing global named by the probe -> a universal simulated
//      stub is installed under that exact name, so calls, indexing,
//      arithmetic, concatenation and iteration continue instead of
//      dying on nil;
//   3. Suppose/Rounds: a lookup the runtime proved answered nil
//      (WaitForChild timeout, FindFirstChild miss, GetAttribute miss,
//      recorded in diagnostics.missingLookups) -> the next round
//      supposes that child/value exists, instead of skipping the
//      statement and losing the variable it assigned (the skip then
//      cascades: every later use errors again and burns a round).
//      A completed run whose WaitForChild timed out also earns one
//      exploratory suppose round: the author expected that child in
//      the real place, so the branch behind it is worth observing
//      under a recorded assumption. FindFirstChild/GetAttribute nil
//      is a legitimate answer, so those are only supposed after a
//      nil-shaped error proved the script needed the value;
//   4. anything else (nil local, arithmetic on nil, error()/assert
//      raised by the script, ...) -> the single erroring physical line
//      is skipped and the run continues past it.
//
// Repairs are cumulative, bounded, and never silent: every action is
// recorded in diagnostics.autoRepair and announced in the trace. The
// first run is always untouched, so feature detection and anti-tamper
// probes observe the honest environment; only a run already cut by a
// runtime error is ever repaired, and a repaired trace only replaces
// the original when it observed strictly more.

const MAX_REPAIRS = 12;
const MAX_SKIP_LINE_CHARS = 2000;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Lines whose removal would unbalance the chunk. Skipping one is never
// attempted; the planner reports no repair instead of corrupting syntax.
const STRUCTURAL_LINE = /^(?:end|else|elseif\b.*|until\b.*|do|then|repeat|\)|\]|\}|,|;)+$/;

function errorLineOf(message) {
  const match = /(?:^|\s)target:(\d+):/.exec(String(message || ''));
  return match ? Number(match[1]) : null;
}

function newRepairState() {
  return {
    globals: [],
    permissiveServices: false,
    permissiveClasses: false,
    permissiveMembers: false,
    tolerantStdlib: false,
    supposeWait: false,
    supposeFind: false,
    supposeValues: false,
    skipLines: [],
    actions: [],
    failedSkips: [],
  };
}

// Decide the next single repair for a run that ended in runtime_error.
// `source` is the exact text that ran (post-instrumentation), so error
// line numbers address it directly. Returns an action or null when no
// general repair applies; the caller applies it to the state and reruns.
function nextRepair(diagnostics, source, state) {
  if (!diagnostics) return null;
  const taskError = diagnostics.status === 'completed'
    && Number(diagnostics.taskErrors) > 0 && diagnostics.taskError;
  const lookups = Array.isArray(diagnostics.missingLookups)
    ? diagnostics.missingLookups : [];
  const missed = kind => lookups.some(entry => entry && entry.kind === kind);
  // Exploratory suppose round: completed, but a WaitForChild timed out,
  // so the payload behind the nil-check was never observed.
  if (diagnostics.status === 'completed' && !taskError) {
    if (!state.supposeWait && missed('wait')
        && state.actions.length < MAX_REPAIRS) {
      const names = lookups.filter(e => e.kind === 'wait')
        .map(e => e.name).slice(0, 8);
      return { kind: 'suppose', suppose: { wait: true }, exploratory: true,
        error: '', detail: 'supposed WaitForChild child(ren) exist '
          + `(${names.join(', ')}); exploratory round, assumed not observed` };
    }
    return null;
  }
  if (diagnostics.status !== 'runtime_error' && !taskError) return null;
  if (state.actions.length >= MAX_REPAIRS) return null;
  const message = String(diagnostics.error || diagnostics.taskError || '');
  if (!message) return null;
  // Environment refusals (limits, sandbox) are not script errors and
  // must never be "repaired" past.
  if (/^Arena Env:/.test(message)) return null;
  if (/simulated loop budget|output limit|print flood/.test(message)) return null;

  const lines = String(source || '').split(/\r?\n/);
  const lineNo = errorLineOf(message);
  const lineText = lineNo && lineNo >= 1 && lineNo <= lines.length ? lines[lineNo - 1] : '';

  if (!state.permissiveServices && /is not a valid Service name/.test(message)) {
    return { kind: 'permissive-services', error: message,
      detail: 'unknown GetService name fabricated as a simulated service' };
  }
  if (!state.permissiveClasses && /Unable to create an Instance of type/.test(message)) {
    return { kind: 'permissive-classes', error: message,
      detail: 'unknown Instance.new class fabricated as a simulated instance' };
  }
  if (!state.tolerantStdlib
      && /invalid argument #\d+ to '(?:pairs|ipairs|next)'/.test(message)) {
    return { kind: 'tolerant-stdlib', error: message,
      detail: 'pairs/ipairs/next over nil iterate as empty in this rerun' };
  }
  if (!state.permissiveMembers && /is not a valid member of/.test(message)) {
    return { kind: 'permissive-members', error: message,
      detail: 'unknown instance member fabricated instead of erroring' };
  }

  // Suppose/Rounds: suppose everything this run proved missing, in one
  // round, before stubbing globals or skipping lines. WaitForChild
  // misses suppose on any script error (the author expected the child);
  // FindFirstChild/GetAttribute misses only on a nil-shaped error.
  // Line-text fallback covers runs whose diagnostics predate
  // missingLookups.
  const nilShaped = /attempt to (?:index|call|perform arithmetic|concatenate|compare|get length)|invalid argument #\d+ to '(?:pairs|ipairs|next)'/.test(message);
  const suppose = {};
  if (!state.supposeWait && (missed('wait')
      || (!lookups.length && /WaitForChild/.test(lineText)))) suppose.wait = true;
  if (!state.supposeFind && nilShaped && (missed('find') || missed('find-class')
      || (!lookups.length && /FindFirstChild/.test(lineText)))) suppose.find = true;
  if (!state.supposeValues && nilShaped && (missed('attribute')
      || (!lookups.length && /GetAttribute/.test(lineText)))) suppose.values = true;
  if (Object.keys(suppose).length) {
    const parts = [];
    if (suppose.wait) parts.push('WaitForChild children');
    if (suppose.find) parts.push('FindFirstChild children');
    if (suppose.values) parts.push('GetAttribute values');
    const names = lookups.map(e => `${e.kind}:${e.name}`).slice(0, 8);
    return { kind: 'suppose', suppose, error: message,
      detail: `supposed missing ${parts.join(' + ')} exist`
        + (names.length ? ` (${names.join(', ')})` : '')
        + '; assumed for this rerun, not observed fact' };
  }

  // Missing globals: only names the probe actually recorded, and only
  // when the error is a nil call/index. Prefer names appearing on the
  // erroring line; fall back to the most-probed name when the line is
  // unavailable (minified chunk, dynamic layer).
  if (/attempt to call a nil value|attempt to index (?:a )?nil/.test(message)) {
    const missing = (Array.isArray(diagnostics.missingGlobals) ? diagnostics.missingGlobals : [])
      .map(entry => entry && entry.name)
      .filter(name => typeof name === 'string' && IDENTIFIER.test(name)
        && name.length <= 64 && !state.globals.includes(name));
    if (missing.length) {
      const onLine = missing.filter(name =>
        new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(lineText));
      const names = (onLine.length ? onLine : missing.slice(0, 1)).slice(0, 8);
      return { kind: 'stub-globals', names, error: message,
        detail: `simulated stub installed for missing global(s): ${names.join(', ')}` };
    }
  }

  // Last resort: skip the erroring physical line and continue past it.
  // Bounded to ordinary source lines; a minified one-line chunk is
  // never blanked (that would delete the program, not repair it).
  if (lineNo && lines.length >= 3 && lineNo <= lines.length
      && !state.skipLines.includes(lineNo)
      && !state.failedSkips.includes(lineNo)) {
    const text = lines[lineNo - 1];
    const trimmed = text.trim();
    if (trimmed && text.length <= MAX_SKIP_LINE_CHARS
        && !trimmed.startsWith('--')
        && !STRUCTURAL_LINE.test(trimmed)) {
      return { kind: 'skip-line', line: lineNo, error: message,
        detail: `skipped erroring line ${lineNo}: ${trimmed.slice(0, 120)}` };
    }
  }
  return null;
}

function applyRepair(state, action) {
  if (action.kind === 'stub-globals') {
    for (const name of action.names) {
      if (!state.globals.includes(name)) state.globals.push(name);
    }
  } else if (action.kind === 'permissive-services') state.permissiveServices = true;
  else if (action.kind === 'permissive-classes') state.permissiveClasses = true;
  else if (action.kind === 'permissive-members') state.permissiveMembers = true;
  else if (action.kind === 'tolerant-stdlib') state.tolerantStdlib = true;
  else if (action.kind === 'suppose') {
    if (action.suppose.wait) state.supposeWait = true;
    if (action.suppose.find) state.supposeFind = true;
    if (action.suppose.values) state.supposeValues = true;
  }
  else if (action.kind === 'skip-line') state.skipLines.push(action.line);
  state.actions.push(action);
  return state;
}

// The source a repaired rerun executes: identical line count, skipped
// lines replaced by a comment naming the repair, so later error line
// numbers still address the same text.
function repairedSource(source, state) {
  if (!state.skipLines.length) return source;
  const skip = new Set(state.skipLines);
  return String(source).split(/\r?\n/)
    .map((line, index) => skip.has(index + 1)
      ? `-- Arena Env auto-repair: skipped erroring line ${index + 1}`
      : line)
    .join('\n');
}

// What the worker/runtime needs to install for this state.
function repairPlan(state) {
  return {
    globals: [...state.globals],
    permissiveServices: state.permissiveServices,
    permissiveClasses: state.permissiveClasses,
    permissiveMembers: state.permissiveMembers,
    tolerantStdlib: state.tolerantStdlib,
    supposeWait: state.supposeWait,
    supposeFind: state.supposeFind,
    supposeValues: state.supposeValues,
  };
}

module.exports = {
  MAX_REPAIRS, newRepairState, nextRepair, applyRepair, repairedSource, repairPlan,
};
