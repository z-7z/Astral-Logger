'use strict';

// Runtime entry/exit instrumentation for the isolated Luau Names Logger. This
// does not decrypt by itself: it adds bounded callbacks bracketing function
// bodies in the source that reaches the interpreter, including source passed
// to loadstring, so body events can be attributed to their function.
// Unsupported or ambiguous syntax is left byte-for-byte unchanged.
const path = require('node:path');
const SEARCH = [__dirname, process.cwd(), path.resolve(__dirname, '../DiscordBot'), '/app'];
const MAX_FUNCTIONS = 5000;
// The parser already built the whole tree before traversal starts, so a
// low node cap only threw away instrumentation for large minified files;
// traversal itself is linear. The function cap still bounds edit count.
const MAX_NODES = 2000000;

function cleanName(text) {
  // `T["run"]` and `T.run` are the same member; report the readable form
  // so one function is not logged under two spellings.
  return String(text || '').replace(/\s+/g, ' ').trim()
    .replace(/\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g, '.$1')
    .slice(0, 120);
}

// The variable a table constructor is stored in, when that is statically
// visible: `local T = {...}`, `T = {...}`, `handlers.list = {...}`, or a
// named field of an outer table (`local T = { sub = {...} }` -> `T.sub`).
function tableOwner(tableNode) {
  const parent = tableNode.parent;
  if (!parent) return null;
  if (parent.type === 'expression_list' && parent.parent?.type === 'assignment_statement') {
    const assignment = parent.parent;
    const left = assignment.namedChildren.find(child => child.type === 'variable_list');
    const right = assignment.namedChildren.find(child => child.type === 'expression_list');
    const index = right ? right.namedChildren.indexOf(tableNode) : -1;
    const target = left?.namedChildren[Math.max(0, index)];
    if (target) return cleanName(target.text);
  }
  if (parent.type === 'field') {
    const key = parent.namedChildren[0];
    const outer = parent.parent?.type === 'table_constructor' ? tableOwner(parent.parent) : null;
    if (key && key !== tableNode && key.type === 'identifier') {
      return outer ? `${outer}.${key.text}` : key.text;
    }
    if (key && key !== tableNode && key.type === 'string') {
      const content = key.namedChildren.find(child => child.type === 'string_content');
      if (content) return outer ? `${outer}.${content.text}` : content.text;
    }
  }
  // A table with no variable of its own still has a visible role at its
  // construction site, and naming that role beats a bare field name that
  // could belong to any table: the metamethod table of a setmetatable
  // call, a returned table, or a table handed to a registration call.
  if (parent.type === 'arguments' && parent.parent?.type === 'function_call') {
    const callee = parent.parent.namedChildren[0];
    const calleeText = callee ? cleanName(callee.text) : '';
    const position = parent.namedChildren.indexOf(tableNode);
    if (calleeText === 'setmetatable' && position === 1) return 'metatable';
    if (calleeText) return cleanName(`${calleeText} argument`);
  }
  if (parent.type === 'expression_list' && parent.parent?.type === 'return_statement') {
    return 'returned table';
  }
  return null;
}

function inferName(node, source, index) {
  if (node.type === 'function_declaration') {
    const declaration = node.childForFieldName('name');
    if (declaration) return cleanName(declaration.text);
  }
  const parent = node.parent;
  // Table-constructor field: `run = function`, `["jump"] = function`,
  // `[3] = function`, or a positional entry. Prefix with the table's owner
  // when visible so `T.run` is not reported as a bare `run`, and a string or
  // numeric key is not misreported as the table itself.
  if (parent?.type === 'field' && parent.parent?.type === 'table_constructor') {
    const owner = tableOwner(parent.parent);
    const key = parent.namedChildren[0];
    if (key && key !== node) {
      if (key.type === 'identifier') return cleanName(owner ? `${owner}.${key.text}` : key.text);
      if (key.type === 'string') {
        const content = key.namedChildren.find(child => child.type === 'string_content');
        if (content) return cleanName(owner ? `${owner}.${content.text}` : content.text);
      }
      if (key.type === 'number') return cleanName(owner ? `${owner}[${key.text}]` : `[${key.text}]`);
    }
    const position = parent.parent.namedChildren.indexOf(parent) + 1;
    if (owner) return cleanName(`${owner}[${position}]`);
    return `anonymous@${node.startPosition.row + 1}`;
  }
  // Callback argument: `btn.MouseButton1Click:Connect(function ...)` is a
  // handler for that signal, `task.spawn(function ...)` a spawned callback.
  // Naming the registration site is evidence from the source itself, not a
  // guess at an original name.
  if (parent?.type === 'arguments' && parent.parent?.type === 'function_call') {
    const callee = parent.parent.namedChildren[0];
    if (callee) {
      const text = cleanName(callee.text);
      const connect = /^(.*)[:.](Connect|ConnectParallel|Once)$/.exec(text);
      if (connect) return cleanName(`${connect[1]} handler`);
      // Named registrations carry the handler's own name as a string
      // argument: BindToRenderStep("Cam", priority, fn) and
      // BindAction("Jump", fn, ...) name the callback in the source.
      const named = /[:.](BindToRenderStep|BindAction|BindActionAtPriority)$/.exec(text);
      const first = parent.namedChildren[0];
      if (named && first?.type === 'string') {
        const content = first.namedChildren.find(child => child.type === 'string_content');
        if (content?.text) {
          const kind = named[1] === 'BindToRenderStep' ? 'render-step handler' : 'action handler';
          return cleanName(`${content.text} ${kind}`);
        }
      }
      if (/(^|[:.])BindToClose$/.test(text)) return 'BindToClose handler';
      // A registration call that carries the handler's name as its first
      // string argument (`Register("Jump", fn)`, `lib:AddCallback("x", fn)`)
      // names the callback in the source itself; keep the callee in the
      // label so the evidence stays visible.
      const calleeName = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(text)?.[1] || '';
      if (/^(register|bind|add|hook|listen|subscribe|on)/i.test(calleeName)
          && first?.type === 'string' && parent.namedChildren.indexOf(node) > 0) {
        const content = first.namedChildren.find(child => child.type === 'string_content');
        if (content?.text) return cleanName(`${content.text} (${text} callback)`);
      }
      if (text) return cleanName(`${text} callback`);
    }
  }
  // Returned closure: `local function factory() return function ... end end`.
  if (parent?.type === 'expression_list' && parent.parent?.type === 'return_statement') {
    let current = parent.parent;
    while (current?.parent) {
      current = current.parent;
      if (current.type === 'function_declaration') {
        const declaration = current.childForFieldName('name');
        if (declaration) return cleanName(`${declaration.text} returned function`);
        break;
      }
      if (current.type === 'function_definition') break;
    }
    return `anonymous@${node.startPosition.row + 1}`;
  }
  let current = node;
  while (current?.parent && current.parent.type !== 'source_file' && current.parent.type !== 'chunk') {
    const ancestor = current.parent;
    if (ancestor.type === 'expression_list' && ancestor.parent?.type === 'assignment_statement') {
      const assignment = ancestor.parent;
      const right = assignment.namedChildren.find(child => child.type === 'expression_list');
      const left = assignment.namedChildren.find(child => child.type === 'variable_list');
      // The lvalue matching this rvalue position, not the position among
      // functions: `local x, f = 1, function() ... end` names f, not x.
      const position = right ? right.namedChildren.indexOf(current) : -1;
      const target = position >= 0 ? left?.namedChildren[position] : left?.namedChildren[index];
      if (right === ancestor && target) return cleanName(target.text);
    }
    if (ancestor.type === 'field') {
      const key = ancestor.namedChildren[0];
      if (key && key !== node && key.type === 'identifier') return cleanName(key.text);
    }
    current = ancestor;
  }
  return `anonymous@${node.startPosition.row + 1}`;
}

function instrumentNameCalls(source, { hookName, sourceKind = 'input', maxFunctions = MAX_FUNCTIONS } = {}) {
  const unchanged = (reason, functions = 0) => ({source, instrumented:0, functions, skipped:Math.max(0, functions), reason});
  if (typeof source !== 'string' || !source.length) return unchanged('empty');
  if (typeof hookName !== 'string' || !/^__arena_name_logger_[a-f0-9]{24}$/.test(hookName)) return unchanged('invalid-hook-name');
  const escaped = hookName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`(^|[^A-Za-z0-9_])${escaped}($|[^A-Za-z0-9_])`).test(source)) return unchanged('hook-name-collision');
  let tree;
  try {
    const Parser = require(require.resolve('tree-sitter', {paths:SEARCH}));
    const Luau = require(require.resolve('tree-sitter-luau', {paths:SEARCH}));
    const parser = new Parser(); parser.setLanguage(Luau);
    tree = parser.parse(source);
    // A parse error somewhere (grammar gap, broken tail) or more functions
    // than the edit cap used to abandon name logging for the whole file.
    // Functions whose own subtree parsed cleanly still have a certain
    // body position, so instrument those -- the first maxFunctions in
    // source order -- and report exactly how many were skipped and why.
    const partialParse = tree.rootNode.hasError;
    const funcs = [];
    const stack = [tree.rootNode];
    let visited = 0;
    let nodeLimited = false;
    while (stack.length) {
      const node = stack.pop();
      if (++visited > MAX_NODES) { nodeLimited = true; break; }
      if (node.type === 'function_definition' || node.type === 'function_declaration') {
        funcs.push(node);
      }
      for (let i = node.namedChildCount - 1; i >= 0; i--) stack.push(node.namedChild(i));
    }
    if (!funcs.length) {
      return {source, instrumented:0, functions:0, skipped:0,
        reason: partialParse ? 'unsupported-syntax' : 'no-functions'};
    }
    funcs.sort((a, b) => a.startIndex - b.startIndex);
    const usable = funcs.filter(fn => !fn.hasError);
    const selected = usable.slice(0, maxFunctions);
    const skipped = funcs.length - selected.length;
    const limitReason = nodeLimited ? 'node-limit-partial'
      : usable.length > maxFunctions ? 'function-limit-partial'
      : partialParse ? 'partial-syntax' : null;
    if (!selected.length) return unchanged('unsupported-syntax', funcs.length);
    const edits = [];
    for (const fn of selected) {
      const body = fn.childForFieldName('body') || fn.namedChildren.find(child => child.type === 'block');
      // An empty body has no block node at all; the hook then goes just
      // before the closing `end` token, so stub handlers and placeholder
      // methods are still logged when they run instead of being skipped.
      let insertAt = body?.startIndex;
      if (insertAt === undefined) {
        const endToken = fn.children.filter(child => child.type === 'end').at(-1);
        if (!endToken) continue;
        insertAt = endToken.startIndex;
      }
      let name = inferName(fn, source, 0);
      // For multiple values on one assignment, use the lvalue at this
      // function's rvalue position (`local x, f = 1, function...` -> f).
      if (fn.type === 'function_definition' && fn.parent?.type === 'expression_list' && fn.parent.parent?.type === 'assignment_statement') {
        const rhs = fn.parent;
        const assignment = rhs.parent;
        const left = assignment.namedChildren.find(child => child.type === 'variable_list');
        const index = rhs.namedChildren.indexOf(fn);
        if (index >= 0 && left?.namedChildren[index]) name = cleanName(left.namedChildren[index].text);
      }
      // Table-field names (including the owner prefix) come from inferName;
      // do not overwrite them with the bare key here.
      const line = fn.startPosition.row + 1;
      const label = JSON.stringify(name);
      const kind = JSON.stringify(sourceKind);
      edits.push({at:insertAt, text:`${hookName}(${label},${line},${kind}); `});
      // Exit hooks bracket the body events the Logger records while this
      // function runs, so reconstruction can nest them inside the
      // definition instead of flattening them at the call site. One exit
      // goes before every return that belongs to this function (never a
      // nested function's return), plus one fallthrough exit before the
      // closing `end` when the body does not already end in a return --
      // a statement after a block-final return would not parse.
      const exitText = `${hookName}(${label},${line},${kind},"exit"); `;
      const returnStack = body ? [...body.namedChildren] : [];
      while (returnStack.length) {
        const node = returnStack.pop();
        if (node.type === 'function_definition' || node.type === 'function_declaration') continue;
        if (node.type === 'return_statement') {
          edits.push({at:node.startIndex, text:exitText});
          continue;
        }
        for (let i = node.namedChildCount - 1; i >= 0; i--) returnStack.push(node.namedChild(i));
      }
      const lastStatement = body?.namedChildren.at(-1);
      if (!lastStatement || lastStatement.type !== 'return_statement') {
        const endToken = fn.children.filter(child => child.type === 'end').at(-1);
        if (endToken && endToken.startIndex >= insertAt) {
          edits.push({at:endToken.startIndex, text:exitText});
        }
      }
    }
    if (!edits.length) return unchanged('no-function-bodies', funcs.length);
    edits.sort((a,b) => a.at - b.at);
    // Single join: per-edit slicing is quadratic on a large minified file
    // with thousands of hooks.
    const parts = [];
    let cursor = 0;
    for (const edit of edits) {
      if (edit.at < cursor) continue;
      parts.push(source.slice(cursor, edit.at), edit.text);
      cursor = edit.at;
    }
    parts.push(source.slice(cursor));
    return {source:parts.join(''), instrumented:edits.length, functions:funcs.length,
      skipped: skipped + (selected.length - edits.length), reason:limitReason};
  } catch {
    return unchanged('parser-unavailable');
  } finally {
    if (typeof tree?.delete === 'function') tree.delete();
  }
}

module.exports = {instrumentNameCalls, MAX_FUNCTIONS};
