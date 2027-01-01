'use strict';

// Trace -> readable pseudo-source reconstruction (host side, pure text).
//
// The Logger trace is a flat list of observed statements with recorder
// variables (v1, v2, ...). This module regroups that observation into the
// shape a reader expects: services first, then each live instance with its
// properties and Parent last, children under their parent (DFS), then the
// remaining observed calls in order. It is a *reconstruction of observed
// behavior in a simulated environment*, never recovered original source:
// handler bodies that were not captured stay explicitly uncaptured, values
// are the simulated ones the trace rendered, and anything not understood
// is carried verbatim in an appendix instead of being silently dropped.
//
// Fail-closed: low coverage, a Luau parse failure, an unavailable parser,
// or output larger than the input trace (plus a fixed header allowance)
// all return no source, only stats.

const RESERVED = new Set(('and break do else elseif end false for function goto if in local nil not or repeat return then true until while continue type export').split(' '));
const QUERY_METHODS = new Set(['GetService', 'FindService', 'IsA', 'FindFirstChild', 'FindFirstChildOfClass',
  'FindFirstChildWhichIsA', 'WaitForChild', 'GetChildren', 'GetDescendants', 'GetAttribute', 'GetAttributes',
  'IsDescendantOf', 'IsAncestorOf', 'GetFullName', 'IsLoaded', 'GetPlayers', 'GetPropertyChangedSignal',
  'GetAttributeChangedSignal', 'Wait', 'Clone']);
const SIDE_EFFECT_METHODS = new Set(['Destroy', 'FireServer', 'InvokeServer', 'FireClient', 'InvokeClient',
  'FireAllClients', 'Fire', 'Invoke', 'SetAttribute', 'Connect', 'Once', 'ConnectParallel', 'Disconnect',
  'Wait', 'Remove', 'ClearAllChildren', 'Kick', 'Teleport', 'LoadCharacter', 'TakeDamage', 'Play', 'Stop']);

function camelWords(text) {
  return String(text || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}
function camelize(text) {
  const words = camelWords(text);
  if (!words.length) return '';
  return words.map((word, i) => {
    const lower = word.toLowerCase();
    if (i === 0) return lower;
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  }).join('');
}
function classLocalName(className) {
  return camelize(className) || 'instance';
}
function sanitizeLocal(base, fallback) {
  let name = camelize(base);
  if (!name) name = fallback || 'value';
  if (/^[0-9]/.test(name)) name = `${fallback || 'value'}${name}`;
  if (RESERVED.has(name)) name = `${name}Value`;
  return name;
}

// 0.80000000000000004 -> 0.8, only when the short form round-trips to the
// same value within float noise; genuine long constants stay untouched.
function normalizeFloats(expr) {
  return String(expr).split(/("(?:[^"\\]|\\.)*")/g).map((part, index) => {
    if (index % 2 === 1) return part;
    return part.replace(/\b\d+\.\d{10,}\b/g, (token) => {
      const value = Number(token);
      if (!Number.isFinite(value)) return token;
      let short = value.toPrecision(12);
      if (short.includes('.') && !short.includes('e')) short = short.replace(/0+$/, '').replace(/\.$/, '');
      const back = Number(short);
      return Math.abs(back - value) <= 1e-12 * Math.max(1, Math.abs(value)) ? short : token;
    });
  }).join('');
}

// Join physical lines that belong to one long-bracket span (captured
// excerpts, static callback comments) into one logical line.
function logicalLines(text) {
  const physical = String(text || '').split('\n');
  const out = [];
  let current = null;
  let level = null;
  const openOf = (line) => {
    for (const match of line.matchAll(/--\[(=*)\[|\[(=*)\[/g)) {
      const lvl = match[1] ?? match[2];
      if (!line.slice(match.index + match[0].length).includes(`]${lvl}]`)) return lvl;
    }
    return null;
  };
  // A rendered value can span physical lines without a long bracket:
  // the graph serializer emits `(function() ... end)()` for cyclic or
  // shared tables, and a long call can wrap. Join while brackets are
  // unbalanced (strings and line comments ignored) so the statement is
  // understood as one local instead of four appendix fragments.
  const bracketBalance = (text) => {
    let balance = 0;
    let quote = null;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === '\\') i++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '-' && text[i + 1] === '-') break;
      if (ch === '(' || ch === '{' || ch === '[') balance++;
      else if (ch === ')' || ch === '}' || ch === ']') balance--;
    }
    return balance;
  };
  let pending = null;
  for (const line of physical) {
    if (current !== null) {
      current += `\n${line}`;
      if (line.includes(`]${level}]`)) { out.push(current); current = null; level = null; }
      continue;
    }
    if (pending !== null) {
      pending += `\n${line}`;
      if (bracketBalance(pending) <= 0) { out.push(pending); pending = null; }
      continue;
    }
    const lvl = openOf(line);
    if (lvl !== null) { current = line; level = lvl; continue; }
    if (!line.trimStart().startsWith('--') && bracketBalance(line) > 0) {
      pending = line;
      continue;
    }
    out.push(line);
  }
  if (current !== null) out.push(current);
  if (pending !== null) out.push(pending);
  return out;
}

function eventToLine(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.kind === 'call') return `local ${event.name} = ${event.path}(${event.args || ''})${event.note || ''}`;
  if (event.kind === 'set') return `${event.path} = ${event.value}`;
  if (event.kind === 'invoke') return `${event.name}(${event.args || ''})`;
  if (event.kind === 'return') return `return ${event.values || ''}`;
  if (typeof event.text === 'string') return event.text;
  return null;
}

const SIMULATED_NOTE = /\s--\[\[ simulated[^\]]*\]\]\s*$/;
const HANDLER_PLACEHOLDER = 'function(...) --[[ function body not captured ]] end';

function parseStatement(rawLine, index) {
  const line = rawLine.replace(/\r$/, '');
  const trimmed = line.trim();
  if (!trimmed) return { kind: 'blank', index };
  if (trimmed.startsWith('--')) {
    const folded = /^-- (?:Astral|Arena)(?: Env)?: host folded (\d+) (?:identical|further) repeat\(s\) of the preceding (\d+) trace line\(s\)/.exec(trimmed)
      || /^-- (?:Astral|Arena)(?: Env)?: anti-loop fold: (\d+) further/.exec(trimmed);
    if (folded) return { kind: 'host-fold', index, folded: Number(folded[1]), text: trimmed };
    if (/^-- Runtime error:/.test(trimmed)) return { kind: 'runtime-error', index, text: trimmed };
    if ((trimmed.startsWith('-- Astral') || trimmed.startsWith('-- Astral'))) return { kind: 'note', index, text: trimmed };
    return { kind: 'comment', index, text: trimmed };
  }
  let body = trimmed.replace(SIMULATED_NOTE, '');
  let match = /^local (v\d+) = Instance\.new\("([^"]+)"(?:\s*,\s*(.+))?\)$/.exec(body);
  if (match) return { kind: 'instance', index, id: match[1], className: match[2], parentExpr: match[3] || null, text: body };
  match = /^local (v\d+) = (.+)$/s.exec(body);
  if (match) return { kind: 'local', index, id: match[1], expr: match[2], text: body };
  match = /^(v\d+)\.([A-Za-z_]\w*) = (.+)$/s.exec(body);
  if (match) return { kind: 'set', index, id: match[1], property: match[2], expr: match[3], text: body };
  match = /^(.+?[.:][A-Za-z_]\w*)\s*= (.+)$/s.exec(body);
  if (match && !/[=<>~]/.test(match[1])) return { kind: 'path-set', index, path: match[1], expr: match[2], text: body };
  if (/^(?:print|warn)\(/.test(body)) return { kind: 'invoke', index, expr: body, text: body };
  if (/^return\b/.test(body)) return { kind: 'return', index, expr: body, text: body };
  match = /^(.+)$/.exec(body);
  // A bare call statement (method call, function call) is understood flow;
  // anything else is appendix material.
  if (/^[A-Za-z_][\w.:]*\(.*\)$/s.test(body) || /^v\d+[.:][A-Za-z_]\w*\(.*\)$/s.test(body)) {
    return { kind: 'call', index, expr: body, text: body };
  }
  return { kind: 'unknown', index, text: line };
}

function methodOf(expr) {
  const match = /:([A-Za-z_]\w*)\s*\(/.exec(expr || '');
  return match ? match[1] : null;
}
function stringArg(expr) {
  const match = /\(\s*"((?:[^"\\]|\\.)*)"/.exec(expr || '');
  if (!match) return null;
  try { return JSON.parse(`"${match[1]}"`); } catch { return match[1]; }
}

// A repeated block is watchdog/probe shaped when it destroys what it made,
// waits on a frame signal, or probes attributes: folding those (with an
// explicit count) never hides payload construction. Ordinary repeated
// construction/prints are left alone.
function isProbeBlock(statements) {
  return statements.some((s) => /:Destroy\(\)/.test(s.text || '')
    || /\.(?:Heartbeat|RenderStepped|Stepped|PreRender|PreSimulation|PostSimulation):Wait\(\)/.test(s.text || '')
    || /GetAttributeChangedSignal\(/.test(s.text || ''));
}
function normalizeShape(text) {
  return String(text || '').replace(/\bv\d+\b/g, 'v#').replace(/\b\d+(?:\.\d+)?\b/g, '#');
}
function foldProbeBlocks(statements, stats) {
  const out = [];
  let i = 0;
  while (i < statements.length) {
    let best = null;
    for (let period = 1; period <= 32; period++) {
      if (i + period * 3 > statements.length) break;
      const block = statements.slice(i, i + period);
      if (block.some((s) => s.kind === 'unknown' || s.kind === 'host-fold')) continue;
      if (!isProbeBlock(block)) continue;
      const shape = block.map((s) => normalizeShape(s.text));
      let repeats = 1;
      outer: while (i + (repeats + 1) * period <= statements.length) {
        for (let k = 0; k < period; k++) {
          if (normalizeShape(statements[i + repeats * period + k].text) !== shape[k]) break outer;
        }
        repeats++;
      }
      if (repeats >= 3 && (!best || repeats * period > best.repeats * best.period)) best = { period, repeats };
    }
    if (best) {
      const foldedCount = best.repeats * best.period;
      stats.foldedBlocks += 1;
      stats.foldedStatements += foldedCount;
      stats.foldedRepeats += best.repeats;
      out.push({
        kind: 'folded', index: statements[i].index, period: best.period, repeats: best.repeats,
        firstText: statements[i].text,
      });
      i += foldedCount;
      continue;
    }
    out.push(statements[i]);
    i++;
  }
  return out;
}

function loadLuauValidator() {
  const path = require('node:path');
  const search = [__dirname, path.resolve(__dirname, '..', 'Core'), process.cwd(), '/app'];
  try {
    const Parser = require(require.resolve('tree-sitter', { paths: search }));
    const Luau = require(require.resolve('tree-sitter-luau', { paths: search }));
    const parser = new Parser();
    parser.setLanguage(Luau);
    return (source) => {
      try { return !parser.parse(source).rootNode.hasError; } catch { return false; }
    };
  } catch {
    return null;
  }
}

/**
 * @param {object} input {text} rendered trace, or {events} structured trace
 * @param {object} [options] {cutoffReason, diagnostics, validate, minCoverage}
 * @returns {{ok:boolean, source:string|null, stats:object}}
 */
function reconstructTrace(input = {}, options = {}) {
  const stats = {
    inputLines: 0, inputBytes: 0, understoodLines: 0, coverage: 0,
    instances: 0, liveInstances: 0, transientInstances: 0, handlers: 0,
    handlersNotCaptured: 0, probeHandlersOmitted: 0, foldedBlocks: 0, foldedStatements: 0, foldedRepeats: 0,
    hostFoldedLines: 0, droppedQueryLocals: 0, droppedLocals: 0, notesFolded: 0,
    guardOutputOmitted: 0, guardWaitsOmitted: 0, handlersExplored: 0,
    appendixLines: 0, outputLines: 0, outputBytes: 0, reason: null,
  };
  let lines;
  if (Array.isArray(input.events)) {
    lines = input.events.map(eventToLine).filter((line) => line !== null);
    stats.inputBytes = Buffer.byteLength(lines.join('\n'), 'utf8');
  } else {
    const text = String(input.text || '');
    lines = logicalLines(text);
    stats.inputBytes = Buffer.byteLength(text, 'utf8');
  }
  const parsed = lines.map(parseStatement).filter((s) => s.kind !== 'blank');
  stats.inputLines = parsed.length;
  if (!parsed.length) { stats.reason = 'empty-trace'; return { ok: false, source: null, stats }; }

  const notes = [];
  const appendix = [];
  const flow = [];
  for (const statement of parsed) {
    if (statement.kind === 'note' || statement.kind === 'comment') { notes.push(statement); continue; }
    if (statement.kind === 'host-fold') { stats.hostFoldedLines += statement.folded; notes.push(statement); continue; }
    if (statement.kind === 'unknown') { appendix.push(statement); continue; }
    flow.push(statement);
  }
  stats.notesFolded = notes.length;
  stats.appendixLines = appendix.length;
  stats.understoodLines = parsed.length - appendix.length;
  stats.coverage = stats.inputLines ? stats.understoodLines / stats.inputLines : 0;

  const folded = foldProbeBlocks(flow, stats);
  // Guard residue: a watchdog that eventually trips in simulation ends the
  // trace with its failure message printed repeatedly, after the payload
  // already ran. That trailing run of identical print/warn lines, following
  // folded watchdog blocks, is anti-tamper output, not payload logic: omit
  // it from the reconstruction and count it in the header (the raw trace
  // beside this file keeps it verbatim). Ordinary duplicate prints without
  // watchdog evidence, distinct prints, and prints followed by more payload
  // are all kept.
  const watchdogPresent = stats.foldedBlocks > 0 || stats.hostFoldedLines > 0;
  if (watchdogPresent) {
    let end = folded.length;
    while (end > 0 && folded[end - 1].kind === 'runtime-error') end--;
    if (end > 0 && folded[end - 1].kind === 'invoke') {
      const text = folded[end - 1].text;
      let start = end;
      while (start > 0 && folded[start - 1].kind === 'invoke' && folded[start - 1].text === text) start--;
      if (end - start >= 2) {
        for (let i = start; i < end; i++) folded[i].guardOmitted = true;
        stats.guardOutputOmitted = end - start;
      }
    }
    // Frame-signal waits outside the folded blocks are the same watchdog
    // polling; counted here, omitted from the flow below.
    stats.guardWaitsOmitted = folded.filter((s) => s.kind === 'local'
      && /\.(?:Heartbeat|RenderStepped|Stepped|PreRender|PreSimulation|PostSimulation):Wait\(\)/.test(s.expr || '')).length;
  }

  // Instance model over the unfolded remainder.
  const instances = new Map();
  const locals = new Map();
  for (const statement of folded) {
    if (statement.kind === 'instance') {
      instances.set(statement.id, {
        id: statement.id, className: statement.className, index: statement.index,
        props: new Map(), parentExpr: statement.parentExpr, children: [],
        destroyed: false, handlers: [], name: null, text: null,
      });
    } else if (statement.kind === 'local') {
      locals.set(statement.id, statement);
    }
  }
  const referenced = new Set();
  const noteRefs = (text) => {
    for (const match of String(text || '').matchAll(/\bv\d+\b/g)) referenced.add(match[0]);
  };
  // Signal receivers arrive as vN.Signal, as a signal-returning call
  // vN:GetAttributeChangedSignal("t"), or in the recorder's shorthand
  // vN:GetAttributeChangedSignal (argument on the preceding query line).
  const signalArgOf = (receiverId, method) => {
    for (const candidate of folded) {
      if (candidate.kind !== 'local') continue;
      const match = new RegExp(`^${receiverId}:${method}\\((\".*\")\\)$`).exec(candidate.expr);
      if (match) return match[1];
    }
    return null;
  };
  const attachHandler = (connect, id, index) => {
    let receiver = /^(v\d+)\.([A-Za-z_]\w*)$/.exec(connect[1]);
    if (receiver && instances.has(receiver[1])) {
      instances.get(receiver[1]).handlers.push({
        signal: receiver[2], receiverExpr: null, op: connect[2], args: connect[3], id, index,
      });
      return receiver[1];
    }
    receiver = /^(v\d+):([A-Za-z_]\w*)(?:\((.*)\))?$/.exec(connect[1]);
    if (receiver && instances.has(receiver[1]) && /Signal$/.test(receiver[2])) {
      const arg = receiver[3] !== undefined ? receiver[3] : signalArgOf(receiver[1], receiver[2]);
      instances.get(receiver[1]).handlers.push({
        signal: receiver[2],
        receiverExpr: `${receiver[1]}:${receiver[2]}(${arg === null ? '' : arg})`,
        op: connect[2], args: connect[3], id, index,
      });
      return receiver[1];
    }
    return null;
  };
  for (const statement of folded) {
    if (statement.kind === 'set' && instances.has(statement.id)) {
      const instance = instances.get(statement.id);
      if (statement.property === 'Parent') instance.parentExpr = statement.expr;
      else instance.props.set(statement.property, statement.expr);
      if (statement.property === 'Name') instance.name = stringArg(`(${statement.expr})`) ?? instance.name;
      if (statement.property === 'Text') instance.text = stringArg(`(${statement.expr})`) ?? instance.text;
      noteRefs(statement.expr);
    } else if (statement.kind === 'local') {
      noteRefs(statement.expr);
      const destroy = /^(v\d+):Destroy\(\)$/.exec(statement.expr);
      if (destroy && instances.has(destroy[1])) instances.get(destroy[1]).destroyed = true;
      const connect = /^(.+):(Connect|Once|ConnectParallel)\((.*)\)$/s.exec(statement.expr);
      if (connect) {
        const attached = attachHandler(connect, statement.id, statement.index);
        if (attached) statement.consumedByInstance = attached;
      }
    } else if (statement.kind === 'call') {
      noteRefs(statement.expr);
      const destroy = /^(v\d+):Destroy\(\)$/.exec(statement.expr);
      if (destroy && instances.has(destroy[1])) instances.get(destroy[1]).destroyed = true;
      const connect = /^(.+):(Connect|Once|ConnectParallel)\((.*)\)$/s.exec(statement.expr);
      if (connect) {
        const attached = attachHandler(connect, null, statement.index);
        if (attached) statement.consumedByInstance = attached;
      }
    } else if (statement.kind === 'instance') {
      noteRefs(statement.parentExpr);
    } else {
      noteRefs(statement.expr || statement.text);
    }
  }
  // Parent/child links between grouped instances.
  for (const instance of instances.values()) {
    const parentId = instance.parentExpr && /^v\d+$/.test(instance.parentExpr.trim())
      ? instance.parentExpr.trim() : null;
    instance.parentId = parentId && instances.has(parentId) ? parentId : null;
    if (instance.parentId) instances.get(instance.parentId).children.push(instance);
  }
  for (const instance of instances.values()) {
    instance.children.sort((a, b) => a.index - b.index);
  }
  // Grouped = live, or destroyed but carrying observed content (props,
  // name/text, handlers, grouped children). Bare create+destroy probes are
  // counted as transient, never silently vanished.
  const grouped = new Set();
  const isProbeHandler = (handler) => handler.signal === 'GetAttributeChangedSignal'
    || handler.signal === 'GetPropertyChangedSignal';
  const decideGrouped = (instance) => {
    if (grouped.has(instance.id)) return true;
    const childGrouped = instance.children.some(decideGrouped);
    const realHandlers = instance.handlers.filter((h) => !isProbeHandler(h));
    // A destroyed instance whose only content is an attribute/property
    // probe handler is watchdog scaffolding: counted as transient, with
    // its probe handlers counted separately, never shown as payload.
    const keep = instance.props.size > 0 || realHandlers.length > 0 || childGrouped
      || (!instance.destroyed && (instance.parentExpr || instance.children.length > 0));
    if (keep) grouped.add(instance.id);
    else stats.probeHandlersOmitted += instance.handlers.filter(isProbeHandler).length;
    return keep;
  };
  for (const instance of instances.values()) decideGrouped(instance);
  // A destroyed root whose whole subtree is bare (no props, no real
  // handlers anywhere) is a probe pair, not payload: count it transient.
  const subtreeBare = (instance) => instance.props.size === 0
    && instance.handlers.every(isProbeHandler)
    && instance.children.every(subtreeBare);
  const ungroupSubtree = (instance) => {
    grouped.delete(instance.id);
    stats.probeHandlersOmitted += instance.handlers.filter(isProbeHandler).length;
    instance.children.forEach(ungroupSubtree);
  };
  for (const instance of instances.values()) {
    if (instance.destroyed && grouped.has(instance.id) && subtreeBare(instance)) {
      ungroupSubtree(instance);
    }
  }
  const hasContent = [...grouped].some((id) => {
    const instance = instances.get(id);
    return instance.props.size > 0 || instance.handlers.length > 0 || instance.parentExpr;
  });
  if (hasContent) {
    for (const instance of instances.values()) {
      const bare = instance.props.size === 0 && instance.handlers.length === 0
        && !instance.parentExpr && instance.children.length === 0;
      if (bare && grouped.has(instance.id)) grouped.delete(instance.id);
    }
  }
  stats.instances = instances.size;
  stats.liveInstances = [...instances.values()].filter((i) => !i.destroyed).length;
  stats.transientInstances = instances.size - grouped.size;

  // Semantic names, collision-suffixed in creation order.
  const usedNames = new Set(['game', 'workspace', 'script', 'Instance', 'Enum', 'UDim2', 'UDim', 'Color3', 'Vector3', 'Vector2', 'CFrame', 'BrickColor']);
  const rename = new Map();
  const claim = (base) => {
    let name = base;
    let suffix = 2;
    while (usedNames.has(name)) name = `${base}${suffix++}`;
    usedNames.add(name);
    return name;
  };
  const orderedInstances = [...instances.values()].sort((a, b) => a.index - b.index);
  for (const instance of orderedInstances) {
    if (!grouped.has(instance.id)) continue;
    let base;
    if (instance.name) base = sanitizeLocal(instance.name, classLocalName(instance.className));
    else if (instance.text) {
      base = sanitizeLocal(instance.text, classLocalName(instance.className));
      const suffix = /(Button|Label|Box|Frame|Gui)$/.exec(instance.className);
      if (suffix && !base.toLowerCase().endsWith(suffix[1].toLowerCase())) {
        base += suffix[1];
      }
    } else base = classLocalName(instance.className);
    instance.localName = claim(base);
    rename.set(instance.id, instance.localName);
  }
  // Services and kept query locals.
  const services = new Map();
  const keptLocals = [];
  for (const statement of folded) {
    if (statement.kind !== 'local' || statement.consumedByInstance) continue;
    const method = methodOf(statement.expr);
    const service = /^game:GetService\("([^"]+)"\)$/.exec(statement.expr)
      || /^game:FindService\("([^"]+)"\)$/.exec(statement.expr);
    if (service) {
      if (!services.has(service[1])) {
        const base = sanitizeLocal(service[1], 'service');
        services.set(service[1], claim(base.charAt(0).toUpperCase() + base.slice(1)));
      }
      rename.set(statement.id, services.get(service[1]));
      statement.serviceName = service[1];
      continue;
    }
    const isQuery = method && QUERY_METHODS.has(method);
    const isSideEffect = (method && SIDE_EFFECT_METHODS.has(method)) || /^(?:print|warn)\(/.test(statement.expr);
    if (!referenced.has(statement.id) && isQuery && !isSideEffect) {
      stats.droppedQueryLocals++;
      statement.dropped = true;
      continue;
    }
    if (!referenced.has(statement.id) && !isSideEffect && !isQuery) {
      // Unused pure local: dropped with a count, unless it looks like a
      // loader/remote result a reader would want (kept in flow instead).
      if (/loadstring|HttpGet|GetAsync|PostAsync|RequestAsync/.test(statement.expr)) {
        keptLocals.push(statement);
      } else {
        stats.droppedLocals++;
        statement.dropped = true;
      }
      continue;
    }
    keptLocals.push(statement);
  }
  for (const statement of keptLocals) {
    if (!referenced.has(statement.id)) continue;
    const method = methodOf(statement.expr);
    let base = null;
    if (method === 'WaitForChild' || method === 'FindFirstChild' || method === 'FindFirstChildOfClass') {
      base = sanitizeLocal(stringArg(statement.expr) || 'child', 'child');
    } else if (method) base = sanitizeLocal(method.replace(/^(?:Get|Find)/, ''), 'value');
    else base = 'value';
    statement.localName = claim(base);
    rename.set(statement.id, statement.localName);
  }

  // The exact static callback source comment repeats verbatim when one
  // handler factory registers many buttons; keep the first, count repeats.
  const seenStatic = new Set();
  const dedupeStatic = (text) => String(text).replace(
    /--\[(=+)\[ (?:Astral|Arena)(?: Env)?: exact static callback source[\s\S]*?\]\1\]/g,
    (block) => {
      if (seenStatic.has(block)) return '--[[ static callback source identical to an earlier handler; see trace ]]';
      seenStatic.add(block);
      return block;
    });
  const rewrite = (expr) => normalizeFloats(String(expr || ''))
    .replace(/\bv\d+\b/g, (id) => rename.get(id) || id)
    .replace(/\bgame\.([A-Za-z_]\w*)/g, (whole, name) => (services.has(name) ? services.get(name) : whole));

  // A service only the watchdog waits touched (RunService for Heartbeat)
  // is guard scaffolding once those waits are omitted; do not declare it.
  const frameWait = (s) => s.kind === 'local'
    && /\.(?:Heartbeat|RenderStepped|Stepped|PreRender|PreSimulation|PostSimulation):Wait\(\)/.test(s.expr || '');
  if (watchdogPresent) {
    for (const [serviceName] of [...services]) {
      const used = folded.some((s) => !s.serviceName && !s.guardOmitted && !frameWait(s)
        && (String(s.text || '').includes(`game.${serviceName}`)
          || String(s.expr || '').includes(`game.${serviceName}`)));
      if (!used) services.delete(serviceName);
    }
  }
  // Explored handler bodies, queued per signal: synthetic-exploration
  // scenario traces from the host, rendered inside the handler they belong
  // to and labeled synthetic. The scenario replays the same source, so
  // recorder variables register in the same order and known ids rename
  // through the baseline map; unknown ids stay as recorded.
  const exploredBySignal = new Map();
  for (const entry of options.exploredHandlers || []) {
    if (!entry || !entry.signal || typeof entry.trace !== 'string') continue;
    if (!exploredBySignal.has(entry.signal)) exploredBySignal.set(entry.signal, []);
    exploredBySignal.get(entry.signal).push(entry.trace);
  }
  const exploredBody = (signal) => {
    const queue = exploredBySignal.get(signal);
    if (!queue || !queue.length) return null;
    const body = [];
    for (const line of logicalLines(queue[0])) {
      const statement = parseStatement(line, 0);
      if (statement.kind === 'blank' || statement.kind === 'comment' || statement.kind === 'note'
        || statement.kind === 'host-fold') continue;
      if (statement.kind === 'unknown') continue;
      body.push(rewrite(statement.text.replace(SIMULATED_NOTE, '')));
    }
    if (!body.length) return null;
    queue.shift();
    stats.handlersExplored++;
    const capped = body.slice(0, 40);
    if (body.length > capped.length) {
      capped.push(`-- synthetic handler trace truncated: ${body.length - capped.length} further line(s) in the trace file`);
    }
    return capped;
  };

  const out = [];
  const cutoff = options.cutoffReason || (options.diagnostics && options.diagnostics.cutoffReason) || '';
  out.push('-- Reconstructed partial pseudo-source from a Logger trace (simulated behavior).');
  out.push('-- NOT original source: names/grouping/order inferred.'
    + ` Coverage ${stats.understoodLines}/${stats.inputLines}, cutoff ${cutoff || 'none'}`
    + `, folded probes ${stats.foldedBlocks}, transient ${stats.transientInstances}`
    + `, dropped locals ${stats.droppedQueryLocals + stats.droppedLocals}`
    + (stats.guardOutputOmitted ? `, guard output omitted ${stats.guardOutputOmitted}` : '')
    + (stats.guardWaitsOmitted ? `, guard waits omitted ${stats.guardWaitsOmitted}` : '')
    + `, appendix ${stats.appendixLines}.`);
  out.push('');

  if (services.size) {
    for (const [serviceName, localName] of services) {
      out.push(`local ${localName} = game:GetService(${JSON.stringify(serviceName)})`);
    }
    out.push('');
  }
  // Kept locals that instance blocks depend on (e.g. a WaitForChild parent)
  // are declared before the instances; the rest stay in observed flow.
  const instanceRefs = new Set();
  for (const instance of orderedInstances) {
    if (!grouped.has(instance.id)) continue;
    noteRefsInto(instance.parentExpr, instanceRefs);
    for (const expr of instance.props.values()) noteRefsInto(expr, instanceRefs);
  }
  function noteRefsInto(text, set) {
    for (const match of String(text || '').matchAll(/\bv\d+\b/g)) set.add(match[0]);
  }
  const earlyLocals = keptLocals.filter((s) => instanceRefs.has(s.id)
    && ![...String(s.expr).matchAll(/\bv\d+\b/g)].some((m) => grouped.has(m[0])));
  const earlyIds = new Set(earlyLocals.map((s) => s.id));
  for (const statement of earlyLocals) {
    out.push(statement.localName
      ? `local ${statement.localName} = ${rewrite(statement.expr)}`
      : rewrite(statement.expr));
  }
  if (earlyLocals.length) out.push('');

  const emitted = new Set();
  const breadcrumb = (instance) => {
    const parts = [];
    let current = instance;
    const seen = new Set();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      parts.unshift(current.name || current.text || current.className);
      current = current.parentId ? instances.get(current.parentId) : null;
    }
    return parts.join(' > ');
  };
  const emitInstance = (instance) => {
    if (emitted.has(instance.id)) return;
    emitted.add(instance.id);
    // Dependencies first: a property/parent referencing another grouped
    // instance needs that local declared before this block.
    const deps = new Set();
    noteRefsInto(instance.parentExpr, deps);
    for (const expr of instance.props.values()) noteRefsInto(expr, deps);
    for (const dep of deps) {
      if (dep !== instance.id && grouped.has(dep)) emitInstance(instances.get(dep));
    }
    if (instance.parentId && grouped.has(instance.parentId)) {
      out.push(`-- ${breadcrumb(instance)}`);
    }
    out.push(`local ${instance.localName} = Instance.new(${JSON.stringify(instance.className)})`);
    for (const [property, expr] of instance.props) {
      out.push(`${instance.localName}.${property} = ${rewrite(expr)}`);
    }
    if (instance.parentExpr) {
      const parentId = /^v\d+$/.test(instance.parentExpr.trim()) ? instance.parentExpr.trim() : null;
      if (parentId && instances.has(parentId) && !grouped.has(parentId)) {
        out.push(`${instance.localName}.Parent = nil -- observed parent was a transient probe instance (counted in header)`);
      } else {
        out.push(`${instance.localName}.Parent = ${rewrite(instance.parentExpr)}`);
      }
    }
    for (const handler of instance.handlers) {
      stats.handlers++;
      const captured = !handler.args.includes('function body not captured');
      let connectionLocal = '';
      if (handler.id && referenced.has(handler.id)) {
        if (!rename.has(handler.id)) rename.set(handler.id, claim(sanitizeLocal(`${handler.signal}Connection`, 'connection')));
        connectionLocal = `local ${rename.get(handler.id)} = `;
      }
      const receiver = handler.receiverExpr ? rewrite(handler.receiverExpr) : `${instance.localName}.${handler.signal}`;
      const body = captured ? null : exploredBody(handler.signal);
      if (body) {
        out.push(`${connectionLocal}${receiver}:${handler.op}(function(...)`);
        out.push('    -- body observed via synthetic exploration (event did not fire)');
        for (const line of body) out.push(`    ${line}`);
        out.push('end)');
      } else {
        if (!captured) stats.handlersNotCaptured++;
        out.push(`${connectionLocal}${receiver}:${handler.op}(${dedupeStatic(rewrite(handler.args))})`
          + (captured ? '' : ' -- handler body not captured'));
      }
    }
    for (const child of instance.children) {
      if (grouped.has(child.id)) emitInstance(child);
    }
    if (instance.destroyed) {
      out.push(`${instance.localName}:Destroy() -- observed destroyed`);
    }
  };
  const roots = orderedInstances.filter((i) => grouped.has(i.id)
    && (!i.parentId || !grouped.has(i.parentId)));
  if (roots.length) {
    for (const root of roots) emitInstance(root);
    for (const instance of orderedInstances) {
      if (grouped.has(instance.id) && !emitted.has(instance.id)) emitInstance(instance);
    }
  }

  const flowLines = [];
  const signalOfConnect = (receiver) => {
    const match = /\.([A-Za-z_]\w*)$/.exec(receiver || '')
      || /:(Get(?:Attribute|Property)ChangedSignal)(?:\(.*\))?$/.exec(receiver || '');
    return match ? match[1] : null;
  };
  const pushExploredConnect = (prefix, receiver, op, signal) => {
    const body = signal ? exploredBody(signal) : null;
    if (!body) return false;
    flowLines.push(`${prefix}${rewrite(receiver)}:${op}(function(...)`);
    flowLines.push('    -- body observed via synthetic exploration (event did not fire)');
    for (const line of body) flowLines.push(`    ${line}`);
    flowLines.push('end)');
    return true;
  };
  for (const statement of folded) {
    if (statement.guardOmitted) continue;
    if (watchdogPresent && frameWait(statement)) continue;
    if (statement.kind === 'instance') continue;
    if (statement.kind === 'set') {
      if (grouped.has(statement.id)) continue;
      if (instances.has(statement.id)) continue; // transient probe property, counted in header
      flowLines.push(`${rewrite(statement.id)}.${statement.property} = ${rewrite(statement.expr)}`);
      continue;
    }
    if (statement.kind === 'folded') {
      // Counted in the header; no watchdog line in the reconstructed flow.
      continue;
    }
    if (statement.kind === 'runtime-error') { flowLines.push(statement.text); continue; }
    if (statement.consumedByInstance || statement.dropped || statement.serviceName) continue;
    if (earlyIds.has(statement.id)) continue;
    if (statement.kind === 'local') {
      const method = methodOf(statement.expr);
      const receiverId = /^(v\d+)[.:]/.exec(statement.expr);
      if (receiverId && instances.has(receiverId[1]) && !grouped.has(receiverId[1])) continue;
      if (method === 'Destroy' && receiverId && grouped.has(receiverId[1])) continue;
      const connect = /^(.+):(Connect|Once|ConnectParallel)\((.*)\)$/s.exec(statement.expr);
      if (connect) {
        stats.handlers++;
        if (connect[3].includes('function body not captured')
          && pushExploredConnect(statement.localName ? `local ${statement.localName} = ` : '',
            connect[1], connect[2], signalOfConnect(connect[1]))) continue;
        if (connect[3].includes('function body not captured')) stats.handlersNotCaptured++;
      }
      if (statement.localName) flowLines.push(`local ${statement.localName} = ${rewrite(statement.expr)}`
        + (connect && connect[3].includes('function body not captured')
          ? ' -- handler body not captured' : ''));
      else if (method === 'Wait') flowLines.push(`-- observed wait: ${rewrite(statement.expr)} (simulated)`);
      else flowLines.push(rewrite(statement.expr)
        + (connect && connect[3].includes('function body not captured')
          ? ' -- handler body not captured' : ''));
      continue;
    }
    if (statement.kind === 'path-set') { flowLines.push(`${rewrite(statement.path)} = ${rewrite(statement.expr)}`); continue; }
    if (statement.kind === 'invoke' || statement.kind === 'call' || statement.kind === 'return') {
      const receiverId = /^(v\d+)[.:]/.exec(statement.expr);
      if (receiverId && instances.has(receiverId[1]) && !grouped.has(receiverId[1])) continue;
      if (receiverId && grouped.has(receiverId[1]) && /:Destroy\(\)$/.test(statement.expr)) continue;
      const connect = /^(.+):(Connect|Once|ConnectParallel)\((.*)\)$/s.exec(statement.expr);
      if (connect) {
        stats.handlers++;
        if (connect[3].includes('function body not captured')
          && pushExploredConnect('', connect[1], connect[2], signalOfConnect(connect[1]))) continue;
        if (connect[3].includes('function body not captured')) stats.handlersNotCaptured++;
      }
      flowLines.push(rewrite(statement.expr)
        + (connect && connect[3].includes('function body not captured')
          ? ' -- handler body not captured' : ''));
    }
  }
  const collapsedFlow = [];
  for (let i = 0; i < flowLines.length; i++) {
    if (flowLines[i].startsWith('-- observed wait:')) {
      let run = 1;
      while (i + run < flowLines.length && flowLines[i + run] === flowLines[i]) run++;
      collapsedFlow.push(run > 1
        ? `-- observed wait x${run}: ${flowLines[i].slice('-- observed wait: '.length)}`
        : flowLines[i]);
      i += run - 1;
      continue;
    }
    collapsedFlow.push(flowLines[i]);
  }
  if (collapsedFlow.length) {
    out.push('-- Observed calls');
    out.push(...collapsedFlow);
    out.push('');
  }
  if (stats.handlersNotCaptured > 0) {
    out.push(`-- ${stats.handlersNotCaptured} handler body(ies) not captured; not reconstructed.`);
  }
  if (appendix.length) {
    out.push('');
    out.push(`-- Appendix: ${appendix.length} trace line(s) not understood, carried verbatim (not code):`);
    let level = '';
    const body = appendix.map((s) => s.text).join('\n');
    while (body.includes(`]${level}]`)) level += '=';
    // Long-comment appendix with a level that cannot collide with content.
    out.push(`--[${level}[`);
    out.push(body);
    out.push(`]${level}]`);
  }
  const source = `${out.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
  stats.outputLines = source.split('\n').length - 1;
  stats.outputBytes = Buffer.byteLength(source, 'utf8');

  const minCoverage = Number.isFinite(options.minCoverage) ? options.minCoverage : 0.8;
  if (stats.coverage < minCoverage) { stats.reason = 'low-coverage'; return { ok: false, source: null, stats }; }
  // The reconstruction travels beside the trace, never instead of it, and
  // carries a fixed honesty header; a small trace therefore gets a fixed
  // allowance over its own size. Large traces stay bounded by their size.
  if (stats.outputBytes > stats.inputBytes + 384) { stats.reason = 'larger-than-trace'; return { ok: false, source: null, stats }; }
  const validate = typeof options.validate === 'function' ? options.validate : loadLuauValidator();
  if (!validate) { stats.reason = 'validator-unavailable'; return { ok: false, source: null, stats }; }
  if (!validate(source)) { stats.reason = 'parse-failed'; return { ok: false, source: null, stats }; }
  stats.reason = null;
  return { ok: true, source, stats };
}

module.exports = { reconstructTrace, normalizeFloats, camelize, sanitizeLocal };
