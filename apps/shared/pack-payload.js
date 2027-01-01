'use strict';

// Packs the runnable app (Env/, Core/, the two wasm dependencies,
// package.json and the GUI) into one payload.zip. The Windows exe embeds
// it as a Node SEA asset and extracts it on first run; the Android APK
// carries it in assets/ and extracts it on first launch. One payload,
// one engine, every platform.
//
// Usage: node apps/shared/pack-payload.js [output.zip]

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..', '..');
const INCLUDE = [
  'Env',
  'Core/src',
  'apps/gui',
  'node_modules/luau-web',
  'node_modules/wasmoon',
  'package.json',
  'LICENSE',
  'NOTICE',
];
const EXCLUDE = /(^|\/)(env-logger-test|corpus)(\/|$)|\.map$/;

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function collect(entry, out) {
  const abs = path.join(ROOT, entry);
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(abs).sort()) collect(path.join(entry, name), out);
  } else if (!EXCLUDE.test(entry.split(path.sep).join('/'))) {
    out.push(entry.split(path.sep).join('/'));
  }
}

function buildPayloadZip() {
  const files = [];
  for (const entry of INCLUDE) collect(entry, files);
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const rel of files) {
    const data = fs.readFileSync(path.join(ROOT, rel));
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const name = Buffer.from(rel, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, compressed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralSize = central.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return { zip: Buffer.concat([...chunks, ...central, end]), files };
}

if (require.main === module) {
  const out = process.argv[2] || path.join(ROOT, 'dist', 'payload.zip');
  const { zip, files } = buildPayloadZip();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, zip);
  process.stdout.write(`payload: ${files.length} files, ${(zip.length / 1024).toFixed(1)} KB -> ${out}\n`);
}

module.exports = { buildPayloadZip, crc32 };
