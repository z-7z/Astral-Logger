'use strict';

// Safe --url input for the CLI.
//
// The URL is fetched by the CLI process itself, before the sample is
// handed to the isolated logger child (which still runs with no
// network). Because a URL is attacker-shaped input too, the fetch is
// deliberately narrow:
//   - https only, no credentials embedded in the URL;
//   - the hostname must resolve exclusively to public addresses --
//     loopback, private, link-local, CGNAT, multicast, reserved and
//     documentation ranges are refused (SSRF guard), for IPv4 and
//     IPv6, including IPv4-mapped IPv6;
//   - the connection is pinned to a validated address through a
//     custom DNS lookup, so a rebinding answer between validation
//     and connect cannot swap in a private address; TLS still
//     verifies the certificate against the real hostname (SNI);
//   - redirects are followed manually (max 5) and every hop goes
//     through the same validation;
//   - one overall deadline and a hard 4 MiB body cap, enforced while
//     streaming, not after download.

const dns = require('node:dns');
const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');

// The Node build shipped inside the Android APK (Termux LTS) looks for
// its CA roots under the Termux prefix, which does not exist inside
// the app sandbox, so every https fetch died with
// UNABLE_TO_GET_ISSUER_CERT_LOCALLY. Ship a Mozilla CA bundle
// (Env/cacert.pem, from the ca-certificates package) and always offer
// it alongside whatever roots the runtime already has. Verification
// stays fully on; this only gives the verifier roots to check
// against.
let bundledCa; // undefined = not loaded yet, null = unavailable
function caRoots() {
  if (bundledCa === undefined) {
    try {
      bundledCa = fs.readFileSync(path.join(__dirname, 'cacert.pem'), 'utf8');
      if (!bundledCa.includes('BEGIN CERTIFICATE')) bundledCa = null;
    } catch { bundledCa = null; }
  }
  if (!bundledCa) return undefined; // runtime defaults only
  return [...tls.rootCertificates, bundledCa];
}

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 15000;

class UrlInputError extends Error {}

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, part) => (acc * 256) + Number(part), 0);
}

function isPublicIpv4(ip) {
  const n = ipv4ToInt(ip);
  const inRange = (base, bits) => {
    const size = 2 ** (32 - bits);
    const start = ipv4ToInt(base);
    return n >= start && n < start + size;
  };
  const blocked = [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10],
    ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
    ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
    ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
    ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ];
  return !blocked.some(([base, bits]) => inRange(base, bits));
}

function expandIpv6(ip) {
  let addr = ip.toLowerCase().split('%')[0];
  const v4 = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = ipv4ToInt(v4[1]);
    addr = `${addr.slice(0, v4.index)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [left, right] = addr.split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  if (right === undefined) return head.map((part) => parseInt(part || '0', 16));
  const missing = 8 - head.length - tail.length;
  return [...head, ...Array(missing).fill('0'), ...tail]
    .map((part) => parseInt(part || '0', 16));
}

function isPublicIpv6(ip) {
  const g = expandIpv6(ip);
  if (g.length !== 8 || g.some((part) => Number.isNaN(part))) return false;
  // IPv4-mapped / compatible: judge by the embedded IPv4 address.
  if (g.slice(0, 5).every((part) => part === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return isPublicIpv4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if (g.every((part) => part === 0)) return false; // ::
  if (g.slice(0, 7).every((part) => part === 0) && g[7] === 1) return false; // ::1
  if ((g[0] & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((g[0] & 0xfe00) === 0xfc00) return false; // unique-local fc00::/7
  if ((g[0] & 0xff00) === 0xff00) return false; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x0100) return false; // discard-only 100::/64-ish space
  return true;
}

function isPublicAddress(ip) {
  if (net.isIPv4(ip)) return isPublicIpv4(ip);
  if (net.isIPv6(ip)) return isPublicIpv6(ip);
  return false;
}

function parseUrl(raw) {
  let url;
  try { url = new URL(raw); } catch {
    throw new UrlInputError(`invalid URL: ${raw}`);
  }
  if (url.protocol !== 'https:') {
    throw new UrlInputError('only https:// URLs are accepted for --url');
  }
  if (url.username || url.password) {
    throw new UrlInputError('URLs with embedded credentials are refused');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost')
      || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new UrlInputError(`refusing local/internal host: ${url.hostname}`);
  }
  return url;
}

// Display form: origin + path only. The query string may carry a key,
// so it is never echoed into status lines or errors.
function displayUrl(url) {
  return `${url.origin}${url.pathname}`;
}

async function resolvePublicAddresses(hostname, lookupAll) {
  if (net.isIP(hostname)) {
    if (!isPublicAddress(hostname)) {
      throw new UrlInputError(`refusing non-public address: ${hostname}`);
    }
    return [{ address: hostname, family: net.isIPv6(hostname) ? 6 : 4 }];
  }
  let addresses;
  try {
    addresses = await lookupAll(hostname, { all: true, verbatim: true });
  } catch (error) {
    throw new UrlInputError(`cannot resolve ${hostname}: ${error.code || error.message}`);
  }
  if (!addresses || addresses.length === 0) {
    throw new UrlInputError(`cannot resolve ${hostname}: no addresses`);
  }
  for (const { address } of addresses) {
    if (!isPublicAddress(address)) {
      throw new UrlInputError(
        `refusing ${hostname}: it resolves to a non-public address (${address})`);
    }
  }
  return addresses;
}

function requestOnce(url, addresses, deadline, requestImpl) {
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      reject(new UrlInputError('URL fetch timed out'));
      return;
    }
    // Pin the connection to a validated address: the custom lookup
    // never asks DNS again, so the address checked above is the
    // address connected to. TLS SNI/certificate checks still use the
    // real hostname.
    const pinned = addresses[0];
    const req = requestImpl(url, {
      method: 'GET',
      headers: {
        'user-agent': 'Astral-Logger-CLI',
        accept: 'text/plain, text/x-lua, */*;q=0.5',
        'accept-encoding': 'identity',
      },
      servername: net.isIP(url.hostname) ? undefined : url.hostname,
      ca: caRoots(),
      lookup: (hostname, options, callback) => {
        if (options && options.all) callback(null, addresses);
        else callback(null, pinned.address, pinned.family);
      },
    }, (res) => resolve({ req, res }));
    req.setTimeout(remaining, () => {
      req.destroy(new UrlInputError('URL fetch timed out'));
    });
    req.on('error', (error) => {
      reject(error instanceof UrlInputError
        ? error
        : new UrlInputError(`cannot fetch ${displayUrl(url)}: ${error.code || error.message}`));
    });
    req.end();
  });
}

async function readBody(res, url, deadline) {
  const declared = Number(res.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    res.destroy();
    throw new UrlInputError(
      `URL body is ${(declared / 1024).toFixed(1)} KB, over the 4 MiB logger limit`);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of res) {
    if (Date.now() > deadline) {
      res.destroy();
      throw new UrlInputError('URL fetch timed out');
    }
    bytes += chunk.length;
    if (bytes > MAX_BYTES) {
      res.destroy();
      throw new UrlInputError('URL body exceeds the 4 MiB logger limit');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function fetchUrlSource(rawUrl, options = {}) {
  const lookupAll = options.lookupAll
    || ((hostname, opts) => dns.promises.lookup(hostname, opts));
  const requestImpl = options.requestImpl || https.request;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  let url = parseUrl(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = await resolvePublicAddresses(hostname, lookupAll);
    const { res } = await requestOnce(url, addresses, deadline, requestImpl);
    const status = res.statusCode || 0;
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = res.headers.location;
      res.resume();
      if (!location) throw new UrlInputError(`redirect from ${displayUrl(url)} has no Location`);
      if (hop === MAX_REDIRECTS) throw new UrlInputError('too many redirects (max 5)');
      url = parseUrl(new URL(location, url).toString());
      continue;
    }
    if (status !== 200) {
      res.resume();
      throw new UrlInputError(`cannot fetch ${displayUrl(url)}: HTTP ${status}`);
    }
    const body = await readBody(res, url, deadline);
    if (body.includes(0)) {
      throw new UrlInputError(`URL did not return text source: ${displayUrl(url)}`);
    }
    return { source: body.toString('utf8'), finalUrl: url, display: displayUrl(url) };
  }
  throw new UrlInputError('too many redirects (max 5)');
}

module.exports = {
  fetchUrlSource,
  parseUrl,
  displayUrl,
  isPublicAddress,
  caRoots,
  UrlInputError,
  MAX_BYTES,
};
