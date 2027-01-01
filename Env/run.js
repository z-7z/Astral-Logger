#!/usr/bin/env node
'use strict';

// Astral Logger CLI.
//
// Design rules for this interface:
//   - black, white and grey only -- every ANSI code below is greyscale
//     (bold/dim/white/bright-white/grey), never a colour;
//   - colour is emitted only to a real terminal, and NO_COLOR (any
//     value) or TERM=dumb turns it off completely;
//   - the banner and all status/error lines go to stderr, so stdout is
//     always exactly the reconstructed source when no output file is
//     given -- piping the CLI never mixes decoration into the result;
//   - input is a file, --code "text", or stdin (`-`, or piped stdin
//     with no input argument); output is stdout or a file.
//
// Isolation: on Linux the sample runs in the fail-closed bubblewrap
// sandbox, exactly as before. In Termux (detected automatically, or
// --termux) bubblewrap cannot exist, so the sample runs in a disposable
// child under Node's permission model plus a network guard -- a real
// boundary, but weaker than bubblewrap, and the CLI says so on every
// Termux run. --no-termux forces the bubblewrap path even on Termux.

const fs = require('node:fs');
const path = require('node:path');

const VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : '1.0.0';
  } catch { return '1.0.0'; }
})();

// --- Greyscale styling -----------------------------------------------------

const useColor = (stream) => Boolean(stream && stream.isTTY)
  && !('NO_COLOR' in process.env)
  && process.env.TERM !== 'dumb';

// Greyscale only: 97 bright white, 37 white, 90 grey, 2 dim, 1 bold.
function paint(enabled, codes, text) {
  return enabled ? `\x1b[${codes}m${text}\x1b[0m` : text;
}

const BANNER_LINES = [
  "                   @@@@@@",
  "                @@%*:==-%@@                                                         @@%***@@",
  "            @@%#-:=%@@@@-:@@                  @@*==+@                            @@@*-=#@+=@",
  "           @%::#@@@@@@@@@%:%@@               @@::%%=@                            @+-*@@@@+=@",
  "          @%+.+-.:%@@@@@@@*-=@@ @@##########-.:@@@%-%@@@@@%=-:*@@=--=#@ @@@##-:#@@==*%@@@+=@",
  "           @@@@*-@@@@-#@@@@=.-@@%:=%@@@@@@*..+@@@@@%%%*=%:=%@*..-%@@*:=@#.-#%@@+:*@@=#@@@+=@",
  "            @@-+%@@@:.:@@@@@+:+:=@@%::+%@@@%-*#@@@@#@@=.+@@@@%+@@@@@@#.:=@@@@@@@@*:*-#@@@+=@",
  "          @%-.+@@@%=...-*@@@@*.:+@@@@#+:+#@%..=@@@%...-+.-@@@@@:.=@@*:.@@+=...#@@@+..#@@@+=@",
  "         @%.-@@@@@@@@@@@@@@@@@%=..*@@@@@@=-...=@@@%.*@@@=-@@@*:#*:.-*%.--=%@@@@@@@+..#@@@+=@",
  "       @@#.-@@@@@#.-------@@@@@#:+#-.#%@@@@@#.=@@@%:%@**--@@@*:@@@@@-.@@@@%-..*@@@+..#@@@==@@",
  "     @@%=-*@@@@*:-@@@   @#:%@@@@+:+@@+..:@@@@%=@@@%==+#=.-@@@#:::#@=-@@@@@..=*%@@@%%:#@@@+:+@@",
  "    @#-:%@@@@@@@%-=@@  @%--@@@@@@@+:*@@@@@@@%=+@@@@@%%.=@@@@@@@@:*@%:.%@@@@@@-+@@@@%:#@@@@*..%@@@",
  " @@@#:=%%%%%%%%%%%==@@@@:-#%@@@@@@@#=.:::::-#@@%-.--=@*----....-=%@@@+.=%#:-*%---==+#--+%@@@+::-#@@",
  " @*+@@@@@@@@@@@@@@@@@@  @@..:#@@@@@@@@@%##@@@%=.:%@@      @@@@@@    @@@=:=@@ @@@@@@ @@@+...-%@+.+@@",
  "    @@                  @@@@%#::.+*@@@@@@%+-:*%@@@                                    @@@@@####%@@",
  "                             @@@@@:::::::-%@@@",
  "                                 @@@@@@@@@@",
];
// Smooth greyscale fade, white at the top to grey at the bottom.
const BANNER_SHADES = ["38;5;255", "38;5;254", "38;5;253", "38;5;252", "38;5;251", "38;5;250", "38;5;249", "38;5;248", "38;5;247", "38;5;246", "38;5;245", "38;5;244", "38;5;243", "38;5;242", "38;5;241", "38;5;240", "38;5;239"];

function banner(stream) {
  const color = useColor(stream);
  const rule = '-'.repeat(97);
  const lines = [
    paint(color, '90', rule),
    ...BANNER_LINES.map((line, i) => paint(color, BANNER_SHADES[i], line.replace(/\s+$/, ''))),
    paint(color, '90', rule),
    `${paint(color, '1;97', 'ASTRAL LOGGER')} ${paint(color, '90', `v${VERSION}  |  #1 Free Logger LuaU  |  discord.gg/astrl`)}`,
    paint(color, '2;90', 'simulated Roblox/executor environment -- observed behaviour, reconstructed source'),
    '',
  ];
  return lines.join('\n') + '\n';
}

// --- Help ------------------------------------------------------------------

function helpText(stream) {
  const color = useColor(stream);
  const head = (text) => paint(color, '1;97', text);
  const dim = (text) => paint(color, '90', text);
  return [
    banner(stream).replace(/\n$/, ''),
    head('USAGE'),
    '  node Env/run.js <input.lua> [output.luau] [options]',
    '  node Env/run.js --code \'print("Hello")\' [options]',
    '  cat input.lua | node Env/run.js - [output.luau] [options]',
    '',
    head('INPUT / OUTPUT'),
    '  <input.lua>            script file to log ("-" reads stdin;',
    '                         piped stdin is used when no input is given)',
    '  [output.luau]          write reconstructed source to this file',
    '                         (default: stdout; "-" also means stdout)',
    '  --code <text>          log this Luau source text instead of a file',
    '  -o, --output <file>    same as the positional output file',
    '',
    head('RUNTIME'),
    '  --luau                 Luau backend (default)',
    '  --legacy               legacy Lua 5.4 / Kolenv backend',
    '  --explore              explore registered events in isolated rounds',
    '  --explore-callbacks    explore registered callbacks',
    '  --trace                trace output (Luau only)',
    '  --compat               compatibility surface (Luau only)',
    '  --profile <name>       environment profile (Luau only)',
    '  --scheduler <name>     scheduler, e.g. deterministic (Luau only)',
    '  --executor <name>      simulate an executor identity, e.g. Delta',
    '  --timeout <seconds>    wall-clock limit, 1-120 (default 45)',
    '',
    head('ISOLATION'),
    '  --termux               Termux isolation: disposable child, cleared',
    '                         environment, Node permission model (read-only',
    '                         engine dirs, no writes/child processes) and a',
    '                         network guard. Auto-detected on Termux.',
    '                         Weaker than bubblewrap -- see README.',
    '  --no-termux            force the Linux bubblewrap sandbox',
    '                         (fail-closed; refuses when unavailable)',
    '',
    head('INTERFACE'),
    '  -h, --help             show this help',
    '  -v, --version          print the version',
    '  -q, --quiet            no banner or status lines (warnings stay)',
    '      --no-banner        status lines without the banner',
    dim('  Colour is greyscale only, terminal-only, and honours NO_COLOR.'),
    dim('  Banner/status go to stderr; stdout is only the reconstructed source.'),
    '',
    head('EXAMPLES'),
    '  node Env/run.js script.lua out.luau',
    '  node Env/run.js --code \'print("Hello")\'',
    '  cat script.lua | node Env/run.js - out.luau',
    '  node Env/run.js script.lua --executor Delta --explore',
    '  node Env/run.js script.lua out.luau --termux',
    '',
  ].join('\n');
}

// --- Argument parsing ------------------------------------------------------

class UsageError extends Error {}

const VALUE_OPTIONS = new Map([
  ['--code', 'code'],
  ['--executor', 'executor'],
  ['--profile', 'profile'],
  ['--scheduler', 'scheduler'],
  ['--timeout', 'timeout'],
  ['-o', 'output'],
  ['--output', 'output'],
]);
const FLAG_OPTIONS = new Map([
  ['--luau', 'luau'],
  ['--legacy', 'legacy'],
  ['--explore', 'exploreEvents'],
  ['--explore-callbacks', 'exploreCallbacks'],
  ['--trace', 'trace'],
  ['--compat', 'compat'],
  ['--termux', 'termux'],
  ['--no-termux', 'noTermux'],
  ['-q', 'quiet'],
  ['--quiet', 'quiet'],
  ['--no-banner', 'noBanner'],
]);

function parseArgs(args) {
  const opts = { positional: [] };
  for (let i = 0; i < args.length; i++) {
    let arg = args[i];
    if (arg === '--') { opts.positional.push(...args.slice(i + 1)); break; }
    if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
    if (arg === '-v' || arg === '--version') { opts.version = true; continue; }
    let inlineValue;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 2) {
      inlineValue = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    if (VALUE_OPTIONS.has(arg)) {
      const key = VALUE_OPTIONS.get(arg);
      const value = inlineValue !== undefined ? inlineValue : args[++i];
      if (value === undefined || (inlineValue === undefined && value.startsWith('--') && key !== 'code')) {
        throw new UsageError(`${arg} requires a value`);
      }
      opts[key] = value;
      continue;
    }
    if (FLAG_OPTIONS.has(arg)) {
      if (inlineValue !== undefined) throw new UsageError(`${arg} does not take a value`);
      opts[FLAG_OPTIONS.get(arg)] = true;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') throw new UsageError(`unknown option ${arg}`);
    opts.positional.push(arg);
  }
  return opts;
}

function loadDumper() {
  const candidates = [
    path.resolve(__dirname, '../DiscordBot/src/dumper.js'),
    path.resolve(__dirname, '../../src/dumper.js'),
  ];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return require(candidate);
  throw new Error('Dumper adapter not found; run from the repository layout (Env/ beside DiscordBot/).');
}

function isTermuxDetected() {
  try { return require('./termux-isolation').isTermuxEnv(process.env); }
  catch { return false; }
}

async function readStdin() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) throw new Error('input exceeds the 4 MiB logger limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { process.stdout.write(helpText(process.stdout)); return; }
  if (opts.version) { process.stdout.write(`astral-logger ${VERSION}\n`); return; }

  const errColor = useColor(process.stderr);
  const status = (mark, text, codes = '90') => {
    if (!opts.quiet) process.stderr.write(`${paint(errColor, codes, mark)} ${text}\n`);
  };
  if (!opts.quiet && !opts.noBanner) process.stderr.write(banner(process.stderr));

  // Resolve input: --code, a file, "-" (stdin), or piped stdin.
  if (opts.code !== undefined && opts.positional.length > 1) {
    throw new UsageError('--code takes at most one positional argument (the output file)');
  }
  if (opts.positional.length > 2) {
    throw new UsageError('too many arguments; expected <input.lua> [output.luau] -- see --help');
  }
  let inputPath = null;
  let outputPath = opts.output || null;
  if (opts.code !== undefined) {
    if (opts.positional.length === 1 && !outputPath) outputPath = opts.positional[0];
    else if (opts.positional.length === 1 && outputPath) throw new UsageError('output given twice (positional and --output)');
  } else if (opts.positional.length >= 1) {
    [inputPath] = opts.positional;
    if (opts.positional.length === 2) {
      if (outputPath) throw new UsageError('output given twice (positional and --output)');
      outputPath = opts.positional[1];
    }
  } else if (!process.stdin.isTTY) {
    inputPath = '-';
  } else {
    throw new UsageError('no input given; pass a file, --code "text", or pipe stdin -- see --help');
  }
  if (outputPath === '-') outputPath = null;

  const runtime = opts.legacy ? 'legacy' : opts.luau ? 'luau' : undefined;
  if (opts.luau && opts.legacy) throw new UsageError('--luau and --legacy cannot be combined');
  if ((opts.trace || opts.profile || opts.scheduler || opts.exploreEvents || opts.compat) && runtime === 'legacy') {
    throw new UsageError('trace, profiles, scheduler and isolated exploration require Luau');
  }
  if (opts.executor && runtime === 'legacy') throw new UsageError('--executor requires the Luau runtime');
  if (opts.exploreCallbacks && opts.trace) throw new UsageError('--explore-callbacks cannot be combined with --trace');
  if (opts.termux && opts.noTermux) throw new UsageError('--termux and --no-termux cannot be combined');
  let timeoutMs;
  if (opts.timeout !== undefined) {
    const seconds = Number(opts.timeout);
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > 120) {
      throw new UsageError('--timeout requires a number of seconds between 1 and 120');
    }
    timeoutMs = Math.round(seconds * 1000);
  }

  // Termux is auto-detected; --termux forces it, --no-termux forces the
  // bubblewrap path. Outside Termux nothing changes: bubblewrap,
  // fail-closed, no unsandboxed retry.
  const termux = opts.termux === true || (!opts.noTermux && isTermuxDetected());

  let source;
  let inputLabel;
  if (opts.code !== undefined) {
    source = opts.code;
    inputLabel = '--code text';
  } else if (inputPath === '-') {
    source = await readStdin();
    inputLabel = 'stdin';
  } else {
    try { source = fs.readFileSync(inputPath, 'utf8'); }
    catch (error) {
      throw new Error(error.code === 'ENOENT'
        ? `input file not found: ${inputPath}`
        : `cannot read input file ${inputPath}: ${error.message}`);
    }
    inputLabel = inputPath;
  }
  if (!source.trim()) throw new UsageError(`input is empty (${inputLabel})`);
  if (Buffer.byteLength(source, 'utf8') > 4 * 1024 * 1024) {
    throw new Error('input exceeds the 4 MiB logger limit');
  }

  status('[*]', `input: ${inputLabel} (${formatKb(Buffer.byteLength(source, 'utf8'))})`);
  if (termux) {
    // The warning is printed even with --quiet: choosing this boundary
    // is a safety decision the operator should never miss.
    const warn = (text) => process.stderr.write(`${paint(errColor, '1;97', '[!]')} ${paint(errColor, '37', text)}\n`);
    warn('Termux isolation: disposable child + Node permission model + network guard.');
    warn('This is WEAKER than the Linux bubblewrap sandbox (no kernel namespaces).');
    warn('Only log scripts you accept running on this device.');
    status('[*]', 'isolation: termux (permission model, read-only engine dirs, no network)');
  } else {
    status('[*]', 'isolation: bubblewrap (fail-closed, no network)');
  }
  status('[*]', `runtime: ${runtime || 'luau (default)'}${opts.executor ? `, executor: ${opts.executor}` : ''}`);

  // The bot screens an upload before it gets here (`hostile-source.js`); this CLI
  // is the same logger without a Discord message around it, so it keeps the one
  // rule that does not need a verdict: a credential that reaches the trace is
  // removed from it on the way out.
  let scrub = null;
  try { scrub = require(path.resolve(__dirname, '../DiscordBot/src/credential-scrub')).scrubCredentials; } catch { scrub = null; }

  const startedAt = Date.now();
  const result = await loadDumper().dumpEnvironment(source, {
    runtime,
    exploreCallbacks: opts.exploreCallbacks === true,
    exploreEvents: opts.exploreEvents === true,
    trace: opts.trace === true,
    profile: opts.profile,
    scheduler: opts.scheduler,
    compat: opts.compat === true,
    executor: opts.executor,
    timeoutMs,
    termux,
    onStage: (stage) => {
      if (process.stderr.isTTY) status('[*]', `${stage.toLowerCase()}...`, '2;90');
    },
  });
  if (scrub && typeof result.source === 'string') result.source = scrub(result.source);
  if (!result.source || !result.source.trim()) {
    process.stderr.write(`${paint(errColor, '1;97', '[!]')} no observable behaviour recorded in the simulated environment\n`);
    process.exitCode = 66;
    return;
  }
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  if (outputPath) {
    fs.writeFileSync(outputPath, result.source);
    status('[+]', `wrote ${outputPath} (${formatKb(Buffer.byteLength(result.source, 'utf8'))}, simulated environment, ${elapsed}s)`, '1;97');
  } else {
    process.stdout.write(result.source.endsWith('\n') ? result.source : result.source + '\n');
    status('[+]', `done (${formatKb(Buffer.byteLength(result.source, 'utf8'))}, simulated environment, ${elapsed}s)`, '1;97');
  }
}

main().catch((error) => {
  const errColor = useColor(process.stderr);
  const label = error instanceof UsageError ? 'usage error' : 'error';
  process.stderr.write(`${paint(errColor, '1;97', '[!]')} ${label}: ${error.message}\n`);
  if (error instanceof UsageError) {
    process.stderr.write(`${paint(errColor, '90', '    run with --help for usage')}\n`);
    process.exitCode = 2;
  } else {
    process.exitCode = 1;
  }
});
