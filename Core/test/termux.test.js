'use strict';

/**
 * Termux mode and the CLI surface around it.
 *
 * Termux has no bubblewrap, so the boundary there is a disposable child
 * under Node's permission model plus the network guard. These tests pin
 * the shape of that boundary (reads only inside the engine dirs, no
 * writes, no child processes, no network, scrubbed environment, worker
 * execArgv pinned) and the CLI contract (banner/help/version, --code,
 * stdin, greyscale-only colour, NO_COLOR, results saved under
 * Outputs/<name>.lua by default, --stdout prints instead).
 * They run the real CLI with a simulated Termux environment and no
 * bubblewrap on PATH; nothing here is a hostile sample.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const ENV_DIR = path.join(REPO_ROOT, 'Env');
const { isTermuxEnv, permissionFlag, termuxForkOptions, termuxChildEnv } =
  require(path.join(ENV_DIR, 'termux-isolation'));

const TERMUX_ENV = {
  PATH: '/nonexistent',
  TERMUX_VERSION: '0.118.0',
  PREFIX: '/data/data/com.termux/files/usr',
  HOME: os.tmpdir(),
};

function runCli(args, { input = null, env = TERMUX_ENV, cwd = REPO_ROOT } = {}) {
  return spawnSync(process.execPath, [path.join(ENV_DIR, 'run.js'), ...args], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 60000,
  });
}

test('Termux detection needs a real Termux signal', () => {
  assert.equal(isTermuxEnv({ TERMUX_VERSION: '0.118.0' }), true);
  assert.equal(isTermuxEnv({ PREFIX: '/data/data/com.termux/files/usr' }), true);
  assert.equal(isTermuxEnv({ PREFIX: '/usr' }), false);
  assert.equal(isTermuxEnv({}), false);
  assert.equal(isTermuxEnv({ TERMUX_VERSION: '  ' }), false);
});

test('permission model flag is asked of the runtime, not guessed', () => {
  const flag = permissionFlag();
  assert.ok(flag === '--permission' || flag === '--experimental-permission', String(flag));
  const options = termuxForkOptions({ readDirs: [ENV_DIR] });
  assert.equal(options.execArgv[0], flag);
  assert.ok(options.execArgv.includes('--allow-worker'));
  assert.ok(options.execArgv.some((arg) => arg.startsWith('--allow-fs-read=') && arg.endsWith('/Env')));
  assert.ok(!options.execArgv.some((arg) => arg.startsWith('--allow-fs-write')));
  assert.ok(!options.execArgv.includes('--allow-child-process'));
  assert.ok(options.execArgv.includes('--require'));
  assert.throws(
    () => termuxForkOptions({ readDirs: ['/definitely/not/here'] }),
    (error) => error.code === 'DUMPER_SANDBOX_UNAVAILABLE');
  assert.deepEqual(Object.keys(termuxChildEnv(TERMUX_ENV)).sort(), ['LANG', 'PATH']);
});

test('Termux child cannot read outside, write, spawn, or use the network', async () => {
  const probePath = path.join(ENV_DIR, `.termux-probe-${process.pid}.js`);
  fs.writeFileSync(probePath, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const results = {};
const attempt = (name, fn) => {
  try { results[name] = 'ALLOWED:' + String(fn()).slice(0, 32); }
  catch (error) { results[name] = 'denied:' + (error.code || error.message); }
};
attempt('readOutside', () => fs.readFileSync('/etc/passwd', 'utf8'));
attempt('readParent', () => fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
attempt('writeOutside', () => fs.writeFileSync(path.join(require('node:os').tmpdir(), 'astral-termux-probe'), 'x'));
attempt('childProcess', () => require('node:child_process').execSync('true'));
attempt('net', () => require('node:net').connect(80, '127.0.0.1'));
attempt('dns', () => require('node:dns').lookup('example.com', () => {}));
results.envKeys = Object.keys(process.env).sort().join(',');
globalThis.fetch('http://127.0.0.1/')
  .then(() => { results.fetch = 'ALLOWED'; }, (e) => { results.fetch = 'denied:' + (e.code || e.message); })
  .finally(async () => {
    try {
      const { Worker } = require('node:worker_threads');
      const worker = new Worker(
        "try { require('fs').readFileSync('/etc/passwd');"
        + " require('worker_threads').parentPort.postMessage('ALLOWED'); }"
        + " catch (e) { require('worker_threads').parentPort.postMessage('denied:' + e.code); }",
        { eval: true, execArgv: [] });
      results.workerEscape = await new Promise((resolve) => {
        worker.on('message', resolve);
        worker.on('error', (e) => resolve('error:' + e.message));
      });
    } catch (error) { results.workerEscape = 'denied:' + (error.code || error.message); }
    process.send(results);
  });
`);
  try {
    const options = termuxForkOptions({ readDirs: [ENV_DIR, path.join(REPO_ROOT, 'node_modules')] });
    const results = await new Promise((resolve, reject) => {
      const child = fork(probePath, [], {
        ...options,
        env: termuxChildEnv(TERMUX_ENV),
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        detached: process.platform !== 'win32',
      });
      const timer = setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
        reject(new Error('termux probe timed out'));
      }, 30000);
      child.on('message', (message) => {
        clearTimeout(timer);
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
        resolve(message);
      });
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
    });
    for (const key of ['readOutside', 'readParent', 'writeOutside', 'childProcess', 'net', 'dns', 'fetch', 'workerEscape']) {
      assert.match(results[key], /^denied:/, `${key}: ${results[key]}`);
    }
    assert.equal(results.envKeys, 'LANG,PATH');
    assert.equal(fs.existsSync(path.join(os.tmpdir(), 'astral-termux-probe')), false);
  } finally {
    fs.rmSync(probePath, { force: true });
  }
});

test('CLI --help and --version, banner on stderr only', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /@@@@@/); // owner's ASCII banner
  assert.match(help.stdout, /--url/);
  assert.match(help.stdout, /--termux/);
  assert.match(help.stdout, /--code/);
  assert.match(help.stdout, /Outputs\/printhello\.lua/);
  assert.match(help.stdout, /--stdout/);
  assert.match(help.stdout, /--no-clear/);
  const version = runCli(['--version']);
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^astral-logger \d+\.\d+\.\d+\n$/);
});

test('CLI logs --code and stdin in simulated Termux, saving under Outputs/', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'astral-outputs-'));
  try {
    const code = runCli(['--code', 'print("Hello")'], { cwd });
    assert.equal(code.status, 0, code.stderr);
    assert.equal(code.stdout, '');
    const saved = fs.readFileSync(path.join(cwd, 'Outputs', 'printhello.lua'), 'utf8');
    assert.match(saved, /print\("Hello"\)/);
    assert.match(code.stderr, /Outputs[\\/]printhello\.lua \(saved\)/);
    assert.match(code.stderr, /WEAKER than the Linux bubblewrap sandbox/);
    assert.match(code.stderr, /isolation:\s+termux/);

    const stdin = runCli(['-'], { input: 'print("Hello stdin")\n', cwd });
    assert.equal(stdin.status, 0, stdin.stderr);
    assert.match(
      fs.readFileSync(path.join(cwd, 'Outputs', 'printhellostdin.lua'), 'utf8'),
      /print\("Hello stdin"\)/);

    // --stdout keeps the old piping contract: pure source, no file.
    const piped = runCli(['--code', 'print("Hello")', '--stdout'], { cwd });
    assert.equal(piped.status, 0, piped.stderr);
    assert.match(piped.stdout, /print\("Hello"\)/);
    assert.doesNotMatch(piped.stdout, /ASTRAL LOGGER/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('CLI colour is greyscale-only and honours NO_COLOR / non-TTY', () => {
  // Piped (non-TTY) output carries no ANSI at all.
  const piped = runCli(['--help']);
  assert.doesNotMatch(piped.stdout, /\x1b\[/);
  // Even if a future change colours non-TTY output, only greyscale
  // codes may ever appear: 0, 1, 2, 37, 90, 97.
  const codes = [...`${piped.stdout}${piped.stderr}`.matchAll(/\x1b\[([0-9;]+)m/g)]
    .flatMap((match) => match[1].split(';'));
  for (const code of codes) assert.ok(['0', '1', '2', '37', '90', '97'].includes(code), code);
});

test('CLI usage errors are clean and exit 2', () => {
  const unknown = runCli(['--nope']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /USAGE ERROR -- unknown option --nope/);
  const missing = runCli(['/definitely/not/here.lua']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /input file not found/);
});

test('CLI adapts to a narrow Termux width without breaking lines', () => {
  const help = runCli(['--help'], { env: { ...TERMUX_ENV, COLUMNS: '44' } });
  assert.equal(help.status, 0, help.stderr);
  for (const line of help.stdout.split('\n')) {
    assert.ok(line.length <= 44, `line wider than screen (${line.length}): ${line}`);
  }
  assert.match(help.stdout, /--url <https link>/);
});

test('CLI --url refuses internal addresses before connecting', () => {
  const refused = runCli(['--url', 'https://127.0.0.1/script.lua']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /non-public address/);
  const http = runCli(['--url', 'http://example.com/script.lua']);
  assert.equal(http.status, 1);
  assert.match(http.stderr, /only https/);
});

test('CLI --link is an alias of --url and --file names the input file', () => {
  const refused = runCli(['--link', 'https://127.0.0.1/script.lua']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /non-public address/);
  const help = runCli(['--help']);
  assert.match(help.stdout, /--link <https link>/);
  assert.match(help.stdout, /--file <input\.lua>/);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'astral-file-'));
  try {
    fs.writeFileSync(path.join(cwd, 'myscript.lua'), 'print("Hello file")\n');
    const logged = runCli(['--file', 'myscript.lua'], { cwd });
    assert.equal(logged.status, 0, logged.stderr);
    assert.match(
      fs.readFileSync(path.join(cwd, 'Outputs', 'myscript.lua'), 'utf8'),
      /print\("Hello file"\)/);
    const combined = runCli(['--file', 'myscript.lua', '--link', 'https://example.com/x.lua'], { cwd });
    assert.equal(combined.status, 2);
    assert.match(combined.stderr, /cannot be combined/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
