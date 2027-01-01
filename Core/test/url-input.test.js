'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');

const { fetchUrlSource, isPublicAddress, parseUrl, caRoots } =
  require(path.resolve(__dirname, '../../Env/url-input'));

test('SSRF guard: only public addresses pass', () => {
  for (const ip of ['8.8.8.8', '185.199.108.133', '2606:4700:4700::1111']) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
  for (const ip of [
    '127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1', '169.254.1.1',
    '100.64.0.1', '198.18.20.226', '0.0.0.0', '224.0.0.1',
    '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:192.168.0.1',
  ]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
});

test('URL parsing: https only, no credentials, no local hosts', () => {
  assert.throws(() => parseUrl('http://example.com/x.lua'), /only https/);
  assert.throws(() => parseUrl('https://user:pass@example.com/x.lua'), /credentials/);
  assert.throws(() => parseUrl('https://localhost/x.lua'), /local\/internal/);
  assert.throws(() => parseUrl('https://box.local/x.lua'), /local\/internal/);
  assert.throws(() => parseUrl('not a url'), /invalid URL/);
});

function fakeRequest(routes) {
  return (url, options, onResponse) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = (error) => req.emit('error', error);
    req.end = () => {
      const route = routes[url.toString()];
      if (!route) { req.emit('error', Object.assign(new Error('no route'), { code: 'ENOTFOUND' })); return; }
      // The connection must be pinned to the validated address.
      options.lookup(url.hostname, {}, (error, address) => {
        assert.ifError(error);
        assert.equal(address, '185.199.108.133');
      });
      const res = Readable.from(route.body ? [Buffer.from(route.body)] : []);
      res.statusCode = route.status || 200;
      res.headers = route.headers || {};
      onResponse(res);
    };
    return req;
  };
}

const publicLookup = async () => [{ address: '185.199.108.133', family: 4 }];

test('fetch follows validated redirects and returns source', async () => {
  const fetched = await fetchUrlSource('https://example.com/a.lua?key=secret', {
    lookupAll: publicLookup,
    requestImpl: fakeRequest({
      'https://example.com/a.lua?key=secret': { status: 302, headers: { location: '/b.lua' } },
      'https://example.com/b.lua': { body: 'print("Hello")\n' },
    }),
  });
  assert.equal(fetched.source, 'print("Hello")\n');
  assert.equal(fetched.display, 'https://example.com/b.lua'); // query never echoed
});

test('fetch refuses hosts resolving to private addresses', async () => {
  await assert.rejects(
    fetchUrlSource('https://evil.example/x.lua', {
      lookupAll: async () => [{ address: '192.168.1.10', family: 4 }],
      requestImpl: () => { throw new Error('must not connect'); },
    }),
    /non-public address/);
  await assert.rejects(
    fetchUrlSource('https://127.0.0.1/x.lua', {
      lookupAll: publicLookup,
      requestImpl: () => { throw new Error('must not connect'); },
    }),
    /non-public address/);
});

test('fetch enforces the size cap while streaming', async () => {
  await assert.rejects(
    fetchUrlSource('https://example.com/big.lua', {
      lookupAll: publicLookup,
      requestImpl: fakeRequest({
        'https://example.com/big.lua': {
          body: 'x'.repeat(1024),
          headers: { 'content-length': String(5 * 1024 * 1024) },
        },
      }),
    }),
    /over the 4 MiB/);
});

test('bundled CA roots ship for runtimes without a system store (APK)', () => {
  const roots = caRoots();
  assert.ok(Array.isArray(roots), 'caRoots returns an array');
  const bundle = roots[roots.length - 1];
  const certs = bundle.match(/BEGIN CERTIFICATE/g) || [];
  assert.ok(certs.length >= 100, `bundle holds ${certs.length} roots`);
});
