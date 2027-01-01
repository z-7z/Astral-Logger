'use strict';

// Astral Logger Windows exe launcher (Node SEA main).
//
// Two downloads share this launcher; the embedded config.json decides the
// default: AstralLogger-GUI.exe opens the custom GUI, AstralLogger-CLI.exe
// is the terminal tool. `--gui` / `--cli` override in either build, and
// passing a script/link argument always runs the CLI (drag-and-drop onto
// the exe works).
//
// The engine payload (Env/, Core/, wasm deps, GUI) is embedded as a SEA
// asset and extracted once to %LOCALAPPDATA%\AstralLogger\<version>-<hash>.
// Engine child processes are forked with process.execPath -- this exe --
// plus a script path; the launcher recognises that shape and runs the
// script exactly as Node would, so isolation flags, the network guard
// preload and IPC all keep working unchanged.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

// --- Minimal zip reader (store + deflate), enough for our payload -------
function unzipTo(zip, destDir) {
  let eocd = -1;
  for (let i = zip.length - 22; i >= 0; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('payload zip is corrupt (no end record)');
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('payload zip is corrupt (central directory)');
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLen = zip.readUInt16LE(offset + 28);
    const extraLen = zip.readUInt16LE(offset + 30);
    const commentLen = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.toString('utf8', offset + 46, offset + 46 + nameLen);
    const localNameLen = zip.readUInt16LE(localOffset + 26);
    const localExtraLen = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = zip.subarray(dataStart, dataStart + compressedSize);
    const data = method === 8 ? zlib.inflateRawSync(compressed) : Buffer.from(compressed);
    const target = path.join(destDir, name);
    if (!target.startsWith(destDir + path.sep)) throw new Error(`payload path escapes destination: ${name}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    offset += 46 + nameLen + extraLen + commentLen;
  }
}

function seaAsset(name) {
  // node:sea exists only inside a SEA binary; plain `node launcher.js`
  // (development) falls back to files beside this script.
  try {
    const sea = require('node:sea');
    if (sea.isSea()) return Buffer.from(sea.getAsset(name));
  } catch { /* not a SEA binary */ }
  return null;
}

function loadConfig() {
  const raw = seaAsset('config.json');
  if (raw) return JSON.parse(raw.toString('utf8'));
  return { mode: 'gui', version: 'dev' };
}

function cacheRoot() {
  if (process.env.ASTRAL_HOME) return process.env.ASTRAL_HOME;
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || os.homedir(), 'AstralLogger');
  }
  return path.join(os.homedir(), '.cache', 'astral-logger');
}

function extractPayload(config) {
  const payload = seaAsset('payload.zip');
  if (!payload) {
    // Development: run from the repository checkout.
    return path.resolve(__dirname, '..', '..');
  }
  const hash = crypto.createHash('sha256').update(payload).digest('hex').slice(0, 10);
  const dest = path.join(cacheRoot(), `${config.version}-${hash}`);
  const marker = path.join(dest, '.extracted');
  if (!fs.existsSync(marker)) {
    const tmp = `${dest}.tmp-${process.pid}`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    unzipTo(payload, tmp);
    fs.writeFileSync(path.join(tmp, '.extracted'), hash);
    try {
      fs.renameSync(tmp, dest);
    } catch {
      // Another launch extracted first; use theirs.
      fs.rmSync(tmp, { recursive: true, force: true });
      if (!fs.existsSync(marker)) throw new Error('could not extract the Astral Logger payload');
    }
  }
  return dest;
}

// Engine child shape: `<exe> [node flags] <script.js> [args]` with the
// script inside the extracted payload. Node has already consumed its own
// flags (permission model, --require guard) before this main runs.
function childScriptArg(argv) {
  const candidate = argv[1];
  if (!candidate || !candidate.endsWith('.js')) return null;
  if (!candidate.includes('AstralLogger') && !candidate.includes('astral-logger')) return null;
  try {
    if (fs.statSync(candidate).isFile()) return candidate;
  } catch { /* not a script path */ }
  return null;
}

function runScriptAsMain(script, args) {
  process.argv = [process.execPath, script, ...args];
  require(path.resolve(script));
}

async function main() {
  const argv = process.argv.slice(2);
  const childScript = childScriptArg(process.argv);
  if (childScript) {
    runScriptAsMain(childScript, argv.slice(1));
    return;
  }

  const config = loadConfig();
  const rootDir = extractPayload(config);

  let mode = config.mode === 'cli' ? 'cli' : 'gui';
  const args = [];
  for (const arg of argv) {
    if (arg === '--gui') mode = 'gui';
    else if (arg === '--cli') mode = 'cli';
    else args.push(arg);
  }
  // Any real CLI argument (file, --link, --code, --help...) means CLI,
  // whichever exe was downloaded.
  if (args.length > 0) mode = 'cli';

  if (mode === 'gui') {
    const { startGuiServer, openBrowser } = require(path.join(rootDir, 'apps', 'gui', 'server.js'));
    const { url } = await startGuiServer({ rootDir, execPath: process.execPath, cwd: process.cwd() });
    process.stdout.write(`Astral Logger GUI: ${url}\nKeep this window open while you use it. Ctrl+C to stop.\n`);
    openBrowser(url);
    return;
  }

  const cliArgs = [...args];
  if (cliArgs.length === 0) cliArgs.push('--help');
  // Windows has no bubblewrap; use the permission-model boundary and let
  // the CLI label it honestly. An explicit --no-termux still wins.
  if (process.platform === 'win32' && !cliArgs.includes('--termux') && !cliArgs.includes('--no-termux')) {
    cliArgs.push('--termux');
  }
  runScriptAsMain(path.join(rootDir, 'Env', 'run.js'), cliArgs);
}

main().catch((error) => {
  process.stderr.write(`Astral Logger failed to start: ${error.message}\n`);
  process.exitCode = 1;
});
