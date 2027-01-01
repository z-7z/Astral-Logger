'use strict';
// Closure instrumentation for the Luau logger: real getupvalues /
// getconstants / hookfunction semantics for target-authored closures.
//
// The Luau VM here cannot introspect a closure's upvalues or proto
// constants, and a plain Lua closure cannot be mutated in place, so the
// executor surface used to answer empty tables and record hooks without
// dispatching them. This transform rewrites each function in a unit that
// mentions the introspection surface into
//
//   __arena_closure_<random>(function(...) ... end,
//       function() return {upvalue1, upvalue2} end,          -- live getter
//       function(i, v) if i == 1 then upvalue1 = v ... end end,
//       {"constant", 42, true})                              -- proto constants
//
// The runtime register function returns a dispatch wrapper: calls go to
// the installed hook when hookfunction set one, otherwise to the original
// closure (tail call, so yields and return arity are preserved). The
// getter/setter thunks are created at the definition site, so they capture
// the exact local cells the closure captures; getupvalues therefore reads
// current values and setupvalue writes through to the real locals.
//
// Safety/semantics rules, deliberately conservative:
//   * A unit that never mentions the introspection APIs is byte-identical;
//     ordinary samples pay nothing and see no wrapper frames.
//   * Any parse error anywhere leaves the unit untouched.
//   * Upvalues are resolved with a real scope analysis (shadowing, loop
//     variables, repeat/until visibility, transitive capture through
//     intermediate functions); constants are the function's own literals,
//     member names and global names in first-appearance order, embedded
//     verbatim so their values are exact.
//   * The register hook name is random per run (supplied by the caller),
//     like the name-logger hook, so target code cannot address it by name.
//   * Caps bound the rewrite: functions beyond them are left unwrapped and
//     counted as skipped, never silently half-instrumented.
//   * Each registration also carries its proto descriptor (unit id, own id,
//     and the nested child protos with their upvalue counts and constants),
//     so getproto/getprotos answer the real child protos: the latest live
//     instance once the parent has run, otherwise a labelled placeholder
//     closure carrying the child's constants. Descriptor bytes are capped;
//     past the cap constants are dropped first, then deeper levels.
const path = require('node:path');
const SEARCH = [__dirname, process.cwd(), path.resolve(__dirname, '../DiscordBot'), '/app'];

const MAX_FUNCTIONS = 8192;
const MAX_UPVALUES = 200; // Luau's own upvalue limit
const MAX_CONSTANTS = 1024;
const MAX_CONSTANTS_BYTES = 64 * 1024;
const MAX_NODES = 2000000;
const MAX_PROTO_BYTES = 64 * 1024;
const MAX_PROTO_DEPTH = 16; // descriptor table nesting the Luau parser accepts

// Mentioning any of these is what makes wrapping worthwhile. clonefunction
// alone does not need it (a forwarding copy already behaves), but a clone
// of a wrapped closure keeps introspection, so it is not a trigger.
// getgc/filtergc enumerate closures: without registration the recorder
// can only answer its own simulated natives, so a unit that enumerates
// the GC is an introspection unit too and its closures register.
const TRIGGER = /\b(?:getupvalues?|setupvalues?|getconstants?|setconstants?|hookfunction|replaceclosure|restorefunction|isfunctionhooked|getprotos?|getgc|filtergc)\b/;

const TYPE_NODES = new Set([
  'type_definition', 'generic_type_list', 'builtin_type', 'generic_type',
  'object_type', 'object_field_type', 'field_type', 'function_type',
  'tuple_type', 'union_type', 'intersection_type', 'optional_type',
  'variadic_type', 'literal_type', 'empty_type', 'attribute',
]);

function quoteName(name) {
  return '"' + name.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function instrumentClosures(source, options = {}) {
  const hookName = options.hookName;
  if (typeof source !== 'string' || source.length === 0 ||
      typeof hookName !== 'string' || !/^__arena_closure_[a-f0-9]+$/.test(hookName)) {
    return { source, instrumented: 0, functions: 0, skipped: 0, reason: 'disabled' };
  }
  if (!TRIGGER.test(source)) {
    return { source, instrumented: 0, functions: 0, skipped: 0, reason: 'no-introspection' };
  }
  let Parser, grammar;
  try {
    Parser = require(require.resolve('tree-sitter', { paths: SEARCH }));
    grammar = require(require.resolve('tree-sitter-luau', { paths: SEARCH }));
  } catch {
    return { source, instrumented: 0, functions: 0, skipped: 0, reason: 'unavailable' };
  }
  const parser = new Parser();
  parser.setLanguage(grammar);
  let tree;
  try { tree = parser.parse(source); } catch {
    return { source, instrumented: 0, functions: 0, skipped: 0, reason: 'unsupported-syntax' };
  }
  try {
    if (tree.rootNode.hasError) {
      return { source, instrumented: 0, functions: 0, skipped: 0, reason: 'unsupported-syntax' };
    }
    return transform(source, tree.rootNode, hookName);
  } finally {
    if (typeof tree.delete === 'function') tree.delete();
  }
}

function transform(source, root, hookName) {
  const edits = []; // {start, end, text} replacements/insertions, non-overlapping
  let functions = 0, skipped = 0, visited = 0, bindingSeq = 0, functionSeq = 0;
  // Proto ids are per unit; a random unit id keeps dynamic loadstring units
  // from colliding with the main unit in the runtime proto registry.
  const unitId = parseInt(require('node:crypto').randomBytes(6).toString('hex'), 16);
  // Scope stack: Map name -> {id, owner} where owner is the function id that
  // declared the binding (0 = chunk). Function stack entries collect the
  // upvalues/constants of the function being walked.
  const scopes = [new Map()];
  const fnStack = []; // {id, upvalues: Map bindingId->name, constants: Map key->text, constBytes}

  const currentFn = () => fnStack[fnStack.length - 1] || null;

  function declare(name) {
    const owner = currentFn() ? currentFn().id : 0;
    const binding = { id: ++bindingSeq, owner };
    scopes[scopes.length - 1].set(name, binding);
    return binding;
  }
  function resolve(name) {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const binding = scopes[i].get(name);
      if (binding) return binding;
    }
    return null;
  }
  function addConstant(text, key) {
    const fn = currentFn();
    if (!fn || fn.constants.size >= MAX_CONSTANTS) return;
    const k = key || text;
    if (fn.constants.has(k)) return;
    if (fn.constBytes + text.length > MAX_CONSTANTS_BYTES) return;
    fn.constBytes += text.length;
    fn.constants.set(k, text);
  }
  function reference(name) {
    const binding = resolve(name);
    const fn = currentFn();
    if (!binding) {
      // A global read/write: the name is a proto constant of the innermost
      // function (Luau import constant), never an upvalue.
      if (fn) addConstant(quoteName(name), 'g:' + name);
      return;
    }
    if (!fn) return;
    // Capture is transitive: every function between the reference and the
    // declaring function carries the binding as an upvalue.
    for (let i = fnStack.length - 1; i >= 0; i--) {
      const entry = fnStack[i];
      if (entry.id === binding.owner) break;
      if (!entry.upvalues.has(binding.id)) entry.upvalues.set(binding.id, name);
    }
  }

  function walkChildren(node) {
    for (const child of node.namedChildren) walk(child);
  }
  function walkBlock(node) {
    scopes.push(new Map());
    walkChildren(node);
    scopes.pop();
  }

  // Declared names of a variable_list (name field only; type annotations
  // are unnamed-field children and are not declarations).
  function declaredNames(variableList) {
    const names = [];
    for (let i = 0; i < variableList.childCount; i++) {
      if (variableList.fieldNameForChild(i) === 'name') {
        const child = variableList.child(i);
        if (child.type === 'identifier') names.push(child.text);
      }
    }
    return names;
  }
  function childOfType(node, type) {
    return node.namedChildren.find((child) => child.type === type) || null;
  }

  function walkFunction(node, isDeclaration) {
    functions += 1;
    const parameters = childOfType(node, 'parameters');
    const body = childOfType(node, 'block');
    const generics = childOfType(node, 'generic_type_list');
    const hasAttribute = node.namedChildren.some((c) => c.type === 'attribute');
    let localName = null, methodName = null, nameNode = null;
    if (isDeclaration) {
      nameNode = node.childForFieldName('name');
      const isLocal = node.children.some((c) => c.type === 'local');
      if (isLocal && nameNode && nameNode.type === 'identifier') localName = nameNode.text;
      if (nameNode && nameNode.type === 'method_index_expression') {
        methodName = nameNode.childForFieldName('method');
      }
    }
    // The name expression of a non-local declaration is evaluated in the
    // enclosing scope: `function t.m() end` reads t and names "m".
    if (isDeclaration && !localName && nameNode) walk(nameNode);
    if (localName) declare(localName); // visible inside its own body

    const entry = { id: ++functionSeq, upvalues: new Map(), constants: new Map(),
      constBytes: 0, children: [] };
    const parentEntry = currentFn();
    if (parentEntry) parentEntry.children.push(entry);
    fnStack.push(entry);
    scopes.push(new Map());
    if (methodName) declare('self');
    if (parameters) {
      for (const param of parameters.namedChildren) {
        if (param.type !== 'parameter') continue;
        const first = param.namedChildren[0];
        if (first && first.type === 'identifier') declare(first.text);
      }
    }
    if (body) walkChildren(body); // params and body locals share one scope
    scopes.pop();
    fnStack.pop();

    if (!parameters || hasAttribute || functions > MAX_FUNCTIONS ||
        entry.upvalues.size > MAX_UPVALUES) {
      skipped += 1;
      return;
    }
    const upNames = [...entry.upvalues.values()];
    let getter = 'nil', setter = 'nil';
    if (upNames.length) {
      getter = 'function() return {' + upNames.join(',') + '} end';
      let iName = '__arena_i', vName = '__arena_v';
      while (upNames.includes(iName)) iName += '_';
      while (upNames.includes(vName)) vName += '_';
      const arms = upNames.map((name, index) =>
        (index === 0 ? 'if ' : 'elseif ') + iName + '==' + (index + 1) +
        ' then ' + name + '=' + vName).join(' ');
      setter = 'function(' + iName + ',' + vName + ') ' + arms + ' end end';
    }
    const constants = '{' + [...entry.constants.values()].join(',') + '}';
    // Proto descriptor: {unitId, id, {child, ...}} where a child is
    // {id, nups, {constants}, {grandchildren}}. Built recursively with a
    // byte budget: constants are dropped before structure, and structure
    // past the budget is truncated (the runtime labels that in the trace).
    const describe = (child, budget, withConstants, depth) => {
      const consts = withConstants
        ? '{' + [...child.constants.values()].join(',') + '}' : '{}';
      let text = '{' + child.id + ',' + child.upvalues.size + ',' + consts + ',{';
      let truncated = false;
      if (depth >= MAX_PROTO_DEPTH && child.children.length) truncated = true;
      for (const grand of depth >= MAX_PROTO_DEPTH ? [] : child.children) {
        if (text.length > budget) { truncated = true; break; }
        const part = describe(grand, budget - text.length, withConstants, depth + 1);
        if (part.truncated) truncated = true;
        text += part.text + ',';
      }
      return { text: text + '}}', truncated };
    };
    let protoChildren = '';
    let protoTruncated = false;
    if (entry.children.length) {
      for (const withConstants of [true, false]) {
        protoChildren = '';
        // Dropping child constants to fit is also labelled truncation.
        protoTruncated = !withConstants;
        for (const child of entry.children) {
          const part = describe(child, MAX_PROTO_BYTES, withConstants, 1);
          if (part.truncated) protoTruncated = true;
          // Whole child descriptors only; never emit a partial table.
          if (protoChildren.length + part.text.length + 1 > MAX_PROTO_BYTES) {
            protoTruncated = true;
            break;
          }
          protoChildren += part.text + ',';
        }
        if (withConstants && !protoTruncated) break;
      }
    }
    const protoInfo = ',{' + unitId + ',' + entry.id + ',{' + protoChildren + '}' +
      (protoTruncated ? ',true' : '') + '}';
    const suffix = ',' + getter + ',' + setter + ',' + constants + protoInfo + ')';
    if (!isDeclaration) {
      edits.push({ start: node.startIndex, end: node.startIndex, text: hookName + '(' });
      edits.push({ start: node.endIndex, end: node.endIndex, text: suffix });
      return;
    }
    // function_declaration -> assignment of a registered function_definition.
    // `local function f` becomes `local f; f = HOOK(function...` so the
    // getter thunk (in the RHS) captures the local f itself, not an outer
    // binding of the same name; the body already saw f as itself.
    const genericText = generics ? source.slice(generics.startIndex, generics.endIndex) : '';
    let header;
    if (localName) header = 'local ' + localName + '; ' + localName + ' = ' + hookName + '(function' + genericText;
    else if (methodName) {
      const table = nameNode.childForFieldName('table');
      header = source.slice(table.startIndex, table.endIndex) + '.' + methodName.text +
        ' = ' + hookName + '(function' + genericText;
    } else if (nameNode) {
      header = source.slice(nameNode.startIndex, nameNode.endIndex) +
        ' = ' + hookName + '(function' + genericText;
    } else { skipped += 1; return; }
    edits.push({ start: node.startIndex, end: parameters.startIndex, text: header });
    if (methodName) {
      // Insert the implicit self parameter right after '('.
      const hasParams = parameters.namedChildren.length > 0;
      edits.push({ start: parameters.startIndex + 1, end: parameters.startIndex + 1,
        text: hasParams ? 'self,' : 'self' });
    }
    edits.push({ start: node.endIndex, end: node.endIndex, text: suffix });
  }

  function walk(node) {
    if (++visited > MAX_NODES) return;
    const type = node.type;
    if (TYPE_NODES.has(type) || type === 'comment') return;
    switch (type) {
      case 'chunk':
        walkChildren(node);
        return;
      case 'block':
        walkBlock(node);
        return;
      case 'function_definition':
        walkFunction(node, false);
        return;
      case 'function_declaration':
        walkFunction(node, true);
        return;
      case 'variable_declaration': {
        const assignment = childOfType(node, 'assignment_statement');
        const list = assignment ? childOfType(assignment, 'variable_list')
          : childOfType(node, 'variable_list');
        const values = assignment ? childOfType(assignment, 'expression_list') : null;
        if (values) walk(values); // RHS sees outer bindings, not the new ones
        if (list) for (const name of declaredNames(list)) declare(name);
        return;
      }
      case 'for_statement': {
        const clause = node.namedChildren[0];
        const body = childOfType(node, 'block');
        if (clause && clause.type === 'for_numeric_clause') {
          const names = clause.namedChildren.filter((c) => c.type === 'identifier');
          for (const child of clause.namedChildren) {
            if (child !== names[0]) walk(child);
          }
          scopes.push(new Map());
          if (names[0]) declare(names[0].text);
          if (body) walkChildren(body);
          scopes.pop();
        } else if (clause && clause.type === 'for_generic_clause') {
          const list = childOfType(clause, 'variable_list');
          const values = childOfType(clause, 'expression_list');
          if (values) walk(values);
          scopes.push(new Map());
          if (list) for (const name of declaredNames(list)) declare(name);
          if (body) walkChildren(body);
          scopes.pop();
        } else {
          walkChildren(node);
        }
        return;
      }
      case 'repeat_statement': {
        // Body locals stay visible in the until condition.
        scopes.push(new Map());
        for (const child of node.namedChildren) {
          if (child.type === 'block') walkChildren(child);
          else walk(child);
        }
        scopes.pop();
        return;
      }
      case 'dot_index_expression':
      case 'method_index_expression': {
        const table = node.childForFieldName('table') || node.namedChildren[0];
        const member = node.childForFieldName('method') || node.namedChildren[1];
        if (table) walk(table);
        if (member && member.type === 'identifier') {
          addConstant(quoteName(member.text), 'g:' + member.text);
        }
        return;
      }
      case 'field': {
        const name = node.childForFieldName('name');
        const value = node.childForFieldName('value');
        const computed = node.children.some((c) => c.type === '[');
        if (name && !computed && name.type === 'identifier') {
          addConstant(quoteName(name.text), 'g:' + name.text);
        } else if (name) {
          walk(name);
        }
        if (value) walk(value);
        return;
      }
      case 'cast_expression': {
        const value = node.namedChildren[0];
        if (value) walk(value); // the type side is not a reference
        return;
      }
      case 'string': {
        const interpolations = node.namedChildren.filter((c) => c.type === 'interpolation');
        if (interpolations.length) {
          for (const part of interpolations) walkChildren(part);
        } else {
          addConstant(source.slice(node.startIndex, node.endIndex));
        }
        return;
      }
      case 'number':
      case 'true':
      case 'false':
        addConstant(source.slice(node.startIndex, node.endIndex));
        return;
      case 'identifier':
        reference(node.text);
        return;
      default:
        walkChildren(node);
        return;
    }
  }

  walk(root);
  if (!edits.length) {
    return { source, instrumented: 0, functions, skipped, reason: 'no-functions' };
  }
  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  const parts = [];
  let cursor = 0, applied = 0;
  for (const edit of edits) {
    if (edit.start < cursor) { skipped += 1; continue; } // overlap: never guess
    parts.push(source.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
    applied += 1;
  }
  parts.push(source.slice(cursor));
  return { source: parts.join(''), instrumented: functions - skipped,
    functions, skipped, reason: undefined };
}

module.exports = { instrumentClosures, MAX_FUNCTIONS };
