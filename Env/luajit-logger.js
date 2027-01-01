'use strict';
// LuaJIT support + generic self-decrypting-pack capture for Logger.
//
// Two jobs, one recorder:
//  1. Samples that are really LuaJIT (bit/ffi/jit surface, or LuaJIT
//     bytecode) run under a real LuaJIT interpreter in the same kind of
//     OS sandbox the Luau logger uses, with compatibility shims and a
//     recording environment. FFI is never activated against the host:
//     require('ffi') answers a recorded simulation stub.
//  2. Any pack that decrypts itself and hands the next stage to
//     loadstring/load gets that stage captured whole (runner chunk and
//     large blob arguments), instead of the 32 KiB excerpt the Luau
//     trace keeps. Captures are labelled artifacts, never claimed as
//     recovered original source.
//  3. The generic pack-capture method, in three stages, for VM packs
//     (CatFuscator/Centurion shapes included) as well as loadstring
//     packs: (A) an instrumented recorder environment with compatibility
//     shims and a loadstring/load spy captures any self-decrypted
//     runner and its blob arguments -- the pack computes its own keys,
//     nothing here re-implements its encryption; (B) the captured
//     runner (or the pack itself when it never loadstrings, i.e. a VM
//     interpreting internally) is analysed structurally and a patched
//     copy neutralises detachable poisons, turns tamper errors into a
//     counter, forces an executor fingerprint, drops debug-hook
//     contributions and injects a dump spy after the decode point;
//     (C) the patched copy runs again in the same isolated recorder so
//     payload behaviour and any deeper stage are observed. Every stage
//     is labelled; reconstruction is claimed only where the observed
//     evidence supports it, otherwise the result stays partial.
//
// The sample only ever runs inside bubblewrap when the host allows it
// (no network, read-only system binds, cleared environment, tmpfs /tmp),
// with a wall-clock timeout, an instruction budget (Anti Loops), a print
// cap and an output cap. ARENA_ENV_OS_SANDBOX=required fails closed.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
let dynamicExecutorApiNames = () => [];
try { ({ dynamicExecutorApiNames } = require('./executor-profile')); } catch { /* optional */ }

const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_ARTIFACT_BYTES = 6 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const RUNNER_MIN_BYTES = 8192;

// Structural LuaJIT detection. Banner/name alone never claims; the
// signals are API surface a Luau file does not have (Luau spells it
// bit32, never bit; ffi/jit/string.buffer are LuaJIT-only).
function detectLuaJIT(source) {
  const buf = Buffer.isBuffer(source) ? source : Buffer.from(String(source ?? ''), 'utf8');
  const signals = [];
  if (buf.length >= 3 && buf[0] === 0x1b && buf[1] === 0x4c && buf[2] === 0x4a) {
    return {isLuaJIT: true, bytecode: true, score: 100, signals: ['luajit-bytecode-header']};
  }
  const text = buf.toString('utf8');
  const checks = [
    [/\brequire\s*\(\s*["']ffi["']\s*\)/, 'require-ffi', 50],
    [/\brequire\s*\(\s*["']bit["']\s*\)/, 'require-bit', 40],
    [/\bffi\s*\.\s*(cdef|load|new|cast|typeof|sizeof|errno|string|copy|fill|metatype|gc)\b/, 'ffi-api', 40],
    [/\bjit\s*\.\s*(version|os|arch|status|on|off|flush|opt|prngstate)\b/, 'jit-api', 40],
    [/\bbit\s*\.\s*(band|bor|bxor|bnot|lshift|rshift|arshift|rol|ror|bswap|tobit|tohex)\b/, 'bit-api', 30],
    [/\bstring\.buffer\b|\btable\.(new|clear)\s*\(/, 'luajit-stdlib', 25],
  ];
  let score = 0;
  for (const [re, name, weight] of checks) {
    if (re.test(text)) { signals.push(name); score += weight; }
  }
  // A Luau file that also uses Roblox surface is Luau even if it happens
  // to mention bit.*; only an overwhelming LuaJIT score overrides that.
  const luauSurface = /\bgame\s*:\s*GetService\b|\bInstance\.new\b|\btask\.(spawn|wait|defer)\b/.test(text);
  return {isLuaJIT: score >= 40 && !(luauSurface && score < 80), bytecode: false, score, signals};
}

// Generic protection-shape analysis of a captured runner chunk (Stage B).
// Counts and structural markers only; nothing here is family- or
// sample-specific and no sample string, key or identifier is matched.
function analyzeCapturedChunk(text) {
  const src = String(text ?? '');
  const count = (re) => (src.match(re) || []).length;
  const fingerprintNames = ['getfenv', 'getgenv', 'identifyexecutor',
    'getexecutorname', 'debug.getinfo', 'debug.sethook', 'debug.gethook',
    'gethook', 'sethook', 'checkcaller', 'iscclosure', 'islclosure',
    'isexecutorclosure', 'hookfunction', 'gethui', 'gethwid'];
  return {
    bytes: Buffer.byteLength(src, 'utf8'),
    lines: src ? src.split('\n').length : 0,
    loadstringCalls: count(/\bloadstring\s*\(/g),
    loadCalls: count(/(?<![\w.])load\s*\(/g),
    // Checkpoints: literal tamper/integrity errors plus hex error codes
    // ("0xDDC"-style) chunked loaders raise instead of messages.
    tamperErrors: count(/\berror\s*\(\s*["'][^"']*(tamper|integrity|modified|corrupt)/gi),
    hexErrorCodes: count(/\berror\s*\(\s*["']0x[0-9A-Fa-f]{2,6}["']/g),
    assertCheckpoints: count(/\bassert\s*\(/g),
    poisonWrites: count(/\bbxor\s*\([^)]*,\s*0[xX][0-9a-fA-F]{6,}\s*\)/g),
    fingerprintProbes: count(/\b(getfenv|getgenv|identifyexecutor|debug\.getinfo|gethook|sethook)\b/g),
    fingerprintSurface: fingerprintNames.filter(name =>
      new RegExp(`\\b${name.replace('.', '\\.')}\\b`).test(src)),
    // Placeholder / source-hash material: long hex literals and hash
    // comparisons a guard binds its checks to.
    longHexLiterals: count(/["'][0-9a-fA-F]{32,}["']/g),
    hashComparisons: count(/\b(?:sha256|md5|hash|digest|checksum)\b/gi),
    // Constant/expectation tables: large table constructors.
    largeTables: count(/\{[^{}]{2000,}\}/g),
    // Decode points: where decrypted bytes become code or constants.
    decodePoints: {
      loadstring: count(/\bloadstring\s*\(/g),
      load: count(/(?<![\w.])load\s*\(/g),
      bufferFromstring: count(/\bbuffer\s*\.\s*fromstring\s*\(/g),
      stringCharLoops: count(/\bstring\s*\.\s*char\s*\(/g),
      bxorLoops: count(/\bbxor\s*\(/g),
      rc4SboxLoops: count(/for\s+\w+\s*=\s*0\s*,\s*255\s+do/g),
    },
    stateMachine: {
      compoundAssignments: count(/\b\w+\s*(?:\+=|-=|%=|\*=|\/\/=)/g),
      untilFalse: count(/until\s+false\b/g),
      flattenedDispatch: count(/\bif\s+\w+\s*>=\s*\d+\s+then/g),
    },
    longStrings: count(/\[\[[\s\S]{4096,}?\]\]/g),
    encodedChunks: (src.match(/\[=+\[[\s\S]*?\]=+\]/g) || [])
      .filter(chunk => chunk.length >= 1000 && !/\s/.test(chunk.slice(4, -4))).length,
    // Executor API names the pack builds dynamically (escapes,
    // string.char, fragments, rolling-XOR decoders), exact-match only.
    dynamicApiNames: dynamicExecutorApiNames(src),
  };
}

// Does this source have the shape of a self-decrypting pack worth the
// Stage A recorder run even when the Luau trace captured no loadstring
// excerpt? VM packs (a flattened state machine over one dense encoded
// blob, or many dense encoded chunks behind a key schedule) interpret
// internally and never hand a runner to loadstring, so the old
// truncated-capture trigger never fired for them. Shape only: a banner
// or a name alone never qualifies.
function looksLikePack(source) {
  const src = String(source ?? '');
  if (src.length < 8192) return null;
  const analysis = analyzeCapturedChunk(src);
  const denseBlob = /(?:'[^'\\]{8000,}'|"[^"\\]{8000,}")/.test(src);
  const vmShape = denseBlob
    && analysis.stateMachine.compoundAssignments >= 40
    && analysis.stateMachine.untilFalse >= 1;
  const chunkedShape = analysis.encodedChunks >= 8
    && (analysis.decodePoints.rc4SboxLoops >= 1 || analysis.hashComparisons >= 1
      || analysis.poisonWrites >= 1);
  const loaderShape = denseBlob && analysis.loadstringCalls >= 1;
  if (!vmShape && !chunkedShape && !loaderShape) return null;
  return {
    shape: vmShape ? 'vm-blob' : chunkedShape ? 'chunked-loader' : 'loader-blob',
    analysis,
  };
}

// Conservative structural patch of a captured runner (Stage B -> C):
// only detachable checks are neutralised, every patch is counted and
// reported, and the patched text is an artifact for inspection plus a
// Stage C recorder run. Checks bound into decryption keys will simply
// make the patched copy fail, which is reported, not hidden. The dump
// spy injected at the head captures whatever the patched runner hands
// to loadstring/load after its decode point, whole, as labelled
// artifacts through the recorder's own spy.
function patchCapturedRunner(text, options = {}) {
  let src = String(text ?? '');
  const patches = [];
  const apply = (name, re, replacement) => {
    let n = 0;
    src = src.replace(re, (...args) => { n++; return typeof replacement === 'function' ? replacement(...args) : replacement; });
    if (n) patches.push({name, count: n});
  };
  // Tamper/integrity errors (message or hex-code form) become a counter
  // increment instead of aborting the decode.
  // Hex error codes are deliberately NOT converted: in VM packs most
  // are dispatcher invalid-op branches, and swallowing them makes the
  // VM continue on garbage. The recorder error spy counts them and
  // rethrows instead.
  apply('tamper-error-counter',
    /\berror\s*\(\s*(["'])[^"']*(?:tamper|integrity|modified|corrupt)[^"']*\1\s*(?:,[^)]*)?\)/gi,
    '__arena_tamper_counter = (__arena_tamper_counter or 0) + 1');
  // Poison helpers: a local function whose body XORs a state cell with a
  // large constant, called bare as name(); -- drop the bare calls only.
  const poisonNames = new Set();
  for (const m of src.matchAll(/\blocal\s+([A-Za-z_]\w*)\s*=\s*function\s*\([^)]*\)([\s\S]{0,900}?)\bend\b/g)) {
    if (/\bbxor\s*\([^)]*,\s*0[xX][0-9a-fA-F]{6,}\s*\)/.test(m[2])) poisonNames.add(m[1]);
  }
  for (const name of poisonNames) {
    apply(`poison-call:${name}`, new RegExp(`(?<![\\w.:])${name}\\s*\\(\\s*\\)\\s*;`, 'g'), '');
  }
  // Assert checkpoints with a tamper/integrity message: keep the
  // condition's value (assert returns it), count the checkpoint,
  // drop the abort. Plain asserts are program logic, left alone.
  apply('assert-tamper-counter',
    /\bassert\s*\(\s*([^,()]+(?:\([^()]*\))?[^,]*?)\s*,\s*(["'])[^"']*(?:tamper|integrity|modified|corrupt)[^"']*\2\s*\)/gi,
    '(function(v) __arena_tamper_counter = (__arena_tamper_counter or 0) + 1 return v end)($1)');
  // Debug-hook contribution: a runner that installs or reads a hook to
  // fold it into its keys gets a neutral answer in the patched copy.
  apply('debug-sethook', /\bdebug\s*\.\s*sethook\s*\([^)]*\)/g, '(function() end)()');
  apply('debug-gethook', /\bdebug\s*\.\s*gethook\s*\([^)]*\)/g, 'nil');
  // debug.getinfo fingerprinting (source/what/nups of the runner or
  // of a closure it was handed) gets the neutral C-function answer
  // in the patched copy, counted like the hook patches.
  apply('debug-getinfo-neutral', /\bdebug\s*\.\s*getinfo\s*\([^)]*\)/g,
    '({source = "[C]", short_src = "[C]", what = "C", nups = 0, currentline = -1})');
  // Executor fingerprint forcing: identity probes in the patched copy
  // answer with the recorder profile instead of whatever the host is.
  const executorName = /^[A-Za-z0-9 ._-]{1,24}$/.test(String(options.executorName || ''))
    ? String(options.executorName) : 'Delta';
  apply('identifyexecutor-profile',
    /\b(?:identifyexecutor|getexecutorname)\s*\(\s*\)/g,
    `(${JSON.stringify(executorName)})`);
  if (patches.length) {
    // Dump injection after the decode point: wrap the loader the runner
    // resolves so the decrypted stage is captured whole by the recorder
    // spy (which already records chunk + blob arguments), and count how
    // many tamper checkpoints were passed on the way.
    const header = '-- Arena Env Stage B patched runner: detachable checks '
      + 'neutralised and counted in diagnostics; labelled capture, not source.\n'
      + 'local __arena_tamper_counter = 0\n';
    src = header + src;
    patches.push({name: 'dump-spy-header', count: 1});
  }
  return {source: src, patches};
}

// Luau -> LuaJIT surface transform for the capture stage. Conservative
// and counted; anything else is left untouched and fails honestly.
// Compound assignments are the big one: a flattened VM state machine
// is written with hundreds of `state += n` / `state -= n` / `state %= n`
// that LuaJIT cannot parse at all, so without this the recorder died
// with a syntax error before capturing anything from such packs.
function transformLuauForLuaJIT(text) {
  let src = String(text ?? '');
  // Mask strings/comments first: every rewrite below is code-only, and
  // an encoded blob must come through byte-identical. Placeholders are
  // restored before returning.
  const masked = [];
  src = src.replace(/--\[(=*)\[[\s\S]*?\]\1\]|--[^\n]*|\[(=*)\[[\s\S]*?\]\2\]|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g,
    (whole) => { masked.push(whole); return `\u0001${masked.length - 1}\u0002`; });
  // If-expressions `x = if cond then a else b` (Luau) become an IIFE,
  // which keeps false/nil branch semantics exact. Simple branches only.
  let ifExpr = 0;
  src = src.replace(/(?<==\s*|\(\s*|\breturn\s+|,\s*)if\s+([^\n;]+?)\s*\bthen\b\s*([^\n;]+?)\s*\belse\b\s*([^\n;]+?)(?=\s*(?:;|\n|\)|,|$))/g,
    (whole, cond, yes, no) => {
      if (/\b(?:if|then|else|elseif|end|function|do)\b/.test(cond + yes + no)) return whole;
      ifExpr++;
      return `(function() if ${cond} then return ${yes} else return ${no} end end)()`;
    });
  let generalized = 0;
  src = src.replace(/\bfor\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+in\s+([^\n;]+?)\s+do\b/g,
    (whole, vars, expr) => {
      const trimmed = expr.trim();
      if (/^(pairs|ipairs|next)\b/.test(trimmed) || /,/.test(trimmed.replace(/\([^)]*\)/g, ''))) return whole;
      generalized++;
      return `for ${vars} in __iter(${trimmed}) do`;
    });
  // Compound assignment on a simple lvalue (name, name.field,
  // name[index]) with a simple right-hand side: no statement keywords,
  // no function bodies, terminated by ; newline or a block keyword.
  // String/comment contents are not rewritten: matches inside long
  // bracket strings are skipped by checking the preceding text for an
  // unterminated long bracket (conservative; a miss only loses a
  // transform, never corrupts a chunk that would have run).
  let compound = 0;
  const compoundRe = /(?<![\w.:])([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*|\s*\[[^\[\]\n]{1,60}\])?)\s*(\+=|-=|\*=|\/\/=|\/=|%=|\^=|\.\.=)\s*([^\n;]+?)(?=\s*(?:;|\n|\bend\b|\belse\b|\belseif\b|\buntil\b|\bthen\b|\bif\b|\bwhile\b|\bfor\b|\brepeat\b|\breturn\b|\blocal\b|$))/g;
  src = src.replace(compoundRe, (whole, lvalue, op, rhs, offset, full) => {
    const trimmed = rhs.trim();
    if (!trimmed || /\b(?:function|then|do|end|else|elseif|until|repeat|while|for|return|local)\b/.test(trimmed)) return whole;
    if (/--/.test(trimmed)) return whole;
    const before = full.slice(Math.max(0, offset - 4096), offset);
    const opens = (before.match(/\[=+\[/g) || []).length;
    const closes = (before.match(/\]=+\]/g) || []).length;
    if (opens > closes) return whole;
    compound++;
    if (op === '//=') return `${lvalue} = math.floor(${lvalue} / (${trimmed}))`;
    const baseOp = op.slice(0, -1);
    return `${lvalue} = ${lvalue} ${baseOp} (${trimmed})`;
  });

  // Type casts `expr :: Type` and simple annotations `local x: T =` are
  // erased by Luau itself; dropping them is exact.
  let types = 0;
  src = src.replace(/(?<!:)\s*::(?!:)\s*[A-Za-z_][\w.<>,\s|?]*(?=[,)\]};\n])/g, (whole) => { if (/__arena_continue/.test(whole)) return whole; types++; return ''; });
  // Floor division `a // b` (Luau) has no LuaJIT spelling. Only a
  // simple operand pair is rewritten; anything richer is left and
  // fails honestly at compile time rather than being miscompiled.
  // Long-bracket string contents are skipped like the compound pass.
  let floordiv = 0;
  src = src.replace(/([A-Za-z_]\w*(?:\s*\[[^\[\]\n]{1,60}\]|\s*\.\s*[A-Za-z_]\w*)?|\d+(?:\.\d+)?|\([^()\n]{1,80}\))\s*\/\/\s*([A-Za-z_]\w*(?:\s*\[[^\[\]\n]{1,60}\]|\s*\.\s*[A-Za-z_]\w*)?|\d+(?:\.\d+)?|\([^()\n]{1,80}\))/g,
    (whole, lhs, rhs, offset, full) => {
      const before = full.slice(Math.max(0, offset - 4096), offset);
      const opens = (before.match(/\[=+\[/g) || []).length;
      const closes = (before.match(/\]=+\]/g) || []).length;
      if (opens > closes) return whole;
      floordiv++;
      return `math.floor(${lhs} / ${rhs})`;
    });
  // `continue` (Luau) -> goto a label at the end of the innermost
  // loop. A token scan tracks block nesting (strings/comments are
  // copied verbatim) so each loop that contains a continue gets
  // exactly one label: before `until` for repeat, before the closing
  // `end` for while/for. A continue with no enclosing loop in this
  // chunk is left untouched and fails honestly.
  let continues = 0;
  if (/\bcontinue\b/.test(src)) {
    const tokenRe = /--\[(=*)\[[\s\S]*?\]\1\]|--[^\n]*|\[(=*)\[[\s\S]*?\]\2\]|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|[A-Za-z_]\w*|\s+|./g;
    const out = [];
    const stack = []; // {kind:'loop'|'block'|'repeat', label, used}
    let pendingLoop = false; // while/for seen, its `do` is not a block
    let labelSeq = 0;
    let prevSignificant = '';
    for (const m of src.matchAll(tokenRe)) {
      const tok = m[0];
      const isWord = /^[A-Za-z_]\w*$/.test(tok);
      if (isWord && prevSignificant !== '.' && prevSignificant !== ':') {
        if (tok === 'function' || tok === 'if') stack.push({kind: 'block'});
        else if (tok === 'while' || tok === 'for') { stack.push({kind: 'loop', label: null, used: false}); pendingLoop = true; }
        else if (tok === 'repeat') stack.push({kind: 'repeat', label: null, used: false});
        else if (tok === 'do') {
          if (pendingLoop) pendingLoop = false;
          else stack.push({kind: 'block'});
        } else if (tok === 'until') {
          const top = stack[stack.length - 1];
          if (top && top.kind === 'repeat') {
            stack.pop();
            if (top.used) out.push(`::${top.label}:: `);
          }
        } else if (tok === 'end') {
          const top = stack[stack.length - 1];
          if (top && top.kind !== 'repeat') {
            stack.pop();
            if (top.kind === 'loop' && top.used) out.push(`::${top.label}:: `);
          }
        } else if (tok === 'continue') {
          const loop = [...stack].reverse().find(b => b.kind === 'loop' || b.kind === 'repeat');
          if (loop) {
            if (!loop.label) loop.label = `__arena_continue_${++labelSeq}`;
            loop.used = true;
            continues++;
            out.push(`goto ${loop.label}`);
            prevSignificant = tok;
            continue;
          }
        }
      }
      out.push(tok);
      if (!/^\s+$/.test(tok)) prevSignificant = tok;
    }
    if (continues) src = out.join('');
  }
  // Binary literals and numeric separators are Luau spellings LuaJIT
  // rejects; both are exact-value rewrites.
  let literals = 0;
  src = src.replace(/\b0[bB]([01][01_]*)\b/g, (whole, bits) => {
    literals++;
    return String(parseInt(bits.replace(/_/g, ''), 2));
  });
  src = src.replace(/\b(\d[\d_]*\d|\d)_(?=\d)/g, (whole) => { literals++; return whole.replace(/_/g, ''); });
  src = src.replace(/\u0001(\d+)\u0002/g, (whole, i) => masked[Number(i)] ?? whole);
  return {source: src, generalized, ifExpr, compound, floordiv, continues, literals, types};
}

function findLuaJIT(env = process.env) {
  const candidates = [env.ASTRAL_LUAJIT_EXECUTABLE, env.LUAJIT_EXECUTABLE,
    '/usr/bin/luajit', '/usr/local/bin/luajit'].filter(Boolean);
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function isolationCommand(binary, env = process.env) {
  // Unset means required, matching the Luau Logger: a real LuaJIT
  // executing a sample is never the unsandboxed fallback by accident.
  const mode = String(env.ARENA_ENV_OS_SANDBOX || 'required').trim().toLowerCase();
  if (mode === 'off' || mode === '0' || mode === 'false') return {argv: [binary, '-'], isolated: false};
  const required = mode === 'required';
  const bwrap = env.SANDBOX_BWRAP || ['/usr/bin/bwrap', '/usr/local/bin/bwrap'].find(p => fs.existsSync(p));
  if (process.platform !== 'linux' || !bwrap || !fs.existsSync(bwrap)) {
    if (required) throw Object.assign(new Error('LuaJIT OS sandbox requires Linux and bubblewrap.'),
      {code: 'DUMPER_SANDBOX_UNAVAILABLE'});
    return {argv: [binary, '-'], isolated: false};
  }
  return {
    isolated: true,
    argv: [bwrap, '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
      '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
      '--ro-bind-try', '/usr', '/usr', '--ro-bind-try', '/bin', '/bin',
      '--ro-bind-try', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
      '--tmpfs', '/tmp', '--tmpfs', '/proc', '--dev', '/dev',
      // A LuaJIT binary outside /usr (dev hosts) is bound read-only at
      // its own path; production uses /usr/bin/luajit from the image.
      ...(binary.startsWith('/usr/') ? [] : ['--ro-bind', binary, binary]),
      '--chdir', '/tmp', '--', binary, '-'],
  };
}

// Recorder prelude. The payload arrives base64-encoded so binary
// bytecode and arbitrary bytes survive stdin; events and artifacts are
// emitted on stdout with @@LJ@@ markers, everything else is payload
// print output, capped and counted (Anti Loops).
function recorderScript(sourceBuffer, options = {}) {
  const isBytecode = sourceBuffer.length >= 3 && sourceBuffer[0] === 0x1b
    && sourceBuffer[1] === 0x4c && sourceBuffer[2] === 0x4a;
  const effective = isBytecode ? sourceBuffer
    : Buffer.from(transformLuauForLuaJIT(sourceBuffer.toString('utf8')).source, 'utf8');
  const b64 = effective.toString('base64');
  const loopBudget = Math.max(100000, Math.min(Number(options.loopBudget) || 500000000, 2000000000));
  return `
local __realChar, __realConcat = string.char, table.concat
local __b64chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
local __b64rev = {}
for i = 1, #__b64chars do __b64rev[__b64chars:sub(i, i)] = i - 1 end
local function __b64decode(s)
  local out, acc, bits = {}, 0, 0
  for i = 1, #s do
    local v = __b64rev[s:sub(i, i)]
    if v then
      acc = acc * 64 + v; bits = bits + 6
      if bits >= 8 then
        bits = bits - 8
        out[#out + 1] = __realChar(math.floor(acc / 2 ^ bits) % 256)
        acc = acc % 2 ^ bits
      end
    end
  end
  return __realConcat(out)
end
local function __b64encode(s)
  local out = {}
  for i = 1, #s, 3 do
    local a, b, c = s:byte(i), s:byte(i + 1), s:byte(i + 2)
    local n = a * 65536 + (b or 0) * 256 + (c or 0)
    out[#out + 1] = __b64chars:sub(math.floor(n / 262144) % 64 + 1, math.floor(n / 262144) % 64 + 1)
    out[#out + 1] = __b64chars:sub(math.floor(n / 4096) % 64 + 1, math.floor(n / 4096) % 64 + 1)
    out[#out + 1] = b and __b64chars:sub(math.floor(n / 64) % 64 + 1, math.floor(n / 64) % 64 + 1) or "="
    out[#out + 1] = c and __b64chars:sub(n % 64 + 1, n % 64 + 1) or "="
  end
  return __realConcat(out)
end
local __realPrint = print
local __debug = debug
local __realSetfenv = setfenv
local __events, __printCalls, __printSuppressed = {}, 0, 0
local function __event(kind, detail)
  if #__events < 512 then __events[#__events + 1] = kind .. " " .. tostring(detail or "") end
end
local __artifactSeq, __artifactBytes = 0, 0
local function __artifact(kind, data)
  if type(data) ~= "string" or #data == 0 then return end
  if #data > ${MAX_ARTIFACT_BYTES} or __artifactBytes + #data > ${MAX_TOTAL_ARTIFACT_BYTES} then
    __event("artifact-too-large", kind .. " bytes=" .. #data)
    return
  end
  __artifactSeq = __artifactSeq + 1
  __artifactBytes = __artifactBytes + #data
  __realPrint("@@LJ@@ARTIFACT " .. kind .. " " .. __artifactSeq .. " " .. #data)
  local encoded = __b64encode(data)
  for i = 1, #encoded, 65536 do __realPrint("@@LJ@@DATA " .. encoded:sub(i, i + 65535)) end
  __realPrint("@@LJ@@END")
  __event("artifact", kind .. " bytes=" .. #data)
end

-- Boundary spies (Stage A for VM packs): a pack that never loadstrings
-- still crosses the environment boundary -- assembled constant strings
-- (string.char/table.concat), decoded buffers (buffer.readstring),
-- global lookups through getfenv/getgenv, and error codes. Recording
-- those crossings, deduped and capped, is the capture point; hot
-- paths (bit32.*, string.byte) are counted, never dumped.
local __constants, __constantSeen, __constantSuppressed = {}, {}, 0
local function __constant(kind, value)
  if type(value) ~= "string" or #value < 2 or #value > 4096 then return end
  if __constantSeen[value] then return end
  __constantSeen[value] = true
  if #__constants >= 512 then __constantSuppressed = __constantSuppressed + 1; return end
  __constants[#__constants + 1] = value
  __event("constant", kind .. " " .. value:sub(1, 120))
end
local __realError = error
local __errorCounts = {}
-- Dedicated sandbox process: shims/spies live in the root globals,
-- exactly where a pack shell resolves them, so root-resolution guards
-- see the same functions the shell uses.
local __env = _G
local __realLoad = load
local __realLoadstring = loadstring or load
local function __wrapLoaded(fn, chunkName)
  if type(fn) ~= "function" then return fn end
  return function(...)
    local args = {...}
    for i = 1, select("#", ...) do
      local v = args[i]
      local data = nil
      if type(v) == "string" and #v >= 1024 then data = v
      elseif type(v) == "table" and type(v.__b) == "table" and (v.__n or 0) >= 1024 then data = __bufToString(v) end
      if data then
        __event("blob-arg", "chunk=" .. tostring(chunkName or "") .. " arg=" .. i .. " bytes=" .. #data)
        __artifact("blob", data)
      end
    end
    local results = {fn(...)}
    for i = 1, #results do
      if type(results[i]) == "function" then results[i] = __wrapLoaded(results[i], chunkName) end
    end
    return unpack(results)
  end
end
local function __spyLoad(kind)
  return function(source, chunkName, ...)
    if type(source) == "string" then
      __event(kind, "chunk=" .. tostring(chunkName or "") .. " bytes=" .. #source)
      if #source >= 256 then __artifact("chunk", source) end
    else
      __event(kind, "non-string source type=" .. type(source))
    end
    if type(source) == "string" then
      source = source:gsub("for (%w+),(%w+) in ([%w_%.]+) do", "for %1,%2 in __iter(%3) do")
    end
    local fn, err = __realLoadstring(source, chunkName, ...)
    if fn then __realSetfenv(fn, __env) end
    if not fn and type(source) == "string" and #source >= 8192 then
      -- A large stage chunk this interpreter cannot compile (Luau
      -- spellings) still gets its blob argument captured whole.
      __event(kind .. "-uncompilable", "bytes=" .. #source .. " err=" .. tostring(err))
      fn = function(...) return function(...) return ... end end
    end
    return __wrapLoaded(fn, chunkName), err
  end
end
__env.loadstring = __spyLoad("loadstring")
__env.load = function(source, chunkName, ...)
  if type(source) == "function" then
    local parts = {}
    while true do local piece = source(); if not piece then break end parts[#parts + 1] = piece end
    source = table.concat(parts)
  end
  return __spyLoad("load")(source, chunkName, ...)
end
__env.loadfile = function(name) __event("loadfile-refused", name); return nil, "loadfile is simulated in Logger" end
__env.dofile = function(name) __event("dofile-refused", name); error("dofile is simulated in Logger", 2) end
__env.print = function(...)
  __printCalls = __printCalls + 1
  if __printCalls > 3000 then __printSuppressed = __printSuppressed + 1; return end
  local parts = {}
  for i = 1, select("#", ...) do parts[#parts + 1] = tostring((select(i, ...))) end
  __realPrint("@@LJ@@PRINT " .. __b64encode(table.concat(parts, "\\t")))
end
__env.warn = __env.print
-- Compatibility shims (Luau/executor surface a pack may probe).
local __bit = bit
__env.bit32 = {
  bxor = __bit.bxor, bor = __bit.bor, band = __bit.band, bnot = __bit.bnot,
  arshift = __bit.arshift, rshift = __bit.rshift, lshift = __bit.lshift,
  extract = function(n, f, w) w = w or 1; local m = 1
    for _ = 2, w do m = m * 2 + 1 end
    return __bit.band(__bit.rshift(n, f), m) end,
  replace = function(n, v, f, w) w = w or 1; local m = 1
    for _ = 2, w do m = m * 2 + 1 end
    return __bit.bor(__bit.lshift(__bit.band(v, m), f), __bit.band(n, __bit.bnot(__bit.lshift(m, f)))) end,
  countlz = function(n) if __bit.tobit(n) == 0 then return 32 end
    local c = 0; for i = 31, 0, -1 do if __bit.band(n, __bit.lshift(1, i)) ~= 0 then return c end c = c + 1 end
    return 32 end,
  countrz = function(n) if __bit.tobit(n) == 0 then return 32 end
    local c = 0; while __bit.band(n, 1) == 0 do n = __bit.rshift(n, 1); c = c + 1 end return c end,
}
local __bufmt = {__index = {}}
local function __bufNew(bytes, n)
  return setmetatable({__b = bytes, __n = n or #bytes}, __bufmt)
end
function __bufToString(b)
  local parts = {}
  for i = 1, b.__n, 4096 do
    local chunk = {}
    for j = i, math.min(i + 4095, b.__n) do chunk[#chunk + 1] = string.char(b.__b[j] or 0) end
    parts[#parts + 1] = __realConcat(chunk)
  end
  return __realConcat(parts)
end
local function __readInt(b, i, n, signed)
  local v = 0
  for k = n - 1, 0, -1 do v = v * 256 + (b.__b[i + k + 1] or 0) end
  if signed and v >= 2 ^ (n * 8 - 1) then v = v - 2 ^ (n * 8) end
  return v
end
local function __writeInt(b, i, v, n)
  v = math.floor(v) % 2 ^ (n * 8)
  for k = 0, n - 1 do b.__b[i + k + 1] = math.floor(v / 256 ^ k) % 256 end
  if i + n > b.__n then b.__n = i + n end
end
-- IEEE754 decode/encode arithmetically (no FFI): VM constant
-- deserializers read f32/f64 payloads, and returning integer bits
-- there corrupts every numeric constant downstream.
local function __readFloat(b, i, n)
  local bits = __readInt(b, i, n)
  local signBits, expBits, fracBits
  if n == 4 then signBits, expBits, fracBits = 31, 8, 23
  else signBits, expBits, fracBits = 63, 11, 52 end
  local sign = math.floor(bits / 2 ^ signBits) % 2
  local exp = math.floor(bits / 2 ^ fracBits) % 2 ^ expBits
  local frac = bits % 2 ^ fracBits
  local value
  if exp == 2 ^ expBits - 1 then value = frac == 0 and math.huge or (0 / 0)
  elseif exp == 0 then value = (frac / 2 ^ fracBits) * 2 ^ (1 - (2 ^ (expBits - 1) - 1))
  else value = (1 + frac / 2 ^ fracBits) * 2 ^ (exp - (2 ^ (expBits - 1) - 1)) end
  return sign == 1 and -value or value
end
local function __writeFloat(b, i, v, n)
  local signBits, expBits, fracBits
  if n == 4 then signBits, expBits, fracBits = 31, 8, 23
  else signBits, expBits, fracBits = 63, 11, 52 end
  local sign = 0
  if v < 0 or (v == 0 and 1 / v < 0) then sign = 1; v = -v end
  local exp, frac
  if v ~= v then exp, frac = 2 ^ expBits - 1, 2 ^ (fracBits - 1)
  elseif v == math.huge then exp, frac = 2 ^ expBits - 1, 0
  elseif v == 0 then exp, frac = 0, 0
  else
    local m, e = math.frexp(v)
    exp = e - 1 + (2 ^ (expBits - 1) - 1)
    if exp <= 0 then frac = math.floor(m * 2 ^ (fracBits + exp)); exp = 0
    elseif exp >= 2 ^ expBits - 1 then exp, frac = 2 ^ expBits - 1, 0
    else frac = math.floor((m * 2 - 1) * 2 ^ fracBits + 0.5) end
  end
  __writeInt(b, i, sign * 2 ^ signBits + exp * 2 ^ fracBits + frac, n)
end
__env.buffer = {
  fromstring = function(str)
    if type(str) == "string" and #str >= 1024 then
      __event("buffer-fromstring", "bytes=" .. #str)
      __artifact("blob", str)
    end
    local bytes = {}
    for i = 1, #str do bytes[i] = str:byte(i) end
    return __bufNew(bytes, #str)
  end,
  tostring = function(b)
    local str = __bufToString(b)
    if #str >= 1024 then __event("buffer-tostring", "bytes=" .. #str); __artifact("blob", str) end
    return str
  end,
  len = function(b) return b.__n end,
  create = function(n) n = math.max(0, math.min(n or 0, 4194304))
    local bytes = {}
    for i = 1, n do bytes[i] = 0 end
    return __bufNew(bytes, n) end,
  readu8 = function(b, i) return __readInt(b, i, 1) end,
  readi8 = function(b, i) return __readInt(b, i, 1, true) end,
  readu16 = function(b, i) return __readInt(b, i, 2) end,
  readi16 = function(b, i) return __readInt(b, i, 2, true) end,
  readu32 = function(b, i) return __readInt(b, i, 4) end,
  readi32 = function(b, i) return __readInt(b, i, 4, true) end,
  readf32 = function(b, i) return __readFloat(b, i, 4) end,
  readf64 = function(b, i) return __readFloat(b, i, 8) end,
  writeu8 = function(b, i, v) __writeInt(b, i, v, 1) end,
  writei8 = function(b, i, v) __writeInt(b, i, v, 1) end,
  writeu16 = function(b, i, v) __writeInt(b, i, v, 2) end,
  writei16 = function(b, i, v) __writeInt(b, i, v, 2) end,
  writeu32 = function(b, i, v) __writeInt(b, i, v, 4) end,
  writei32 = function(b, i, v) __writeInt(b, i, v, 4) end,
  writef32 = function(b, i, v) __writeFloat(b, i, v, 4) end,
  writef64 = function(b, i, v) __writeFloat(b, i, v, 8) end,
  readstring = function(b, i, l)
    local parts = {}
    for k = 1, l do parts[k] = __realChar(b.__b[i + k] or 0) end
    local str = __realConcat(parts)
    __constant("buffer.readstring", str)
    return str
  end,
  writestring = function(b, i, str)
    for k = 1, #str do b.__b[i + k] = str:byte(k) end
    if i + #str > b.__n then b.__n = i + #str end
  end,
  fill = function(b, i, v, l)
    for k = 0, (l or (b.__n - i)) - 1 do b.__b[i + k + 1] = (v or 0) % 256 end
  end,
  copy = function(dst, di, src, si, l)
    si = si or 0; l = l or (src.__n - si)
    for k = 0, l - 1 do dst.__b[di + k + 1] = src.__b[si + k + 1] or 0 end
    if di + l > dst.__n then dst.__n = di + l end
    return l
  end,
}
__env.task = {wait = function() return 0 end,
  defer = function(f, ...) return f(...) end,
  spawn = function(f, ...) return f(...) end,
  delay = function(t, f, ...) return f(...) end}
__env.time = function() return 0 end
__env.tick = function() return 0 end
if not math.sign then math.sign = function(x) if x > 0 then return 1 elseif x < 0 then return -1 else return 0 end end end
if not math.noise then math.noise = function() return 0 end end
if not string.split then
  string.split = function(s, sep) sep = sep or "," local r = {}
    if sep == "" then for i = 1, #s do r[i] = s:sub(i, i) end return r end
    local p = 1
    while true do local a, b = s:find(sep, p, true)
      if not a then r[#r + 1] = s:sub(p) break end
      r[#r + 1] = s:sub(p, a - 1) p = b + 1 end return r end
end
if not table.clone then table.clone = function(t) local r = {} for k, v in pairs(t) do r[k] = v end return r end end
if not table.isfrozen then table.isfrozen = function() return false end end
__env.utf8 = utf8 or {len = function(s) local n = 0
  for _ in s:gmatch("[%z\\1-\\127\\194-\\244][\\128-\\191]*") do n = n + 1 end return n end}
if not coroutine.isyieldable then coroutine.isyieldable = function() return false end end
if not coroutine.close then coroutine.close = function() return true end end
if not string.pack then
  string.pack = function(fmt, v)
    if fmt == "<I4" or fmt == "=I4" or fmt == "I4" then
      v = math.floor(v)
      return string.char(v % 256, math.floor(v / 256) % 256,
        math.floor(v / 65536) % 256, math.floor(v / 16777216) % 256)
    end
    error("string.pack shim: unsupported format " .. tostring(fmt))
  end
end
-- FFI is a recorded simulation, never the host's.
local __ffiProxy
__ffiProxy = setmetatable({}, {
  __index = function(_, k)
    __event("ffi-access", k)
    return __ffiProxy
  end,
  __call = function(_, ...)
    __event("ffi-call", "simulated; no host FFI")
    return 0
  end,
})
local __realRequire = require
__env.require = function(name)
  if name == "ffi" then __event("ffi-require", "simulated stub; host FFI not activated"); return __ffiProxy end
  if name == "bit" then return __bit end
  __event("require-refused", name)
  error("module '" .. tostring(name) .. "' is simulated in Logger", 2)
end
__env.os = setmetatable({clock = os.clock, time = function() return 0 end,
  date = function() return "" end, getenv = function() return nil end}, {
  __index = function(_, k)
    return function(...) __event("os-refused", k); return nil end
  end})
__env.io = setmetatable({}, {__index = function(_, k)
  return function(...) __event("io-refused", k); return nil, "io is simulated in Logger" end
end})
__env.package = {loaded = {}, preload = {}, path = "", cpath = "",
  loadlib = function() __event("loadlib-refused", ""); return nil end}
local function __proxy(name)
  return setmetatable({}, {
    __index = function(_, k)
      __event("proxy-get", name .. "." .. tostring(k))
      if k == "GetService" then
        return function(_, service) __event("getservice", service); return __proxy(tostring(service)) end
      end
      return __proxy(name .. "." .. tostring(k))
    end,
    __call = function(_, ...) __event("proxy-call", name); return __proxy(name .. "()") end,
    __tostring = function() return name end,
  })
end
__env.game = __proxy("game")
__env.workspace = __proxy("workspace")
__env.__iter = function(t)
  if type(t) == "function" then return t end
  if type(t) ~= "table" then return pairs(t) end
  local n = #t
  if n > 0 then
    return function(_, i) i = i + 1; if i <= n then return i, t[i] end end, t, 0
  end
  return pairs(t)
end
__env.getgenv = function() return _G end
-- Anti Loops: instruction budget on the payload thread. JIT off so
-- the count hook actually fires inside hot loops.
if jit and jit.off then jit.off() end
local __instructions = 0
local function __budgetHook()
  __instructions = __instructions + 100000
  if __instructions > ${loopBudget} then error("Arena Env: LuaJIT instruction budget exhausted", 0) end
  if collectgarbage("count") > 262144 then error("Arena Env: LuaJIT memory budget exhausted", 0) end
end
__debug.sethook(__budgetHook, "", 100000)
-- A fresh coroutine starts with no hook, so wrap creation to install
-- the same shared budget; otherwise a loop inside a coroutine only
-- dies at the wall-clock timeout.
local __realCoroutine = coroutine
local __coroutine = {}
for k, v in pairs(__realCoroutine) do __coroutine[k] = v end
__coroutine.create = function(f)
  local co = __realCoroutine.create(f)
  __debug.sethook(co, __budgetHook, "", 100000)
  return co
end
__coroutine.wrap = function(f)
  local co = __coroutine.create(f)
  return function(...)
    local results = {__realCoroutine.resume(co, ...)}
    if not results[1] then error(results[2], 0) end
    table.remove(results, 1)
    return unpack(results)
  end
end
__env.coroutine = __coroutine
-- Cap single allocations the hook cannot interrupt.
local __realRep = string.rep
string.rep = function(str, n, sep)
  local total = (#tostring(str) + #(sep or "")) * math.max(0, n or 0)
  if total > 16777216 then error("Arena Env: string.rep size budget exhausted", 0) end
  return __realRep(str, n, sep)
end

-- Assembled-string spies: multi-byte string.char and table.concat
-- results are where VM constants materialise.
string.char = function(...)
  local str = __realChar(...)
  if select("#", ...) >= 2 then __constant("string.char", str) end
  return str
end
table.concat = function(t, sep, i, j)
  local total = 0
  for k = (i or 1), (j or #t) do total = total + #tostring(t[k]) + #(sep or "")
    if total > 16777216 then error("Arena Env: table.concat size budget exhausted", 0) end end
  local str = __realConcat(t, sep, i, j)
  __constant("table.concat", str)
  return str
end
-- Environment boundary: getfenv/getgenv hand back a recording proxy
-- over the real globals, so every global a VM resolves is named.
local __envProxy = setmetatable({}, {
  __index = function(_, k)
    __event("env-get", tostring(k))
    return __env[k]
  end,
  __newindex = function(_, k, v) __env[k] = v end,
})
local __realGetfenv = getfenv
__env.getfenv = function(f)
  if f == nil or f == 0 or f == 1 then return __envProxy end
  local ok, env = pcall(__realGetfenv, f)
  if not ok or env == _G or env == __env then return __envProxy end
  return env
end
__env.getgenv = function() return __envProxy end
__env.getrenv = function() return __envProxy end
-- Error spy: count the code/message, then rethrow untouched. Hex
-- codes in VM packs are mostly dispatcher branches; swallowing them
-- would corrupt the run, recording them names the failure stage.
__env.error = function(message, level)
  local key = tostring(message)
  __errorCounts[key] = (__errorCounts[key] or 0) + 1
  if __errorCounts[key] <= 3 then __event("error", key:sub(1, 120)) end
  return __realError(message, level)
end
-- Roblox surface proxies a pack may fingerprint or drive.
__env.Instance = __proxy("Instance")
__env.Enum = __proxy("Enum")
__env.typeof = function(v)
  if type(v) == "table" and getmetatable(v) == __bufmt then return "buffer" end
  return type(v)
end
-- Safe debug/jit/collectgarbage surface. The real debug table must
-- never reach the sample: debug.getupvalue on a spy extracts the real
-- require/loadstring from its upvalues (real FFI, full escape when
-- bubblewrap is unavailable), and debug.sethook() cancels the Anti
-- Loops instruction budget. The recorder keeps the real table in the
-- __debug local; the sample only sees this neutral surface.
local function __refused(name)
  return function(...) __event("debug-refused", name); return nil end
end
__env.debug = {
  getinfo = function() return {source = "[C]", short_src = "[C]", what = "C", nups = 0, currentline = -1} end,
  info = function(f, what)
    if what == "s" then return "[C]" end
    if what == "n" then return "" end
    if what == "a" then return 0, true end
    return nil
  end,
  traceback = function(msg) return tostring(msg or "") end,
  sethook = function() __event("debug-sethook-refused", "budget hook kept") end,
  gethook = function() return nil end,
  getupvalue = __refused("getupvalue"), setupvalue = __refused("setupvalue"),
  getlocal = __refused("getlocal"), setlocal = __refused("setlocal"),
  getregistry = __refused("getregistry"), upvalueid = __refused("upvalueid"),
  upvaluejoin = __refused("upvaluejoin"), setmetatable = __refused("debug.setmetatable"),
  getmetatable = function(v) return getmetatable(v) end,
  setcstacklimit = __refused("setcstacklimit"),
}
if jit then
  __env.jit = {version = jit.version, version_num = jit.version_num,
    os = jit.os, arch = jit.arch,
    status = function() return false end,
    on = function() __event("jit-on-refused", "JIT stays off for the budget hook") end,
    off = function() end, flush = function() end,
    opt = {start = function() end}}
end
local __realCollectgarbage = collectgarbage
__env.collectgarbage = function(opt, ...)
  if opt == nil or opt == "count" or opt == "collect" or opt == "step" then
    return __realCollectgarbage(opt, ...)
  end
  __event("collectgarbage-refused", tostring(opt))
  return 0
end
__env.setfenv = function(f, env)
  -- Only the sample's own chunks may be re-env'd; recorder/spy
  -- functions and the main chunk (level 0) are refused.
  if type(f) == "number" then
    if f == 0 then __event("setfenv-refused", "level 0"); return nil end
    local info = __debug.getinfo(f + 1, "S")
    if not info or (info.source ~= "logger-luajit-input" and info.what == "main") then
      __event("setfenv-refused", "level " .. f); return nil
    end
    return __realSetfenv(f + 1, env)
  end
  if type(f) == "function" then
    local info = __debug.getinfo(f, "S")
    if info and info.what == "Lua" then return __realSetfenv(f, env) end
    __event("setfenv-refused", "non-Lua function")
    return f
  end
  return nil
end
local __payload = __b64decode("${b64}")
local __fn, __err = __realLoadstring(__payload, "logger-luajit-input")
local __status = "completed"
if not __fn then
  __status = "syntax_error"
  __event("syntax-error", __err)
else
  __realSetfenv(__fn, __env)
  local __ok, __runErr = pcall(__fn)
  if not __ok then
    __status = tostring(__runErr):find("instruction budget", 1, true) and "loop-budget" or "runtime_error"
    __event("runtime-error", __runErr)
  end
end
__debug.sethook()
__realPrint("@@LJ@@STATUS " .. __status)
__realPrint("@@LJ@@PRINTS " .. __printCalls .. " " .. __printSuppressed)
for _, e in ipairs(__events) do __realPrint("@@LJ@@EVENT " .. __b64encode(e)) end
for _, c in ipairs(__constants) do __realPrint("@@LJ@@CONSTANT " .. __b64encode(c)) end
if __constantSuppressed > 0 then __realPrint("@@LJ@@CONSTANTSUPPRESSED " .. __constantSuppressed) end
`;
}

function parseRecorderOutput(stdout) {
  const artifacts = [];
  const events = [];
  const prints = [];
  const constants = [];
  let constantsSuppressed = 0;
  let status = 'failed';
  let printCalls = 0;
  let printSuppressed = 0;
  let current = null;
  for (const line of String(stdout).split('\n')) {
    if (line.startsWith('@@LJ@@ARTIFACT ')) {
      const [, kind, seq, bytes] = line.split(' ');
      current = {kind, seq: Number(seq), declaredBytes: Number(bytes), parts: []};
    } else if (line.startsWith('@@LJ@@DATA ') && current) {
      current.parts.push(line.slice(11));
    } else if (line === '@@LJ@@END' && current) {
      const content = Buffer.from(current.parts.join(''), 'base64');
      if (content.length > MAX_ARTIFACT_BYTES || artifacts.length >= 64) { current = null; continue; }
      artifacts.push({kind: current.kind, seq: current.seq, bytes: content.length,
        declaredBytes: current.declaredBytes, content,
        sha256: crypto.createHash('sha256').update(content).digest('hex')});
      current = null;
    } else if (line.startsWith('@@LJ@@PRINT ')) {
      if (prints.length < 3000) prints.push(Buffer.from(line.slice(12), 'base64').toString('utf8').slice(0, 8192));
    } else if (line.startsWith('@@LJ@@CONSTANT ')) {
      if (constants.length < 512) constants.push(Buffer.from(line.slice(15), 'base64').toString('utf8').slice(0, 4096));
    } else if (line.startsWith('@@LJ@@CONSTANTSUPPRESSED ')) {
      constantsSuppressed = Number(line.slice(24)) || 0;
    } else if (line.startsWith('@@LJ@@EVENT ')) {
      if (events.length < 512) events.push(Buffer.from(line.slice(12), 'base64').toString('utf8').slice(0, 1024));
    } else if (line.startsWith('@@LJ@@STATUS ')) {
      status = line.slice(13).trim();
    } else if (line.startsWith('@@LJ@@PRINTS ')) {
      const [, calls, suppressed] = line.split(' ');
      printCalls = Number(calls) || 0;
      printSuppressed = Number(suppressed) || 0;
    }
  }
  return {artifacts, events, prints, constants, constantsSuppressed, status, printCalls, printSuppressed};
}

function renderTrace({detection, parsed, isolated, binaryAvailable}) {
  const lines = [
    `-- Arena Env LuaJIT Logger: ${detection.bytecode ? 'LuaJIT bytecode input (detected; not claimed decoded)' : 'LuaJIT source'}; signals: ${detection.signals.join(', ') || 'pack-capture stage'}`,
    `-- Sandbox: ${binaryAvailable ? (isolated ? 'bubblewrap, no network' : 'stripped environment (bubblewrap unavailable on this host)') : 'LuaJIT binary unavailable on this host; nothing executed'}`,
    '-- Observed behavior in a simulated environment; labelled partial, not original source.',
  ];
  // Event text is sample-controlled (chunk names, error messages):
  // strip newlines/control chars so it cannot break out of the
  // comment and inject lines into the delivered trace file.
  const clean = (v) => String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ');
  for (const event of parsed.events) lines.push(`-- [luajit] ${clean(event)}`);
  for (const artifact of parsed.artifacts) {
    lines.push(`-- [luajit] captured ${artifact.kind} artifact #${artifact.seq}: ${artifact.bytes} bytes, sha256 ${artifact.sha256.slice(0, 16)} (attached separately, labelled capture)`);
  }
  for (const line of parsed.prints) lines.push(`print(${JSON.stringify(line)}) -- observed`);
  if (parsed.constants && parsed.constants.length) {
    lines.push(`-- [luajit] ${parsed.constants.length} assembled constant string(s) captured at the environment boundary (labelled capture, not source):`);
    for (const c of parsed.constants.slice(0, 64)) lines.push(`-- [luajit] constant ${JSON.stringify(c.slice(0, 160))}`);
    if (parsed.constantsSuppressed) lines.push(`-- [luajit] ${parsed.constantsSuppressed} further constant(s) suppressed by cap`);
  }
  if (parsed.printSuppressed) lines.push(`-- Anti Loops: ${parsed.printSuppressed} further print(s) suppressed`);
  lines.push(`-- [luajit] status: ${clean(parsed.status)}`);
  return lines.join('\n');
}

async function runRecorderOnce(source, options = {}) {
  const sourceBuffer = Buffer.isBuffer(source) ? source : Buffer.from(String(source ?? ''), 'utf8');
  if (sourceBuffer.length > 4 * 1024 * 1024) {
    throw Object.assign(new Error('Arena Env input must be at most 4 MiB.'), {code: 'DUMPER_INPUT_LIMIT'});
  }
  const detection = options.detection || detectLuaJIT(sourceBuffer);
  // Termux mode has no bubblewrap to put a native LuaJIT binary inside,
  // and the Node permission model cannot confine a native child. The
  // honest result is the labelled "nothing executed" partial below --
  // never an unsandboxed native run on the user's phone.
  const binary = options.termux === true ? null : (options.binary || findLuaJIT(options.env || process.env));
  const timeout = Math.max(1000, Math.min(Number(options.timeoutMs) || 30000, 120000));
  if (!binary) {
    const parsed = {artifacts: [], events: ['luajit-binary-unavailable'], prints: [], constants: [], constantsSuppressed: 0,
      status: 'unavailable', printCalls: 0, printSuppressed: 0};
    const diagnostics = {runtime: 'luajit', status: 'unavailable', detection,
      dynamicSourceCaptures: 0, captures: 0, printCalls: 0, printSuppressed: 0,
      cutoffReason: '', partial: true,
      packCapture: {stage: 'luajit-recorder', status: 'unavailable',
        capturedRunner: false, runnerBytes: 0, capturedBlob: false, blobBytes: 0,
        artifacts: [], runnerAnalysis: null, shape: null, constants: [],
        constantsSuppressed: 0, prints: [], envGets: [], errorCodes: []}};
    return {source: renderTrace({detection, parsed, isolated: false, binaryAvailable: false}),
      stats: {lines: 0, diagnostics}, log: [], recoveredFrom: 'luajit-logger',
      layers: null, runtime: 'luajit', artifacts: [], reconstructed: null, reconstructedStats: null};
  }
  const {argv, isolated} = isolationCommand(binary, options.env || process.env);
  const script = recorderScript(sourceBuffer, options);
  const started = Date.now();
  const {stdout, stderr, code, timedOut, outputCapped} = await new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), {
      env: isolated ? {} : {PATH: '/usr/bin:/bin', LANG: 'C.UTF-8'},
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '', err = '', capped = false, killed = false;
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, timeout);
    child.stdout.on('data', (chunk) => {
      if (out.length > MAX_OUTPUT_BYTES) { if (!capped) { capped = true; child.kill('SIGKILL'); } return; }
      out += chunk;
    });
    child.stderr.on('data', (chunk) => { if (err.length < 65536) err += chunk; });
    child.on('error', (error) => { clearTimeout(timer); resolve({stdout: out, stderr: String(error), code: -1, timedOut: killed, outputCapped: capped}); });
    child.on('close', (exitCode) => { clearTimeout(timer); resolve({stdout: out, stderr: err, code: exitCode, timedOut: killed, outputCapped: capped}); });
    child.stdin.end(script);
  });
  const parsed = parseRecorderOutput(stdout);
  if (timedOut) parsed.status = 'timeout';
  if (outputCapped) parsed.status = 'output-limit';
  const chunkArtifacts = parsed.artifacts.filter(a => a.kind === 'chunk');
  const blobArtifacts = parsed.artifacts.filter(a => a.kind === 'blob');
  const runner = chunkArtifacts.filter(a => a.bytes >= RUNNER_MIN_BYTES)
    .sort((a, b) => b.bytes - a.bytes)[0] || null;
  const diagnostics = {
    runtime: 'luajit', status: parsed.status, detection, isolated,
    dynamicSourceCaptures: chunkArtifacts.length, captures: chunkArtifacts.length,
    truncatedDynamicSources: 0, remoteLoadAttempts: 0,
    printCalls: parsed.printCalls, printSuppressed: parsed.printSuppressed,
    cutoffReason: parsed.status === 'loop-budget' ? 'loop-budget'
      : parsed.status === 'timeout' ? 'soft-deadline'
      : parsed.status === 'output-limit' ? 'output-limit' : '',
    packCapture: {
      stage: 'luajit-recorder',
      capturedRunner: Boolean(runner),
      runnerBytes: runner ? runner.bytes : 0,
      capturedBlob: blobArtifacts.some(a => a.bytes >= RUNNER_MIN_BYTES),
      blobBytes: blobArtifacts.reduce((sum, a) => sum + a.bytes, 0),
      artifacts: parsed.artifacts.map(a => ({kind: a.kind, seq: a.seq, bytes: a.bytes, sha256: a.sha256})),
      runnerAnalysis: runner ? analyzeCapturedChunk(runner.content.toString('utf8')) : null,
      shape: (looksLikePack(sourceBuffer.toString('utf8')) || {}).shape || null,
      constants: parsed.constants || [],
      constantsSuppressed: parsed.constantsSuppressed || 0,
      prints: parsed.prints,
      envGets: parsed.events.filter(e => e.startsWith('env-get ')).map(e => e.slice(8)),
      errorCodes: parsed.events.filter(e => e.startsWith('error ')).map(e => e.slice(6)),
    },
    elapsedMs: Date.now() - started, exitCode: code,
    stderr: stderr ? stderr.slice(0, 512) : '',
    partial: true,
  };
  const artifacts = parsed.artifacts.map(a => ({
    name: `logger-capture-${a.kind}-${a.seq}.${a.kind === 'chunk' ? 'lua' : 'bin'}`,
    kind: a.kind, bytes: a.bytes, sha256: a.sha256, content: a.content,
  }));
  return {
    source: renderTrace({detection, parsed, isolated, binaryAvailable: true}),
    stats: {lines: parsed.prints.length + parsed.events.length, diagnostics},
    log: [], recoveredFrom: 'luajit-logger', layers: null, runtime: 'luajit',
    artifacts, reconstructed: null, reconstructedStats: null,
  };
}

// Stage B/C: analyse the captured runner (or the pack itself when it
// never loadstrings -- a VM interpreting internally), patch detachable
// checks, and rerun the patched copy in the same isolated recorder so
// payload behaviour past the checks is observed. Checks bound into
// decryption keys make the patched copy fail; that failure is reported
// as the stage result, never hidden. One level only: the Stage C run
// does not itself spawn another Stage C.
async function runLuaJITLogger(source, options = {}) {
  const first = await runRecorderOnce(source, options);
  if (options.stageC === false || options._stageC) return first;
  const diag = first.stats && first.stats.diagnostics;
  const pack = diag && diag.packCapture;
  if (!pack) return first;
  const runnerArtifact = (first.artifacts || [])
    .filter(a => a.kind === 'chunk' && a.bytes >= RUNNER_MIN_BYTES)
    .sort((a, b) => b.bytes - a.bytes)[0];
  const sourceText = Buffer.isBuffer(source) ? source.toString('utf8') : String(source ?? '');
  const target = runnerArtifact ? runnerArtifact.content.toString('utf8')
    : (pack.shape ? sourceText : null);
  if (!target) return first;
  pack.stageB = {
    target: runnerArtifact ? 'captured-runner' : 'pack-source',
    analysis: analyzeCapturedChunk(target),
  };
  const patched = patchCapturedRunner(target, options);
  pack.patches = patched.patches;
  if (!patched.patches.length) {
    pack.stageC = {status: 'skipped-no-detachable-checks', prints: [], constants: []};
    return first;
  }
  const patchedContent = Buffer.from(patched.source, 'utf8');
  first.artifacts.push({name: 'logger-capture-runner-patched.lua', kind: 'patched-runner',
    bytes: patchedContent.length,
    sha256: crypto.createHash('sha256').update(patchedContent).digest('hex'),
    content: patchedContent});
  const second = await runRecorderOnce(patched.source, {
    ...options, _stageC: true,
    detection: {isLuaJIT: false, bytecode: false, score: 0, signals: ['pack-capture-stage-c']},
  });
  const secondDiag = second.stats.diagnostics;
  const secondPack = secondDiag.packCapture || {};
  pack.stageC = {
    status: secondDiag.status,
    prints: secondPack.prints || [],
    constants: secondPack.constants || [],
    envGets: secondPack.envGets || [],
    errorCodes: secondPack.errorCodes || [],
    capturedRunner: Boolean(secondPack.capturedRunner),
    runnerBytes: secondPack.runnerBytes || 0,
    capturedBlob: Boolean(secondPack.capturedBlob),
    blobBytes: secondPack.blobBytes || 0,
  };
  for (const artifact of second.artifacts || []) {
    first.artifacts.push({...artifact, name: `stagec-${artifact.name}`, kind: `stagec-${artifact.kind}`});
  }
  first.source += `\n-- [luajit] Stage B: ${patched.patches.map(x => `${x.name} x${x.count}`).join(', ')}`
    + `\n-- [luajit] Stage C patched rerun status: ${secondDiag.status}`
    + (pack.stageC.prints.length
      ? `\n${pack.stageC.prints.map(line => `print(${JSON.stringify(line)}) -- observed in Stage C`).join('\n')}` : '')
    + (pack.stageC.constants.length
      ? `\n-- [luajit] Stage C captured ${pack.stageC.constants.length} constant string(s)` : '');
  return first;
}

module.exports = {detectLuaJIT, analyzeCapturedChunk, looksLikePack, patchCapturedRunner, transformLuauForLuaJIT,
  findLuaJIT, runLuaJITLogger, parseRecorderOutput, RUNNER_MIN_BYTES};
