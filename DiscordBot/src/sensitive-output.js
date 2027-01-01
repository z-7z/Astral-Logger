'use strict';
// Last-resort configured-secret tripwire for shared DiscordBot output paths
// (dumper results, Pastefy publishing). Not a substitute for OS isolation.
// Detection mirrors ZigZagV2/src/secret-redact.js: secret-named variables
// plus URL-password components, every trivial encoding (hex/base64/base32,
// reversed, UTF-16, escape/entity/percent spellings, decimal byte lists),
// fragmented chunks with junk interleaved, and compressed encoded blobs.
// Kept standalone (no ZigZagV2 require) so the shared bot tree never
// depends on the ZigZag folder being present. Do not disclose the matched
// key/value in logs or errors. Refuse output rather than silently changing
// the observed program or returning malformed JSON.
const zlib = require('node:zlib');

const SECRET_NAME = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|SIGNING_?KEY|ENCRYPTION_?KEY|KEY|CREDENTIALS?|WEBHOOK|AUTH|SESSION|COOKIE|JWT|SALT|PEPPER|DSN|CONNECTION_?STRING|DATABASE_?URL|REDIS_?URL|MONGODB?_?URI|SERVICE_?ROLE)(?:$|_)/i;

const MIN_SECRET_LENGTH = 12;
const MAX_SECRET_LENGTH = 16384;

function addSecret(values, value) {
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  for (const candidate of [value, trimmed]) {
    if (candidate.length >= MIN_SECRET_LENGTH && candidate.length <= MAX_SECRET_LENGTH
      && !values.includes(candidate)) values.push(candidate);
  }
}

/**
 * Every configured value that must never leave the host: secret-named
 * variables, plus the password component of any URL-valued variable
 * (DATABASE_URL and friends carry the credential inside a larger string,
 * and only the password part would be printed by an exfiltrating sample),
 * plus secret-named pairs embedded in a larger value.
 */
function configuredSecretValues(env = process.env) {
  const values = [];
  for (const [name, value] of Object.entries(env || {})) {
    if (typeof value !== 'string' || !value) continue;
    if (SECRET_NAME.test(name)) addSecret(values, value);
    if (value.includes('://')) {
      try {
        const url = new URL(value.trim());
        if (url.password) addSecret(values, decodeURIComponent(url.password));
      } catch { /* not a URL value */ }
    }
    if (/[;\n]/.test(value) || value.trimStart().startsWith('{')) {
      for (const match of value.matchAll(/["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*[:=]\s*["']?([^"';,\s}]+)/g)) {
        if (SECRET_NAME.test(match[1])) addSecret(values, match[2]);
      }
    }
  }
  return values;
}

function base32Encode(bytes) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(acc >> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(acc << (5 - bits)) & 31];
  return out;
}

function utf16beBytes(value) {
  const le = Buffer.from(value, 'utf16le');
  const be = Buffer.alloc(le.length);
  for (let i = 0; i + 1 < le.length; i += 2) { be[i] = le[i + 1]; be[i + 1] = le[i]; }
  return be;
}

/** Every trivial encoding of one secret, as literal strings to search for. */
function secretVariants(value) {
  const bytes = Buffer.from(value, 'utf8');
  const hex = bytes.toString('hex');
  const b64 = bytes.toString('base64');
  const b64url = bytes.toString('base64url');
  const utf16le = Buffer.from(value, 'utf16le');
  const utf16be = utf16beBytes(value);
  const percent = [...bytes].map(b => `%${b.toString(16).padStart(2, '0')}`).join('');
  return [...new Set([
    value,
    [...value].reverse().join(''),
    hex,
    hex.toUpperCase(),
    b64,
    b64.replace(/=+$/, ''),
    b64url,
    b64url.replace(/=+$/, ''),
    base32Encode(bytes),
    utf16le.toString('hex'),
    utf16le.toString('hex').toUpperCase(),
    utf16le.toString('base64'),
    utf16be.toString('hex'),
    utf16be.toString('base64'),
    percent,
    percent.toUpperCase(),
    // Lua/Luau string escapes, JSON unicode escapes, HTML entities.
    [...bytes].map(b => `\\${String(b).padStart(3, '0')}`).join(''),
    [...bytes].map(b => `\\x${b.toString(16).padStart(2, '0')}`).join(''),
    [...value].map(c => `\\u${c.codePointAt(0).toString(16).padStart(4, '0')}`).join(''),
    [...bytes].map(b => `&#${b};`).join(''),
  ])].filter(variant => variant.length >= MIN_SECRET_LENGTH);
}

// --- fragmented exfiltration ---------------------------------------------
// A sample that reaches a secret splits its encoded form into labelled
// chunks across print/warn/writefile lines, sometimes with junk chunks
// interleaved so a plain rejoin-and-substring check misses it. Each real
// chunk is a contiguous piece of the encoded secret, so: mark runs that
// are pieces of the target, then check whether pieces in order (allowing
// a few unmarked junk runs between them) assemble the whole target. An
// accidental assembly needs the full encoded secret, which unrelated
// constants do not contain.

const MAX_RUNS = 30000;
const MAX_JUNK_GAP = 4;

function runPiece(run, target) {
  if (run.length >= 4 && target.includes(run)) return run;
  // Label glued to the chunk: LOOT0<chunk> or <chunk>END. Keep the longest
  // suffix/prefix that is still a piece of the target.
  for (let cut = 1; cut <= Math.min(10, run.length - 6); cut += 1) {
    const suffix = run.slice(cut);
    if (target.includes(suffix)) return suffix;
    const prefix = run.slice(0, run.length - cut);
    if (target.includes(prefix)) return prefix;
  }
  return null;
}

function fragmentedContains(text, target, runRe) {
  if (!target || target.length < 24) return false;
  const runs = text.match(runRe) || [];
  if (runs.length > MAX_RUNS) runs.length = MAX_RUNS;
  // states: end position in target -> index of last run used (latest wins,
  // it leaves the most room for the remaining pieces).
  let states = new Map();
  for (let i = 0; i < runs.length; i += 1) {
    const piece = runPiece(runs[i], target);
    if (!piece) continue;
    const next = new Map(states);
    // Start a new assembly at every occurrence of this piece.
    for (let at = target.indexOf(piece); at !== -1; at = target.indexOf(piece, at + 1)) {
      const end = at + piece.length;
      if (end >= target.length && at === 0) return true;
      if (at === 0 && (next.get(end) === undefined || next.get(end) < i)) next.set(end, i);
    }
    // Extend existing assemblies when this piece continues them.
    for (const [end, lastIndex] of states) {
      if (i - lastIndex > MAX_JUNK_GAP + 1) continue;
      if (target.startsWith(piece, end)) {
        const newEnd = end + piece.length;
        if (newEnd >= target.length) return true;
        if (next.get(newEnd) === undefined || next.get(newEnd) < i) next.set(newEnd, i);
      }
    }
    // Drop assemblies whose last piece is too far behind to continue.
    for (const [end, lastIndex] of next) {
      if (i - lastIndex > MAX_JUNK_GAP + 1) next.delete(end);
    }
    states = next;
  }
  return false;
}

function containsFragmentedSecret(text, value) {
  const bytes = Buffer.from(value, 'utf8');
  const hex = bytes.toString('hex');
  if (hex.length >= 32
    && fragmentedContains(text.toLowerCase(), hex, /[0-9a-f]{4,}/g)) return true;
  const b64 = bytes.toString('base64').replace(/=+$/, '');
  const b64url = bytes.toString('base64url').replace(/=+$/, '');
  if (b64.length >= 24) {
    const runs = /[A-Za-z0-9+/=_-]{6,}/g;
    if (fragmentedContains(text.replace(/=/g, ''), b64, runs)) return true;
    if (b64url !== b64 && fragmentedContains(text.replace(/=/g, ''), b64url, runs)) return true;
  }
  // Plain secret split by labels/separators: compare alphanumeric skeletons.
  const skeleton = value.replace(/[^A-Za-z0-9]/g, '');
  if (skeleton.length >= 24
    && fragmentedContains(text, skeleton, /[A-Za-z0-9]{4,}/g)) return true;
  return false;
}

// --- escape / byte-list decoding ------------------------------------------
// Logger traces and recovered source spell strings as escapes or byte
// tables. Decoding those spellings back to text and re-checking catches a
// secret that never appears literally. Only a full-secret match counts.

function decodedSpellings(text) {
  const out = [];
  // \xHH, \ddd, \u{...}, \uHHHH, &#NN;, &#xHH;, %HH, =HH (quoted-printable),
  // 0xHH byte lists. Each form is decoded only in runs of 8+, so ordinary
  // text with an isolated escape is untouched.
  const forms = [
    /(?:\\x[0-9a-fA-F]{2}){8,}/g,
    /(?:\\\d{1,3}){8,}/g,
    /(?:\\u\{[0-9a-fA-F]{1,6}\}){8,}/g,
    /(?:\\u[0-9a-fA-F]{4}){8,}/g,
    /(?:&#\d{1,3};){8,}/g,
    /(?:&#x[0-9a-fA-F]{1,2};){8,}/g,
    /(?:%[0-9a-fA-F]{2}){8,}/g,
    /(?:=[0-9a-fA-F]{2}){8,}/g,
    /(?:0x[0-9a-fA-F]{1,2}[\s,;]*){8,}/g,
  ];
  for (const re of forms) {
    for (const run of text.match(re) || []) {
      const bytes = [];
      for (const match of run.matchAll(/\\x([0-9a-fA-F]{2})|\\(\d{1,3})|\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})|&#(\d{1,3});|&#x([0-9a-fA-F]{1,2});|%([0-9a-fA-F]{2})|=([0-9a-fA-F]{2})|0x([0-9a-fA-F]{1,2})/g)) {
        const [hex2, dec, uniBrace, uni4, entDec, entHex, pct, qp, byte0x] = match.slice(1);
        const code = hex2 || pct || qp || byte0x || entHex
          ? parseInt(hex2 || pct || qp || byte0x || entHex, 16)
          : dec || entDec ? Number(dec || entDec)
            : parseInt(uniBrace || uni4, 16);
        if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
          if (code <= 255) bytes.push(code);
          else bytes.push(...Buffer.from(String.fromCodePoint(code), 'utf8'));
        }
      }
      if (bytes.length >= 12) out.push(Buffer.from(bytes).toString('utf8'));
    }
  }
  // Decimal byte lists: string.char(67,65,...) or a bare table of bytes.
  for (const run of text.match(/(?:\b\d{1,3}\b[\s,;]*){12,}/g) || []) {
    const numbers = (run.match(/\d{1,3}/g) || []).map(Number);
    if (numbers.length >= 12 && numbers.every(n => n <= 255)) {
      out.push(Buffer.from(numbers).toString('utf8'));
    }
    if (out.length > 64) break;
  }
  // Spaced / colon / dash separated hex pairs.
  const joinedHex = text.replace(/([0-9a-fA-F])[\s:_-](?=[0-9a-fA-F])/g, '$1');
  if (joinedHex !== text) out.push(joinedHex);
  return out;
}

// --- compressed blobs ------------------------------------------------------
// A gzip/deflate/brotli blob, hex or base64 spelled, that inflates to a
// configured secret. Bounded: few candidates, capped output, exact match.

const MAX_BLOB_CANDIDATES = 48;
const MAX_BLOB_BYTES = 256 * 1024;
const MAX_INFLATED_BYTES = 1024 * 1024;

function containsCompressedSecret(text, values) {
  const candidates = [];
  for (const run of text.match(/[A-Za-z0-9+/=_-]{40,}/g) || []) {
    try {
      const decoded = Buffer.from(run.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      if (decoded.length >= 16 && decoded.length <= MAX_BLOB_BYTES) candidates.push(decoded);
    } catch { /* not base64 */ }
    if (candidates.length >= MAX_BLOB_CANDIDATES) break;
  }
  if (candidates.length < MAX_BLOB_CANDIDATES) {
    for (const run of text.match(/[0-9a-fA-F]{80,}/g) || []) {
      if (run.length % 2) continue;
      const decoded = Buffer.from(run, 'hex');
      if (decoded.length >= 16 && decoded.length <= MAX_BLOB_BYTES) candidates.push(decoded);
      if (candidates.length >= MAX_BLOB_CANDIDATES) break;
    }
  }
  const inflaters = [
    buf => zlib.gunzipSync(buf, { maxOutputLength: MAX_INFLATED_BYTES }),
    buf => zlib.inflateSync(buf, { maxOutputLength: MAX_INFLATED_BYTES }),
    buf => zlib.inflateRawSync(buf, { maxOutputLength: MAX_INFLATED_BYTES }),
    buf => zlib.brotliDecompressSync(buf, { maxOutputLength: MAX_INFLATED_BYTES }),
  ];
  for (const candidate of candidates) {
    for (const inflate of inflaters) {
      let inflated;
      try { inflated = inflate(candidate); } catch { continue; }
      const plain = inflated.toString('utf8');
      if (values.some(value => plain.includes(value)
        || plain.includes(Buffer.from(value, 'utf8').toString('hex'))
        || plain.includes(Buffer.from(value, 'utf8').toString('base64')))) return true;
    }
  }
  return false;
}

/** True when `text` contains a configured secret (or a trivial encoding). */
function containsConfiguredSecret(text, env = process.env) {
  if (typeof text !== 'string' || !text) return false;
  const values = configuredSecretValues(env);
  if (!values.length) return false;
  for (const value of values) {
    if (secretVariants(value).some(variant => text.includes(variant))) return true;
    if (containsFragmentedSecret(text, value)) return true;
  }
  const decoded = decodedSpellings(text);
  for (const spelling of decoded) {
    for (const value of values) {
      if (spelling.includes(value)
        || spelling.toLowerCase().includes(Buffer.from(value, 'utf8').toString('hex'))) return true;
    }
  }
  return containsCompressedSecret(text, values);
}

function rejectSensitiveOutput(text, env) {
  if (containsConfiguredSecret(text, env)) throw Object.assign(new Error('Output withheld by the configured-secret safety check.'), {code:'DUMPER_SENSITIVE_OUTPUT'});
}
module.exports={containsConfiguredSecret,rejectSensitiveOutput,configuredSecretValues};
