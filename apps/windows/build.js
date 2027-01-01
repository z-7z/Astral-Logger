'use strict';

// Builds AstralLogger-GUI.exe and AstralLogger-CLI.exe (Windows x64) with
// Node's Single Executable Application support: the official node.exe plus
// an injected blob holding launcher.js, the engine payload.zip and a
// config.json that picks the default mode. No Electron, no installer --
// one exe per download, exactly the CLI engine inside.
//
// Usage:
//   node apps/windows/build.js [--out dist] [--node-exe path]
// Without --node-exe it downloads the pinned official Node win-x64 zip
// and verifies it against the release SHASUMS256.txt.
// Requires postject (devDependency): npm install

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { buildPayloadZip } = require('../shared/pack-payload');

// Embeds the Astral app icon + version info into the exe resources
// (resedit, pure JS). The .ico is drawn at build time by
// apps/shared/icon.py -- the same mark as the Android launcher icon.
function applyIconAndVersion(exePath, workDir, version, mode) {
  const { execFileSync: run } = require('node:child_process');
  const icoPath = path.join(workDir, 'astral.ico');
  if (!fs.existsSync(icoPath)) {
    run('python3', [path.join(__dirname, '..', 'shared', 'icon.py'), '--ico', icoPath],
      { stdio: 'inherit' });
  }
  const ResEdit = require('resedit');
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);
  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
  const groupIds = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries)
    .map((entry) => entry.id);
  const groupId = groupIds.length ? groupIds[0] : 101;
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries, groupId, 1033, iconFile.icons.map((item) => item.data));
  const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (viList.length) {
    const vi = viList[0];
    const [major, minor, patch] = version.split('.').map(Number);
    vi.setFileVersion(major || 1, minor || 0, patch || 0, 0, 1033);
    vi.setProductVersion(major || 1, minor || 0, patch || 0, 0, 1033);
    vi.setStringValues({ lang: 1033, codepage: 1200 }, {
      FileDescription: mode === 'gui' ? 'Astral Logger' : 'Astral Logger CLI',
      ProductName: 'Astral Logger',
      CompanyName: 'Zeox',
      LegalCopyright: 'Astral Logger - discord.gg/astrl',
      OriginalFilename: mode === 'gui' ? 'AstralLogger-GUI.exe' : 'AstralLogger-CLI.exe',
    });
    vi.outputToResourceEntries(res.entries);
  }
  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
}

const ROOT = path.resolve(__dirname, '..', '..');
const NODE_VERSION = '22.14.0';
const SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function download(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        download(res.headers.location).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        reject(new Error(`download failed (${res.statusCode}): ${url}`));
        return;
      }
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

// Pulls one stored/deflated file out of a zip buffer (node.exe out of the
// official Node zip; same minimal reader shape as the launcher).
function extractZipEntry(zip, wanted) {
  const zlib = require('node:zlib');
  let eocd = -1;
  for (let i = zip.length - 22; i >= 0; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip is corrupt (no end record)');
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLen = zip.readUInt16LE(offset + 28);
    const extraLen = zip.readUInt16LE(offset + 30);
    const commentLen = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.toString('utf8', offset + 46, offset + 46 + nameLen);
    if (name === wanted) {
      const localNameLen = zip.readUInt16LE(localOffset + 26);
      const localExtraLen = zip.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLen + localExtraLen;
      const compressed = zip.subarray(start, start + compressedSize);
      return method === 8 ? zlib.inflateRawSync(compressed) : Buffer.from(compressed);
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`${wanted} not found in zip`);
}

async function fetchNodeExe(workDir) {
  const zipName = `node-v${NODE_VERSION}-win-x64.zip`;
  const base = `https://nodejs.org/dist/v${NODE_VERSION}`;
  process.stdout.write(`downloading ${zipName}...\n`);
  const [zip, shasums] = await Promise.all([
    download(`${base}/${zipName}`),
    download(`${base}/SHASUMS256.txt`).then((b) => b.toString('utf8')),
  ]);
  const expected = shasums.split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find(([, name]) => name === zipName);
  const actual = crypto.createHash('sha256').update(zip).digest('hex');
  if (!expected || expected[0] !== actual) {
    throw new Error(`sha256 mismatch for ${zipName}: got ${actual}`);
  }
  const exe = extractZipEntry(zip, `node-v${NODE_VERSION}-win-x64/node.exe`);
  const exePath = path.join(workDir, 'node.exe');
  fs.writeFileSync(exePath, exe);
  return exePath;
}

function postjectBin() {
  const local = path.join(ROOT, 'node_modules', 'postject', 'dist', 'cli.js');
  if (fs.existsSync(local)) return local;
  throw new Error('postject is missing: run `npm install` first (it is a devDependency)');
}

async function buildOne({ mode, outDir, nodeExe, payloadPath, version, workDir }) {
  const configPath = path.join(workDir, `config-${mode}.json`);
  fs.writeFileSync(configPath, JSON.stringify({ mode, version }));
  const blobPath = path.join(workDir, `sea-${mode}.blob`);
  const seaConfigPath = path.join(workDir, `sea-config-${mode}.json`);
  fs.writeFileSync(seaConfigPath, JSON.stringify({
    main: path.join(__dirname, 'launcher.js'),
    output: blobPath,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    assets: {
      'payload.zip': payloadPath,
      'config.json': configPath,
    },
  }));
  execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], { stdio: 'inherit' });

  const outName = mode === 'gui' ? 'AstralLogger-GUI.exe' : 'AstralLogger-CLI.exe';
  const outPath = path.join(outDir, outName);
  fs.copyFileSync(nodeExe, outPath);
  applyIconAndVersion(outPath, workDir, version, mode);
  execFileSync(process.execPath, [
    postjectBin(), outPath, 'NODE_SEA_BLOB', blobPath,
    '--sentinel-fuse', SENTINEL,
  ], { stdio: 'inherit' });
  const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
  process.stdout.write(`built ${outPath} (${kb} KB)\n`);
  return outPath;
}

async function main() {
  const argv = process.argv.slice(2);
  const argValue = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : null;
  };
  const outDir = path.resolve(argValue('--out') || path.join(ROOT, 'dist'));
  fs.mkdirSync(outDir, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astral-sea-'));
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

  const { zip, files } = buildPayloadZip();
  const payloadPath = path.join(workDir, 'payload.zip');
  fs.writeFileSync(payloadPath, zip);
  process.stdout.write(`payload: ${files.length} files, ${(zip.length / 1024).toFixed(1)} KB\n`);

  const nodeExe = argValue('--node-exe') || await fetchNodeExe(workDir);
  await buildOne({ mode: 'gui', outDir, nodeExe, payloadPath, version, workDir });
  await buildOne({ mode: 'cli', outDir, nodeExe, payloadPath, version, workDir });
}

main().catch((error) => {
  process.stderr.write(`build failed: ${error.message}\n`);
  process.exitCode = 1;
});
