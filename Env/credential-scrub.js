'use strict';
// Credential-shape scrub for Logger output, applied inside Env itself.
//
// The bot layer already scrubs what it delivers, but dumpLuau is also
// called by other paths (pack capture, name logger, CLI, future callers)
// and returns more than the rendered trace: a structured trace, a
// reconstructed pseudo-source, diagnostics and a constants artifact. A
// sample that prints its own webhook, or assembles a stolen token as a
// constant, used to ride out verbatim in every one of those fields.
// Scrubbing here makes redaction a property of the Logger, not of
// whichever caller remembered to do it. The token guard still runs
// before the sandbox in the bot; this is the output side of the same
// rule, and it never refuses a sample: ordinary behaviour is logged,
// only the credential shape is replaced.
//
// Plain shapes are not the only way a credential rides out: the same
// value split into quoted fragments, hex/base64-encoded, reversed,
// byte-escaped or written as a numeric byte list used to pass verbatim
// because no single rendered string matched a plain pattern. The
// reassembly passes below decode bounded candidates and redact the
// whole candidate only when the decoded/rejoined text itself carries a
// plain credential shape, so ordinary long constants (base64 payload
// chunks, hashes, asset ids, byte tables) survive untouched. A
// credential buried inside a candidate larger than the caps below is
// not decoded; that limit is deliberate (bounded work on multi-MiB
// traces) and the plain pass still applies to the surrounding text.
//
// Captured runner/blob artifacts are deliberately not scrubbed: they
// are the sample's own bytes, delivered as labelled capture for
// deobfuscation, and rewriting them would corrupt their hashes and the
// capture itself. Everything Env renders as text is scrubbed.
//
// Reporting is count-only: scrubWithCount returns how many redactions
// happened per kind, never the matched text.

const REMOVED = '[credential removed]';

// Shape, then name. Ordered so a whole webhook URL wins over the token
// inside it: the URL is the credential there.
const CREDENTIAL_PATTERNS = [
  {
    name: 'discord webhook',
    re: /https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d{17,20}\/[\w-]{30,}/g,
  },
  { name: 'discord token', re: /\b[MNO][A-Za-z\d]{23,27}\.[\w-]{6,7}\.[\w-]{27,40}\b/g },
  { name: 'mfa token', re: /\bmfa\.[\w-]{80,90}\b/g },
  { name: 'bearer token', re: /\bBearer\s+[\w-]{20,}\.[\w-]{4,}\.[\w-]{10,}/g },
  { name: 'bot token', re: /\bBot\s+[\w-]{20,}\.[\w-]{4,}\.[\w-]{10,}/g },
  // Other credential shapes a payload can carry. Each is anchored to a
  // provider prefix so ordinary long constants (base64 chunks, hashes,
  // asset ids) are not mistaken for credentials.
  { name: 'github token', re: /\b(?:gh[pousr]_[A-Za-z\d]{36,255}|github_pat_[A-Za-z\d_]{22,255})\b/g },
  { name: 'aws access key', re: /\b(?:AKIA|ASIA)[A-Z\d]{16}\b/g },
  { name: 'private key', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g },
];

function containsPlainCredential(text) {
  return CREDENTIAL_PATTERNS.some(({ re }) =>
    new RegExp(re.source, re.flags.replace('g', '')).test(text));
}

// Decoded candidates must look like text before the plain patterns are
// trusted on them; binary payload chunks decode to noise that should
// never be pattern-matched into a redaction.
function decodedCarriesCredential(text) {
  if (!text || text.length < 20 || text.length > 4096) return false;
  let printable = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code >= 32 && code < 127) || code === 10 || code === 13 || code === 9) printable += 1;
  }
  if (printable / text.length < 0.95) return false;
  return containsPlainCredential(text);
}

// Reassembly passes. Each entry finds bounded candidates, rebuilds the
// value they encode, and redacts the candidate only when the rebuilt
// value carries a plain credential shape.
const REASSEMBLY_PASSES = [
  {
    // Byte escapes: \xNN and \ddd runs (a rendered string literal).
    kind: 'escaped',
    re: /(?:\\x[0-9a-fA-F]{2}|\\[0-9]{1,3}){24,256}/g,
    rebuild(candidate) {
      const bytes = [];
      for (const m of candidate.matchAll(/\\x([0-9a-fA-F]{2})|\\([0-9]{1,3})/g)) {
        bytes.push(m[1] !== undefined ? parseInt(m[1], 16) : Number(m[2]) & 0xff);
      }
      return Buffer.from(bytes).toString('latin1');
    },
  },
  {
    // Numeric byte list: 77, 84, 73, ... (string.char arguments, tables).
    kind: 'byte-list',
    re: /(?<![0-9])(?:[0-9]{1,3}\s*,\s*){24,255}[0-9]{1,3}(?![0-9])/g,
    rebuild(candidate) {
      const bytes = candidate.split(',').map((part) => Number(part.trim()));
      if (bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) return '';
      return Buffer.from(bytes).toString('latin1');
    },
  },
  {
    // Hex, optionally separator-split between bytes.
    kind: 'hex',
    re: /(?<![0-9a-fA-F])[0-9a-fA-F]{64,1024}(?![0-9a-fA-F])|(?:[0-9a-fA-F]{2}[ :\-]){24,255}[0-9a-fA-F]{2}/g,
    rebuild(candidate) {
      const hex = candidate.replace(/[^0-9a-fA-F]/g, '');
      if (hex.length % 2 !== 0) return '';
      return Buffer.from(hex, 'hex').toString('latin1');
    },
  },
  {
    // Base64 / base64url of the whole value.
    kind: 'base64',
    re: /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/=_-]{40,1024}(?![A-Za-z0-9+/=_-])/g,
    rebuild(candidate) {
      const normalized = candidate.replace(/-/g, '+').replace(/_/g, '/');
      try { return Buffer.from(normalized, 'base64').toString('latin1'); } catch { return ''; }
    },
  },
  {
    // Reversed value (string.reverse assembly).
    kind: 'reversed',
    re: /(?<![A-Za-z0-9_.\-/:])[A-Za-z0-9_.\-/:]{40,512}(?![A-Za-z0-9_.\-/:])/g,
    rebuild(candidate) {
      return [...candidate].reverse().join('');
    },
  },
  {
    // Quoted fragments joined by concat/comma/plus in rendered code:
    // "part" .. "part", {"part", "part"}, 'part' + 'part'. The dots of
    // a token may sit inside fragments or be the fragment boundary, so
    // both joinings are tried.
    kind: 'fragmented',
    re: /(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]+(?:["'`]\s*(?:\.\.|\+|,)\s*["'`][A-Za-z0-9_.-]+){2,15}/g,
    rebuild(candidate) {
      const parts = candidate.split(/["'`]\s*(?:\.\.|\+|,)\s*["'`]/);
      if (parts.some((part) => part.length < 3 || part.length > 64)) return '';
      return parts.join('');
    },
    rebuildAlt(candidate) {
      const parts = candidate.split(/["'`]\s*(?:\.\.|\+|,)\s*["'`]/);
      if (parts.some((part) => part.length < 3 || part.length > 64)) return '';
      return parts.join('.');
    },
  },
  {
    // Separator-split inside one rendered string: fragments joined by
    // whitespace, pipes or spaced dots. The rejoined value must still
    // carry a plain credential shape, so ordinary prose/identifier
    // sequences that merely match the fragment shape survive.
    kind: 'separator-split',
    re: /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]+(?:(?:\s*[|]\s*|\s+\.\s+|\s+)[A-Za-z0-9_-]+){2,7}(?![A-Za-z0-9_-])/g,
    rebuild(candidate) {
      const parts = candidate.split(/\s*[|]\s*|\s+\.\s+|\s+/);
      if (parts.some((part) => part.length < 4 || part.length > 64)) return '';
      return parts.join('');
    },
    rebuildAlt(candidate) {
      const parts = candidate.split(/\s*[|]\s*|\s+\.\s+|\s+/);
      if (parts.some((part) => part.length < 4 || part.length > 64)) return '';
      return parts.join('.');
    },
  },
];

/**
 * `text` with every credential shape replaced, plus count-only
 * reporting: { text, count, byKind }. Never returns matched text.
 * Idempotent.
 */
function scrubWithCount(text) {
  if (typeof text !== 'string' || !text) return { text, count: 0, byKind: {} };
  let out = text;
  let count = 0;
  const byKind = {};
  const note = (kind, n) => {
    if (!n) return;
    count += n;
    byKind[kind] = (byKind[kind] || 0) + n;
  };
  for (const { name, re } of CREDENTIAL_PATTERNS) {
    let n = 0;
    out = out.replace(re, () => { n += 1; return REMOVED; });
    note(name, n);
  }
  for (const pass of REASSEMBLY_PASSES) {
    let n = 0;
    out = out.replace(pass.re, (candidate) => {
      if (candidate.length > 8192) return candidate;
      let rebuilt = '';
      try { rebuilt = pass.rebuild(candidate) || ''; } catch { rebuilt = ''; }
      if (decodedCarriesCredential(rebuilt)) { n += 1; return REMOVED; }
      if (pass.rebuildAlt) {
        let alt = '';
        try { alt = pass.rebuildAlt(candidate) || ''; } catch { alt = ''; }
        if (decodedCarriesCredential(alt)) { n += 1; return REMOVED; }
      }
      return candidate;
    });
    note(pass.kind, n);
  }
  return { text: out, count, byKind };
}

/** `text` with every credential shape replaced. Idempotent. */
function scrubCredentials(text) {
  return scrubWithCount(text).text;
}

/** True when `text` carries a credential shape, plain or reassembled. */
function containsCredential(text) {
  if (typeof text !== 'string' || !text) return false;
  return scrubWithCount(text).count > 0;
}

/**
 * Deep-scrub strings inside plain data (diagnostics, stats, parsed
 * trace objects). Buffers and other non-plain values pass through
 * untouched, so captured artifacts keep their exact bytes.
 */
function scrubDeep(value, seen = new WeakSet()) {
  if (typeof value === 'string') return scrubCredentials(value);
  if (!value || typeof value !== 'object' || Buffer.isBuffer(value)) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = scrubDeep(value[i], seen);
    return value;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  for (const key of Object.keys(value)) value[key] = scrubDeep(value[key], seen);
  return value;
}

function scrubDeepCounted(value, seen = new WeakSet()) {
  if (typeof value === 'string') {
    const result = scrubWithCount(value);
    return { value: result.text, count: result.count };
  }
  if (!value || typeof value !== 'object' || Buffer.isBuffer(value) || seen.has(value)) {
    return { value, count: 0 };
  }
  seen.add(value);
  let count = 0;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const r = scrubDeepCounted(value[i], seen);
      value[i] = r.value; count += r.count;
    }
    return { value, count };
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return { value, count: 0 };
  for (const key of Object.keys(value)) {
    const r = scrubDeepCounted(value[key], seen);
    value[key] = r.value; count += r.count;
  }
  return { value, count };
}

/**
 * Scrub every text field of a Logger result in place and return it.
 * `source`, `trace` and `reconstructed` are rendered text; `stats`
 * carries diagnostics with prints/constants; text artifacts we
 * generated (the constants JSON) are scrubbed and re-hashed, while
 * captured runner/blob bytes are left exactly as captured. The
 * redaction total is recorded count-only as `credentialRedactions`
 * when nonzero; matched text is never recorded.
 */
function scrubLoggerResult(result) {
  if (!result || typeof result !== 'object') return result;
  let count = 0;
  for (const field of ['source', 'trace', 'reconstructed']) {
    if (typeof result[field] === 'string') {
      const r = scrubWithCount(result[field]);
      result[field] = r.text; count += r.count;
    }
  }
  if (result.stats) count += scrubDeepCounted(result.stats).count;
  if (result.diagnostics) count += scrubDeepCounted(result.diagnostics).count;
  if (Array.isArray(result.artifacts)) {
    for (const artifact of result.artifacts) {
      if (!artifact || artifact.kind !== 'constants' || !Buffer.isBuffer(artifact.content)) continue;
      const r = scrubWithCount(artifact.content.toString('utf8'));
      count += r.count;
      const scrubbed = Buffer.from(r.text, 'utf8');
      if (!scrubbed.equals(artifact.content)) {
        artifact.content = scrubbed;
        artifact.bytes = scrubbed.length;
        artifact.sha256 = require('node:crypto').createHash('sha256').update(scrubbed).digest('hex');
      }
    }
  }
  if (count > 0) result.credentialRedactions = count;
  return result;
}

module.exports = {
  scrubCredentials, scrubWithCount, containsCredential, scrubDeep,
  scrubLoggerResult, REMOVED,
};
