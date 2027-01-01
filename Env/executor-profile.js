'use strict';

// Which executor name the simulated environment answers with.
//
// A protected wrapper frequently decides whether to decode at all by asking the
// client it is in (`identifyexecutor`, `getexecutorname`). When the name is
// missing, the run ends before anything is captured, which looks like "the file
// came back encoded". This module turns a requested name into the pair the
// environment reports. The name is used exactly as given — nothing here guesses
// a version or maps a short name onto somebody's product.
const MAX_NAME = 24;
const DEFAULT_VERSION = '1.0.0';

function invalid(message) {
  return Object.assign(new Error(message), { code: 'DUMPER_OPTION_INVALID' });
}

/**
 * Validate a requested executor name.
 *
 * @param {unknown} name the value the user asked for, e.g. `Delta`
 * @param {unknown} [version] optional version string
 * @returns {{name: string, version: string} | null} null when nothing was asked for
 */
function normalizeExecutor(name, version) {
  if (name == null) return null;
  const text = String(name).trim();
  if (!text) return null;
  if (text.length > MAX_NAME) throw invalid(`An executor name is at most ${MAX_NAME} characters.`);
  // Letters, digits, spaces and the three separators a product name uses. No
  // quotes, brackets or newlines: the value is echoed into a trace comment.
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(text)) {
    throw invalid('An executor name may contain letters, digits, spaces, dot, dash and underscore.');
  }
  if (/^arena env$/i.test(text)) throw invalid('Arena Env is the simulator itself; ask for the client the file expects.');
  let answer = DEFAULT_VERSION;
  if (version != null && String(version).trim()) {
    answer = String(version).trim();
    if (!/^[0-9][0-9A-Za-z.+-]{0,15}$/.test(answer)) throw invalid('An executor version starts with a digit and stays under 16 characters.');
  }
  return { name: text, version: answer };
}

// Names a protected file commonly checks for, in the order they are tried when the
// file itself names nobody. This is a list of product names seen in client checks, not
// a preference between them and not a claim about any of their internals.
const AUTO_NAMES = ['Delta', 'Solara', 'Hydrogen', 'Opiumware', 'Xeno'];

const GATE = /identifyexecutor|getexecutorname|isexecutorclosure|getexecutor/i;
const MAX_AUTO_ATTEMPTS = 6;

/**
 * Names the file itself asks for.
 *
 * A client check reads the identity and compares it, so the literal it compares
 * against is the answer that keeps the run alive. Only a comparison near an identity
 * call counts (`==`, `~=`, `:find`, `:match`), so an unrelated `print("ok")` two lines
 * later is not mistaken for a client name.
 *
 * A hint written in lower case is capitalised: a script that lowercases the answer
 * before comparing (`identifyexecutor():lower() == "solara"`) still matches, while an
 * exact comparison against a product name is the common case.
 *
 * @param {string} source
 * @returns {string[]}
 */
function executorHints(source) {
  const text = String(source || '');
  if (!GATE.test(text)) return [];
  const lines = text.split(/\r?\n/);
  const hints = [];
  const comparison = /(?:==|~=|:find\s*\(|:match\s*\(|string\.find\s*\(|string\.match\s*\()\s*["']([A-Za-z][A-Za-z0-9 ._-]{1,23})["']/g;
  for (let index = 0; index < lines.length; index++) {
    if (!/identifyexecutor|getexecutorname|isexecutorclosure|getexecutor/i.test(lines[index])) continue;
    // The comparison can sit on the call's line or on the next two, when the answer is
    // stored first.
    const segment = lines.slice(index, index + 3).join('\n');
    for (const match of segment.matchAll(comparison)) {
      let name = match[1].trim();
      if (/^arena env$/i.test(name)) continue;
      if (name === name.toLowerCase()) name = name[0].toUpperCase() + name.slice(1);
      if (!hints.some(existing => existing.toLowerCase() === name.toLowerCase())) hints.push(name);
      if (hints.length >= 2) return hints;
    }
  }
  return hints;
}

/**
 * Decide which identities to try.
 *
 * - `pinned`: the caller named one (`--executor Delta`) — one run, no guessing.
 * - `off`: nothing was requested, or `--executor off` — no surface at all.
 * - `auto`: the file's own hints first, then the shipped names, then the simulator
 *   itself. Automatic mode is the default so a run does not need a flag to be rescued.
 *
 * @param {{executor?: unknown, version?: unknown, source?: string}} options
 */
function resolveExecutorCandidates({ executor, version, source } = {}) {
  // Nothing requested is nothing impersonated: `auto` is passed explicitly by the layer
  // that has read the file and decided a client check is what stopped it, so a direct
  // call to the backend never starts pretending on its own.
  if (executor === undefined || executor === null) return { mode: 'off', list: [] };
  if (typeof executor === 'string' && /^off$/i.test(executor.trim())) return { mode: 'off', list: [] };
  if (!/^auto$/i.test(String(executor).trim())) {
    return { mode: 'pinned', list: [normalizeExecutor(executor, version)] };
  }
  const list = [];
  const push = entry => {
    if (!entry) return;
    if (list.some(existing => existing && existing.name.toLowerCase() === entry.name.toLowerCase())) return;
    list.push(entry);
  };
  for (const hint of executorHints(source)) {
    try { push(normalizeExecutor(hint, version)); } catch { /* a hint that is not a name is skipped */ }
  }
  // Every shipped name is tried; the attempt cap lives in the dumper, where the
  // remaining time budget is known. Nothing answers as the simulator at the end: a run
  // with no surface at all is what `--executor off` is for, and it is not an answer a
  // file that asked about its client would accept.
  for (const name of AUTO_NAMES) push(normalizeExecutor(name, version));
  return { mode: 'auto', list };
}

// Reading the identity is not the same as gating on it: a probe that prints
// `tostring(identifyexecutor)` must be answered exactly as before, or the environment
// starts advertising an executor to a file that was only looking around. A gate is the
// identity compared on its own line, or compared through the local it was stored in.
const COMPARISON = /(?:==|~=|:find\s*\(|:match\s*\(|:lower\s*\(|:upper\s*\(|string\.find|string\.match)/;
const IDENTITY = /identifyexecutor|getexecutorname|isexecutorclosure|getexecutor/i;

function wantsClientIdentity(source) {
  const text = String(source || '');
  if (!IDENTITY.test(text)) return false;
  if (executorHints(text).length > 0) return true;
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!IDENTITY.test(line)) continue;
    // The call itself compared on its line, e.g. `if identifyexecutor() ~= "" then`.
    const tail = line.slice(line.search(IDENTITY));
    if (COMPARISON.test(tail)) return true;
    // The answer stored first, then compared: `local who = identifyexecutor()` … `who ==`.
    const stored = /(?:local\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*[^=]*$/.exec(line.slice(0, line.search(IDENTITY)));
    if (stored) {
      const name = stored[1];
      const following = lines.slice(index + 1, index + 4).join('\n');
      if (new RegExp(`(?:^|[^A-Za-z0-9_.])${name}\\s*(?:==|~=|:find|:match|:lower|:upper)|(?:==|~=)\\s*${name}(?:[^A-Za-z0-9_]|$)`).test(following)) return true;
    }
  }
  return false;
}

// Decode interfaces are a separate axis from client identity. A weak wrapper
// often calls `crypt.base64decode` / `base64_decode` / `syn.crypt.base64.decode`
// / `lz4decompress` without ever asking which executor it is in; with no
// surface installed that call is nil and the payload is never reached, which
// looks like "the file came back encoded". The arithmetic behind these names
// is pure and simulated, so the surface can be installed on its own: no
// executor name is claimed and `identifyexecutor` stays absent. Detection is
// by usage shape in the source, like the identity gate above; names built
// dynamically (escapes, string.char, fragments, rolling-XOR decoders) are
// recovered exactly by dynamicExecutorApiNames below.
const DECODE_USE = new RegExp([
  String.raw`\bcrypt\s*\.\s*(?:base64|encrypt|decrypt|hash|custom|derive|generatekey|generatebytes)\b`,
  String.raw`\bcrypt\s*\[\s*["'](?:base64|encrypt|decrypt|hash)`,
  String.raw`\bsyn\s*\.\s*crypt\b`,
  String.raw`\bbase64_(?:en|de)code\b`,
  String.raw`\bbase64(?:en|de)code\b`,
  String.raw`\bbase64\s*\.\s*(?:en|de)code\b`,
  String.raw`\blz4(?:de)?compress\b`,
].join('|'));

function wantsDecodeSurface(source) {
  if (DECODE_USE.test(String(source || ''))) return true;
  return dynamicExecutorApiNames(source).some(name =>
    /^(?:base64|lz4|crypt)/.test(name));
}

// Two more weak-wrapper shapes only the Luau backend observes: a payload
// deferred to a frame signal (the legacy recorder registers the handler but
// never fires it) and Roblox's own EncodingService decode (a service, not an
// executor surface). Both are routed, neither claims an executor identity.
function wantsLuauDecodeRoute(source) {
  const text = String(source || '');
  if (/EncodingService/.test(text)
      && /\b(?:Base64Decode|Base64Encode|Decompress|DecompressBuffer)\b/.test(text)) return true;
  return /\b(?:Heartbeat|RenderStepped|Stepped)\s*:\s*Connect\b/.test(text)
    && /\bloadstring\b|\bload\s*\(/.test(text);
}

// Executor APIs are a third axis, beside identity and decode arithmetic. A
// script that calls writefile/isfile, hookfunction, checkcaller, gethui,
// request, Drawing.new and friends without ever asking which client it is in
// is still written for an executor: with no surface installed those names are
// nil (or fabricated proxies), so `if not isfile("cfg") then writefile(...)`
// never writes, readfile answers a table, and the payload branch is never
// observed. Usage shape installs the same simulated surface a named profile
// gets, including the default simulated profile identity:
// identifyexecutor/getexecutorname answer that profile, because executor
// APIs present with the identity absent matches no real executor. Detection reads code, not prose: strings and
// comments are blanked first, a name the file defines locally is its own, and
// a member access (`t.writefile(`) is somebody else's table.
const EXECUTOR_API_NAMES = [
  'writefile', 'readfile', 'isfile', 'appendfile', 'makefolder', 'isfolder',
  'delfile', 'delfolder', 'listfiles', 'loadfile', 'dofile',
  'hookfunction', 'replaceclosure', 'hookmetamethod', 'restorefunction',
  'isfunctionhooked', 'checkcaller', 'iscclosure', 'islclosure',
  'isexecutorclosure', 'checkclosure', 'isourclosure', 'newcclosure',
  'clonefunction', 'gethui', 'gethiddenui', 'queue_on_teleport',
  'queueonteleport', 'setclipboard', 'toclipboard', 'getgenv', 'getrenv', 'getsenv',
  'getconnections', 'getinstances', 'getnilinstances', 'getcustomasset',
  'getsynasset', 'getupvalue', 'getupvalues', 'setupvalue', 'setupvalues',
  'getconstant', 'getconstants', 'setconstant', 'getproto', 'getprotos',
  'getthreadidentity', 'setthreadidentity', 'getidentity', 'setidentity',
  'gethwid', 'http_request', 'fireclickdetector', 'firetouchinterest',
  'fireproximityprompt', 'firesignal', 'replicatesignal', 'protect_gui',
  'unprotect_gui', 'gethiddenproperty', 'sethiddenproperty',
  'gethiddenproperties', 'setscriptable', 'isscriptable', 'getnamecallmethod',
  'setnamecallmethod', 'getrawmetatable', 'setrawmetatable',
  'setreadonly', 'isreadonly', 'make_readonly', 'make_writeable',
  'make_writable', 'getcallingscript', 'getscriptbytecode',
  'getscripthash', 'getscriptclosure', 'getrunningscripts', 'getmodules',
  'getloadedmodules', 'filtergc', 'getgc', 'decompile', 'saveinstance',
  'saveplace', 'dumpstring', 'setfpscap', 'getfpscap', 'isrbxactive',
  'mousemoverel', 'mousemoveabs', 'mouse1click', 'mouse1press',
  'mouse1release', 'mouse2click', 'mouse2press', 'mouse2release',
  'mousescroll', 'keypress', 'keyrelease', 'keyclick', 'rconsoleprint',
  'rconsolecreate', 'rconsoledestroy', 'setwindowtitle', 'messagebox',
  'getrenderproperty', 'setrenderproperty', 'cleardrawcache', 'isrenderobj',
  'setsimulationradius', 'getsimulationradius', 'getspecialinfo', 'printconsole',
  'run_on_actor', 'create_comm_channel', 'get_comm_channel', 'getcallbackvalue',
  'getcallbackmember', 'getfunctionhash', 'setstackhidden', 'isluau',
];

// Blank string and comment bodies (keeping length and newlines) so a name
// mentioned in prose is not read as a call. Handles quoted strings with
// escapes, long-bracket strings, and line/long comments; anything it cannot
// parse is left as-is, which only risks the old behaviour.
function blankStringsAndComments(text) {
  const out = text.split('');
  const blank = (from, to) => {
    for (let i = from; i < to && i < out.length; i++) if (out[i] !== '\n') out[i] = ' ';
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch && text[j] !== '\n') {
        if (text[j] === '\\') j++;
        j++;
      }
      blank(i, Math.min(j + 1, text.length));
      i = j + 1;
    } else if (ch === '-' && text[i + 1] === '-') {
      const long = /^--\[(=*)\[/.exec(text.slice(i, i + 16));
      if (long) {
        const close = `]${long[1]}]`;
        const end = text.indexOf(close, i + long[0].length);
        const stop = end === -1 ? text.length : end + close.length;
        blank(i, stop);
        i = stop;
      } else {
        let j = text.indexOf('\n', i);
        if (j === -1) j = text.length;
        blank(i, j);
        i = j;
      }
    } else if (ch === '[') {
      const long = /^\[(=*)\[/.exec(text.slice(i, i + 16));
      if (long) {
        const close = `]${long[1]}]`;
        const end = text.indexOf(close, i + long[0].length);
        const stop = end === -1 ? text.length : end + close.length;
        blank(i, stop);
        i = stop;
      } else i++;
    } else i++;
  }
  return out.join('');
}

const EXECUTOR_API_CALL = new RegExp(
  `(?:(?<![\\w.:])|(?<=\\.\\.))(${EXECUTOR_API_NAMES.join('|')})\\s*\\(`, 'g');
// Table-shaped surfaces: Drawing.new(...), WebSocket.connect(...),
// syn.request(...) / syn.crypt is the decode axis, handled separately.
const EXECUTOR_API_MEMBER = /(?:(?<![\w.:])|(?<=\.\.))(?:Drawing\s*\.\s*new|WebSocket\s*\.\s*connect|syn\s*\.\s*(?:request|queue_on_teleport|protect_gui|set_thread_identity))\s*\(/;
// `request({Url = ...})` is the UNC shape; a bare request( is too common a
// local name to read on its own.
const EXECUTOR_API_REQUEST = /(?:(?<![\w.:])|(?<=\.\.))request\s*\(\s*\{[^}]{0,400}?\bUrl\s*=/s;

// Dynamically built executor API names. A pack rarely spells
// `getgenv`/`hookfunction`/`identifyexecutor` in plain text: the name is
// assembled at runtime from decimal/hex escapes, string.char codes,
// concatenated fragments, a reversed literal, or a rolling-XOR string
// decoder (`dec("\1\23...", key, step)` where byte i is XORed with
// (key + (i-1)*step) % 256 -- the shape chunked loaders use for every
// global they touch). Detection here is exact-match only: a candidate
// decoding counts solely when it reproduces a known executor API name
// byte for byte, so ordinary encoded strings never install the surface.
const DYNAMIC_API_NAMES = new Set([
  ...EXECUTOR_API_NAMES,
  'identifyexecutor', 'getexecutorname', 'loadstring', 'getfenv',
  'base64encode', 'base64decode', 'base64_encode', 'base64_decode',
  'lz4compress', 'lz4decompress', 'crypt', 'Drawing', 'WebSocket',
]);

function decodeEscapedLiteral(body) {
  const bytes = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\') { bytes.push(ch.charCodeAt(0) & 0xff); continue; }
    const rest = body.slice(i + 1);
    let m = /^(\d{1,3})/.exec(rest);
    if (m) { bytes.push(Number(m[1]) & 0xff); i += m[1].length; continue; }
    m = /^x([0-9a-fA-F]{2})/.exec(rest);
    if (m) { bytes.push(parseInt(m[1], 16)); i += 3; continue; }
    const simple = {n: 10, r: 13, t: 9, a: 7, b: 8, f: 12, v: 11, '\\': 92, '"': 34, "'": 39};
    if (rest[0] in simple) { bytes.push(simple[rest[0]]); i += 1; continue; }
    if (rest[0] === 'z') { const skip = /^\s*/.exec(rest.slice(1))[0].length; i += 1 + skip; continue; }
    bytes.push(rest.charCodeAt(0) & 0xff); i += 1;
  }
  return bytes;
}

function bytesToName(bytes) {
  if (!bytes.length || bytes.length > 32) return null;
  if (!bytes.every(b => (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || (b >= 48 && b <= 57) || b === 95)) return null;
  const name = String.fromCharCode(...bytes);
  return DYNAMIC_API_NAMES.has(name) ? name : null;
}

function dynamicExecutorApiNames(source) {
  const text = String(source || '');
  const found = new Set();
  const add = name => { if (name) found.add(name); };
  // Escaped / plain short literals, and their reversal.
  for (const m of text.matchAll(/"((?:\\.|[^"\\\n]){3,160})"|'((?:\\.|[^'\\\n]){3,160})'/g)) {
    const body = m[1] ?? m[2];
    const bytes = decodeEscapedLiteral(body);
    add(bytesToName(bytes));
    add(bytesToName([...bytes].reverse()));
  }
  // string.char(103, 101, 116, ...) and char(...) spellings.
  for (const m of text.matchAll(/\b(?:string\s*\.\s*)?char\s*\(([\d\s,xXa-fA-F]+)\)/g)) {
    const codes = m[1].split(',').map(part => {
      const t = part.trim();
      return /^0[xX]/.test(t) ? parseInt(t, 16) : Number(t);
    }).filter(n => Number.isInteger(n) && n >= 0 && n <= 255);
    if (codes.length >= 3) add(bytesToName(codes));
  }
  // Concatenated fragments: "get" .. "genv", 'hook'..'function' (2-4 parts).
  for (const m of text.matchAll(/(["'])([A-Za-z_]{1,20})\1(?:\s*\.\.\s*(["'])([A-Za-z_]{1,20})\3){1,3}/g)) {
    const parts = [...m[0].matchAll(/["']([A-Za-z_]{1,20})["']/g)].map(x => x[1]);
    add(bytesToName([...parts.join('')].map(c => c.charCodeAt(0))));
  }
  // Rolling-XOR / rolling-subtract decoder calls: dec("<bytes>", k, step)
  // and dec("<bytes>", k). Only an exact API name after decoding counts.
  for (const m of text.matchAll(/\(\s*"((?:\\.|[^"\\\n]){3,160})"\s*,\s*(0[xX][0-9a-fA-F]+|\d+)\s*(?:,\s*(0[xX][0-9a-fA-F]+|\d+)\s*)?\)/g)) {
    const bytes = decodeEscapedLiteral(m[1]);
    const key = /^0[xX]/.test(m[2]) ? parseInt(m[2], 16) : Number(m[2]);
    const step = m[3] === undefined ? 0 : (/^0[xX]/.test(m[3]) ? parseInt(m[3], 16) : Number(m[3]));
    add(bytesToName(bytes.map((b, i) => b ^ ((key + i * step) % 256))));
    add(bytesToName(bytes.map((b, i) => (b - ((key + i * step) % 256) + 256) % 256)));
    add(bytesToName(bytes.map((b, i) => (b + ((key + i * step) % 256)) % 256)));
  }
  return [...found].sort();
}

function wantsExecutorApiSurface(source) {
  const code = blankStringsAndComments(String(source || ''));
  if (EXECUTOR_API_MEMBER.test(code) || EXECUTOR_API_REQUEST.test(code)) return true;
  const locals = new Set();
  for (const match of code.matchAll(/\blocal\s+(?:function\s+)?([A-Za-z_]\w*)/g)) {
    locals.add(match[1]);
  }
  EXECUTOR_API_CALL.lastIndex = 0;
  for (const match of code.matchAll(EXECUTOR_API_CALL)) {
    if (!locals.has(match[1])) return true;
  }
  // Names built at runtime (escapes, string.char, fragments, rolling-XOR
  // decoders) are read from the original text, strings included, and only
  // an exact known API name counts.
  return dynamicExecutorApiNames(source).some(name =>
    name !== 'loadstring' && name !== 'getfenv');
}

module.exports = {
  normalizeExecutor, resolveExecutorCandidates, executorHints, wantsClientIdentity,
  wantsDecodeSurface, wantsLuauDecodeRoute, wantsExecutorApiSurface,
  dynamicExecutorApiNames,
  AUTO_NAMES, DEFAULT_VERSION, MAX_NAME, MAX_AUTO_ATTEMPTS,
};
