'use strict';
// Bounded, best-effort loop instrumentation for the Luau logger.
//
// A target that never yields (the common anti-tamper guard is a `while true`
// that prints, or retries forever) is only stopped by the host's wall clock,
// and a run killed that way loses every observation it made. Injecting one
// `__step_budget()` call at the top of each loop body lets the simulated
// runtime stop the target itself and report a bounded trace instead.
//
// This is a text/AST transform of untrusted input, so it is deliberately
// conservative:
//   * the tree must parse without errors; otherwise nothing is changed.
//   * only the start of a loop body (a statement position) is touched, never an
//     expression or a string literal, and edits are applied back to front.
//   * the number of inserted calls is capped; loops beyond the cap are counted
//     but not instrumented, and that is reported to the caller.
// It is not a sandbox and does not prove that every loop terminates.
const path = require('node:path');
const SEARCH = [__dirname, process.cwd(), path.resolve(__dirname, '../DiscordBot'), '/app'];
// A minified loader easily carries more than a few hundred loops; the old
// 256 cap left every later loop unguarded, and one unguarded `while true`
// past the cap lost the whole trace to the wall clock. Insertions are one
// short call each and are applied with a single join, so the cap can sit
// far higher. When a caller asks for a smaller cap (dynamic units), the
// selection below spends it on potentially unbounded loops first.
const MAX_LOOPS = 2048;
const MAX_NODES = 2000000;
const LOOP_NODES = new Set(['while_statement', 'repeat_statement', 'for_statement']);

// Spend a limited insertion budget where a hang can actually come from:
// while/repeat and generic-for (iterator-driven) loops first, in source
// order, then numeric-for loops (finite range, however large), also in
// source order. Everything not selected is counted as skipped, never
// silently dropped.
function selectPositions(candidates, maxLoops) {
  const ordered = [...candidates].sort((a, b) =>
    (a.unbounded === b.unbounded ? a.at - b.at : a.unbounded ? -1 : 1));
  const chosen = ordered.slice(0, maxLoops);
  return { positions: chosen, skipped: candidates.length - chosen.length };
}


// Finds the first body keyword (`do`, or the `repeat` keyword itself) after the
// loop header, skipping quoted strings and comments. Used only for loops whose
// body is empty and therefore has no statement to insert before.
function bodyKeywordOffset(source, from, repeatStyle) {
  let i = from;
  const findRepeat = () => {
    while (i < source.length && /\s/.test(source[i])) i++;
    return i;
  };
  if (repeatStyle) {
    const at = findRepeat();
    return source.startsWith('repeat', at) ? at + 'repeat'.length : -1;
  }
  while (i < source.length) {
    const ch = source[i];
    if (ch === '-' && source[i + 1] === '-') {
      const long = /^--\[(=*)\[/.exec(source.slice(i));
      if (long) {
        const close = ']' + long[1] + ']';
        const end = source.indexOf(close, i + long[0].length);
        i = end === -1 ? source.length : end + close.length;
      } else {
        const end = source.indexOf('\n', i);
        i = end === -1 ? source.length : end + 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      i++;
      while (i < source.length && source[i] !== ch) { if (source[i] === '\\') i++; i++; }
      i++;
      continue;
    }
    if (ch === '[') {
      const long = /^\[(=*)\[/.exec(source.slice(i));
      if (long) {
        const close = ']' + long[1] + ']';
        const end = source.indexOf(close, i + long[0].length);
        i = end === -1 ? source.length : end + close.length;
        continue;
      }
    }
    if (source.startsWith('do', i) && !/[A-Za-z0-9_]/.test(source[i + 2] || ' ') && !/[A-Za-z0-9_]/.test(source[i - 1] || ' ')) {
      return i + 2;
    }
    i++;
  }
  return -1;
}

function collectWithTreeSitter(source, limits = {}) {
  const Parser = require(require.resolve('tree-sitter', { paths: SEARCH }));
  const grammar = require(require.resolve('tree-sitter-luau', { paths: SEARCH }));
  const parser = new Parser();
  parser.setLanguage(grammar);
  const tree = parser.parse(source);
  try {
    const partial = tree.rootNode.hasError;
    const candidates = [];
    const maxNodes = limits.maxNodes || MAX_NODES;
    const maxLoops = limits.maxLoops || MAX_LOOPS;
    let loops = 0, unusable = 0, visited = 0;
    const stack = [tree.rootNode];
    while (stack.length) {
      const node = stack.pop();
      if (++visited > maxNodes) return null;
      if (LOOP_NODES.has(node.type)) {
        loops += 1;
        // A grammar gap or a broken tail elsewhere in the file used to
        // abandon guarding entirely. A loop whose own subtree parsed
        // cleanly still has a certain statement position at its body
        // start, so guard those and count the rest as skipped; the
        // partial parse is reported to the caller, never hidden.
        if (node.hasError) { unusable += 1; }
        else {
          const clause = node.namedChildren.find((child) =>
            child.type === 'for_numeric_clause' || child.type === 'for_generic_clause');
          const unbounded = node.type !== 'for_statement' || clause?.type !== 'for_numeric_clause';
          const block = node.childForFieldName('body') ||
            node.namedChildren.find((child) => child.type === 'block');
          // An empty body has no statement to precede; insert right after the
          // block opener instead so `while true do end` is still bounded.
          if (block) {
            candidates.push({ at: block.startIndex, text: ' __step_budget() ', unbounded });
          } else {
            const at = bodyKeywordOffset(source, node.startIndex, node.type === 'repeat_statement');
            if (at < 0) unusable += 1;
            else candidates.push({ at, text: ' __step_budget() ', unbounded });
          }
        }
      }
      const children = node.namedChildren;
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
    if (partial && !candidates.length) return null;
    const { positions, skipped } = selectPositions(candidates, maxLoops);
    return { positions, loops, skipped: skipped + unusable, partial };
  } finally {
    if (typeof tree.delete === 'function') tree.delete();
  }
}

function collectWithLuaparse(source, limits = {}) {
  const luaparse = require(require.resolve('luaparse', { paths: SEARCH }));
  const ast = luaparse.parse(source, { ranges: true, luaVersion: '5.1', comments: false, scope: false });
  const candidates = [];
  const maxNodes = limits.maxNodes || MAX_NODES;
  const maxLoops = limits.maxLoops || MAX_LOOPS;
  let loops = 0, unusable = 0, visited = 0;
  const walk = (node) => {
    if (!node || typeof node !== 'object' || ++visited > maxNodes) return;
    if (Array.isArray(node)) { for (const item of node) walk(item); return; }
    if (typeof node.type !== 'string') return;
    if (node.type === 'WhileStatement' || node.type === 'RepeatStatement' ||
        node.type === 'ForNumericStatement' || node.type === 'ForGenericStatement') {
      loops += 1;
      const unbounded = node.type !== 'ForNumericStatement';
      const body = node.body;
      if (Array.isArray(body) && body.length && body[0] && body[0].range) {
        candidates.push({ at: body[0].range[0], text: ' __step_budget() ', unbounded });
      }
      else {
        // Empty body: place the guard directly after the `do`/`repeat` keyword.
        const text = source.slice(node.range[0], node.range[1]);
        const marker = node.type === 'RepeatStatement' ? /^repeat\b/ : /\bdo\b/;
        const match = marker.exec(text);
        if (match) candidates.push({ at: node.range[0] + match.index + match[0].length, text: ' __step_budget() ', unbounded });
        else unusable += 1;
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'range' || key === 'loc') continue;
      const value = node[key];
      if (value && typeof value === 'object') walk(value);
    }
  };
  walk(ast);
  const { positions, skipped } = selectPositions(candidates, maxLoops);
  return { positions, loops, skipped: skipped + unusable, partial: false };
}

/**
 * @param {string} source Lua/Luau target source.
 * @returns {{source: string, instrumented: boolean, loops: number, skipped: number, reason?: string}}
 */
function instrumentLoops(source, options = {}) {
  if (typeof source !== 'string' || source.length === 0) {
    return { source, instrumented: false, loops: 0, skipped: 0, reason: 'empty' };
  }
  let collected = null;
  // A caller that runs the target itself may want every loop bounded, not the
  // first 256: the caps move, the defaults do not.
  const limits = {
    maxNodes: Math.max(0, Number(options.maxNodes) || 0) || MAX_NODES,
    maxLoops: Math.max(0, Number(options.maxLoops) || 0) || MAX_LOOPS,
  };
  try { collected = collectWithTreeSitter(source, limits); } catch { collected = null; }
  if (!collected) {
    try { collected = collectWithLuaparse(source, limits); } catch {
      // A target the parsers reject (syntax they do not support) is left
      // byte-identical rather than half-rewritten.
      return { source, instrumented: false, loops: 0, skipped: 0, reason: 'unsupported-syntax' };
    }
  }
  if (!collected.positions.length) {
    return { source, instrumented: false, loops: collected.loops, skipped: collected.skipped,
      reason: collected.loops ? 'no-insertion-point' : 'no-loops' };
  }
  const seen = new Set();
  const edits = collected.positions
    .filter((edit) => (seen.has(edit.at) ? false : seen.add(edit.at)))
    .sort((a, b) => a.at - b.at);
  // One join instead of a slice per edit: with thousands of loops in a
  // multi-megabyte minified file, per-edit slicing is quadratic.
  const parts = [];
  let cursor = 0;
  for (const edit of edits) {
    parts.push(source.slice(cursor, edit.at), edit.text);
    cursor = edit.at;
  }
  parts.push(source.slice(cursor));
  return { source: parts.join(''), instrumented: true, loops: collected.loops,
    skipped: collected.skipped, reason: collected.partial ? 'partial-syntax' : undefined };
}

module.exports = { instrumentLoops, MAX_LOOPS };
