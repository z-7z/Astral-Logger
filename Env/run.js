#!/usr/bin/env node
'use strict';

// Astral Logger CLI.
//
// Design rules for this interface:
//   - black, white and grey only -- every ANSI code below is greyscale
//     (bold/dim/white/bright-white/grey), never a colour;
//   - colour is emitted only to a real terminal, and NO_COLOR (any
//     value) or TERM=dumb turns it off completely;
//   - the banner and all status/error lines go to stderr; by default
//     the reconstructed source is saved under Outputs/<name>.lua in
//     the current directory (e.g. Outputs/printhello.lua), and
//     --stdout (or output "-") prints it to stdout instead;
//   - on a real terminal the screen is cleared first (clear), so only
//     this run's interface stays visible; --no-clear keeps scrollback;
//   - input is a file (--file <path> or positional), --url/--link
//     <https link>, --code "text", or stdin (`-`, or piped stdin
//     with no input argument); output is stdout or a file. Links
//     are fetched by the CLI itself under an SSRF
//     guard (Env/url-input.js); the logger child still has no network;
//   - the interface adapts to the terminal width (Termux portrait is
//     narrow): banner, rules and every status/help line wrap or
//     scale to fit instead of breaking mid-word.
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

// --- Responsive width (Termux portrait first) ------------------------------

// Terminal width for a stream: its own columns, else COLUMNS, else a
// conservative 80. Clamped so a tiny or huge report cannot produce
// unreadable one-word lines or kilometre rules.
function termWidth(stream) {
  const reported = (stream && stream.columns) || Number(process.env.COLUMNS);
  if (!Number.isFinite(reported) || reported <= 0) return 80;
  return Math.max(32, Math.min(120, Math.floor(reported)));
}

// Word-wrap plain text to `width`, hard-splitting only words longer
// than a whole line (URLs, paths). Continuation lines get `indent`.
function wrapText(text, width, indent = '') {
  const limit = Math.max(16, width);
  const out = [];
  let line = '';
  const push = () => { if (line) { out.push(line); line = ''; } };
  for (let word of String(text).split(/\s+/).filter(Boolean)) {
    while (word.length > limit - indent.length && line === '') {
      const room = Math.max(8, limit - indent.length);
      out.push(indent + word.slice(0, room));
      word = word.slice(room);
    }
    if (!line) line = indent + word;
    else if (line.length + 1 + word.length <= limit) line += ` ${word}`;
    else { push(); line = indent + word; }
  }
  push();
  return out.length ? out : [indent.trimEnd()];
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
// Per-character greyscale shading: denser glyphs are brighter, and a
// gentle diagonal falloff darkens the art toward the lower right. The
// owner's artwork itself is untouched -- only ANSI shades are added,
// and with colour off the exact original text is printed.
const GLYPH_SHADE = { '@': 255, '%': 249, '#': 245, '*': 241, '+': 237, '=': 233, '-': 230, ':': 227, '.': 224 };
function paintBannerLine(line, row) {
  let out = '';
  let current = null;
  for (let col = 0; col < line.length; col++) {
    const ch = line[col];
    if (ch === ' ') { out += ch; current = null; continue; }
    const base = GLYPH_SHADE[ch] ?? 238;
    const shade = Math.max(232, Math.min(255, base - Math.floor((col + row * 6) / 28)));
    if (shade !== current) { out += `\x1b[38;5;${shade}m`; current = shade; }
    out += ch;
  }
  return out + '\x1b[0m';
}

// The owner's artwork is 100 columns wide. On a wide terminal it is
// printed exactly as given. On a narrow one (Termux portrait, often
// 40-50 columns) printing it raw wraps every line into noise, so the
// art is downsampled as a picture: each output cell takes the densest
// glyph of the source block it covers, keeping the fused-letter
// shape readable at phone width. Rows scale with columns (terminal
// cells are about twice as tall as wide).
function scaledBannerLines(width) {
  const sourceWidth = Math.max(...BANNER_LINES.map((line) => line.length));
  if (width >= sourceWidth) return BANNER_LINES.map((line) => line.replace(/\s+$/, ''));
  const targetWidth = Math.max(24, width);
  const targetRows = Math.max(5, Math.round(BANNER_LINES.length * (targetWidth / sourceWidth) * 1.3));
  const density = (ch) => GLYPH_SHADE[ch] || 0;
  const out = [];
  for (let row = 0; row < targetRows; row++) {
    const y0 = Math.floor((row * BANNER_LINES.length) / targetRows);
    const y1 = Math.max(y0 + 1, Math.floor(((row + 1) * BANNER_LINES.length) / targetRows));
    let line = '';
    for (let col = 0; col < targetWidth; col++) {
      const x0 = Math.floor((col * sourceWidth) / targetWidth);
      const x1 = Math.max(x0 + 1, Math.floor(((col + 1) * sourceWidth) / targetWidth));
      let best = ' ';
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const ch = BANNER_LINES[y][x] || ' ';
          if (density(ch) > density(best)) best = ch;
        }
      }
      line += best;
    }
    out.push(line.replace(/\s+$/, ''));
  }
  return out;
}

function banner(stream) {
  const color = useColor(stream);
  const width = termWidth(stream);
  const rule = '-'.repeat(Math.min(width, 97));
  const art = scaledBannerLines(width);
  const lines = [
    paint(color, '90', rule),
    ...art.map((line, i) => color ? paintBannerLine(line, i) : line),
    paint(color, '90', rule),
    ...wrapText(`ASTRAL LOGGER  v${VERSION}  |  #1 Free Logger LuaU  |  discord.gg/astrl`, width)
      .map((line, i) => i === 0
        ? line.replace('ASTRAL LOGGER', paint(color, '1;97', 'ASTRAL LOGGER'))
        : paint(color, '90', line)),
    ...wrapText('Environment logger for Luau: runs a script inside a simulated Roblox/executor environment, records what it actually does, and reconstructs readable source from the observed behaviour.', width)
      .map((line) => paint(color, '37', line)),
    ...wrapText('input: --file <path> | --url/--link <https link> | --code "text" | stdin    output: Outputs/<name>.lua (default) | file | --stdout    isolation: bubblewrap (Linux) / Termux guard', width)
      .map((line) => paint(color, '2;90', line)),
    '',
  ];
  return lines.join('\n') + '\n';
}

// --- Help ------------------------------------------------------------------

function helpText(stream) {
  const color = useColor(stream);
  const head = (text) => paint(color, '1;97', text);
  const dim = (text) => paint(color, '90', text);
  const body = [
    ...banner(stream).replace(/\n$/, '').split('\n'),
    head('ABOUT'),
    '  Astral Logger never trusts a script\'s own claims: it executes it',
    '  in a simulated Roblox/executor environment under isolation,',
    '  watches services, instances, events and calls, then rebuilds',
    '  readable Luau source from that recorded behaviour. Anything the',
    '  script never reaches is not invented -- the output is exactly',
    '  what was observed, labelled as a simulation result.',
    '',
    head('USAGE'),
    '  node Env/run.js <input.lua> [output.luau] [options]',
    '  node Env/run.js --url <https link> [output.luau] [options]',
    '  node Env/run.js --link <https link> [output.luau] [options]',
    '  node Env/run.js --file <input.lua> [output.luau] [options]',
    '  node Env/run.js --code \'print("Hello")\' [options]',
    '  cat input.lua | node Env/run.js - [output.luau] [options]',
    '',
    head('INPUT / OUTPUT'),
    '  <input.lua>            script file to log ("-" reads stdin;',
    '                         piped stdin is used when no input is given)',
    '  [output.luau]          write reconstructed source to this file',
    '                         (default: Outputs/<name>.lua in the',
    '                         current directory, e.g. a --code',
    '                         print("Hello") run saves to',
    '                         Outputs/printhello.lua; "-" = stdout)',
    '      --stdout           print the source to stdout instead of',
    '                         saving it under Outputs/',
    '  --url <https link>     fetch the script from a public https link',
    '                         and log it (https only; private/internal',
    '                         addresses refused; 4 MiB / 15s limits;',
    '                         redirects re-checked the same way)',
    '  --link <https link>    same as --url',
    '  --file <input.lua>     same as the positional input file',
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
    '      --no-clear         do not clear the terminal on start',
    '                         (default: clear, terminal only)',
    dim('  Colour is greyscale only, terminal-only, and honours NO_COLOR.'),
    dim('  Banner/status go to stderr; the source is saved under Outputs/.'),
    '',
    head('READING THE OUTPUT'),
    '  [*] / [n/4]   progress steps (input, environment, logging, result)',
    '  [+]           finished; the RESULT box summarises size and time',
    '  [!]           warning or error, with the reason and what to do',
    dim('  the result is saved to Outputs/<name>.lua by default; use'),
    dim('  --stdout to pipe it instead. Status lines go to stderr.'),
    '',
    head('EXAMPLES'),
    '  node Env/run.js script.lua out.luau',
    '  node Env/run.js --url https://example.com/script.lua out.luau',
    '  node Env/run.js --link https://example.com/script.lua',
    '  node Env/run.js --file script.lua',
    '  node Env/run.js --code \'print("Hello")\'',
    '  cat script.lua | node Env/run.js - out.luau',
    '  node Env/run.js script.lua --executor Delta --explore',
    '  node Env/run.js script.lua out.luau --termux',
    '',
  ];
  const width = termWidth(stream);
  if (width >= 76) return body.join('\n');
  // Narrow terminal (Termux portrait): re-wrap every help line to the
  // screen instead of letting the terminal break words mid-line. The
  // banner block already scaled itself; keep it untouched.
  const bannerLines = banner(stream).replace(/\n$/, '').split('\n').length;
  const wrapped = body.slice(0, bannerLines);
  for (const line of body.slice(bannerLines)) {
    if (!line.trim()) { wrapped.push(''); continue; }
    const indent = line.startsWith('  ') ? '  ' : '';
    wrapped.push(...wrapText(line.trim(), width, indent));
  }
  return wrapped.join('\n');
}

// --- Argument parsing ------------------------------------------------------

class UsageError extends Error {}

const VALUE_OPTIONS = new Map([
  ['--code', 'code'],
  ['--url', 'url'],
  ['--link', 'url'],
  ['--file', 'file'],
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
  ['--no-clear', 'noClear'],
  ['--stdout', 'stdout'],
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
    path.resolve(__dirname, '../Core/src/dumper.js'),
    path.resolve(__dirname, '../../src/dumper.js'),
  ];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return require(candidate);
  throw new Error('Dumper adapter not found; run from the repository layout (Env/ beside Core/).');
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

// Default output name under Outputs/: the input file/URL basename, or
// a slug of the source text itself for --code/stdin, so logging
// print("Hello") saves Outputs/printhello.lua.
function defaultOutputName({ inputPath, url, source }) {
  const clean = (name) => String(name || '')
    .replace(/\.(lua|luau|txt)$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60);
  if (inputPath && inputPath !== '-') {
    const name = clean(path.basename(inputPath));
    if (name) return name;
  }
  if (url) {
    try {
      const name = clean(path.basename(new URL(url).pathname));
      if (name) return name;
    } catch { /* fall through to the source slug */ }
  }
  const slug = (String(source).match(/[A-Za-z0-9]+/g) || [])
    .join('').toLowerCase().slice(0, 40);
  return slug || 'result';
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { process.stdout.write(helpText(process.stdout)); return; }
  if (opts.version) { process.stdout.write(`astral-logger ${VERSION}\n`); return; }

  const errColor = useColor(process.stderr);
  const width = termWidth(process.stderr);
  // Every status line wraps to the terminal width (Termux portrait):
  // continuation lines align under the text, never mid-word breaks.
  const writeWrapped = (prefix, text, paintText) => {
    const indent = ' '.repeat(prefix.length + 1);
    const lines = wrapText(text, width, indent);
    lines[0] = `${prefix} ${lines[0].slice(indent.length)}`;
    for (const line of lines) process.stderr.write(`${paintText ? paintText(line) : line}\n`);
  };
  const label = (text) => paint(errColor, '1;97', text);
  const value = (text) => paint(errColor, '37', text);
  const dim = (text) => paint(errColor, '2;90', text);
  const step = (n, title, detail) => {
    if (!opts.quiet) {
      writeWrapped(`[${n}/4]`, `${title}${detail ? ` -- ${detail}` : ''}`,
        (line) => line.replace(`[${n}/4]`, paint(errColor, '1;97', `[${n}/4]`))
          .replace(title, label(title)));
    }
  };
  const detailLine = (key, val) => {
    if (opts.quiet) return;
    if (width >= 64) {
      const lines = wrapText(val, width, ' '.repeat(17));
      process.stderr.write(`      ${paint(errColor, '90', key.padEnd(11))} ${value(lines[0].slice(17))}\n`);
      for (const line of lines.slice(1)) process.stderr.write(`${value(line)}\n`);
    } else {
      // Narrow: key on its own short line, value wrapped beneath it.
      process.stderr.write(`  ${paint(errColor, '90', key)}\n`);
      for (const line of wrapText(val, width, '    ')) process.stderr.write(`${value(line)}\n`);
    }
  };
  // Clear the terminal first so only this run's interface stays on
  // screen (real terminals only; pipes/tests keep their scrollback).
  if (process.stderr.isTTY && !opts.quiet && !opts.noClear) {
    process.stderr.write('\x1b[2J\x1b[H');
  }
  if (!opts.quiet && !opts.noBanner) process.stderr.write(banner(process.stderr));

  // Resolve input: --code, a file, "-" (stdin), or piped stdin.
  const namedInputs = [opts.code, opts.url, opts.file]
    .filter((value) => value !== undefined).length;
  if (namedInputs > 1) {
    throw new UsageError('--code, --url/--link and --file cannot be combined; pick one input');
  }
  if (namedInputs === 1 && opts.positional.length > 1) {
    throw new UsageError('--code/--url/--link/--file take at most one positional argument (the output file)');
  }
  if (opts.positional.length > 2) {
    throw new UsageError('too many arguments; expected <input.lua> [output.luau] -- see --help');
  }
  let inputPath = null;
  let outputPath = opts.output || null;
  if (namedInputs === 1) {
    if (opts.file !== undefined) inputPath = opts.file;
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
    throw new UsageError('no input given; pass --file <input.lua>, --url/--link <https link>, --code "text", or pipe stdin -- see --help');
  }
  if (outputPath === '-') outputPath = null;
  if (opts.stdout && outputPath) {
    throw new UsageError('--stdout cannot be combined with an output file');
  }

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
  } else if (opts.url !== undefined) {
    // Fetched by the CLI under the SSRF guard; the isolated logger
    // child still runs with no network at all.
    const fetched = await require('./url-input').fetchUrlSource(opts.url);
    source = fetched.source;
    inputLabel = fetched.display;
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

  if (!outputPath && !opts.stdout) {
    outputPath = path.join('Outputs',
      `${defaultOutputName({ inputPath, url: opts.url, source })}.lua`);
  }

  step(1, 'Input', `${inputLabel} (${formatKb(Buffer.byteLength(source, 'utf8'))}, ${source.split('\n').length} lines)`);
  step(2, 'Environment', 'preparing the simulated Roblox/executor world');
  if (termux) {
    // The warning is printed even with --quiet: choosing this boundary
    // is a safety decision the operator should never miss.
    const warn = (text) => writeWrapped('[!]', text,
      (line) => line.replace('[!]', paint(errColor, '1;97', '[!]')));
    const boundary = process.platform === 'win32' ? 'Windows permission isolation' : 'Termux isolation';
    warn(`${boundary}: disposable child + Node permission model + network guard.`);
    warn('This is WEAKER than the Linux bubblewrap sandbox (no kernel namespaces).');
    warn('Only log scripts you accept running on this device.');
    detailLine('isolation:', `${process.platform === 'win32' ? 'windows' : 'termux'} (permission model, read-only engine dirs, no network)`);
  } else {
    detailLine('isolation:', 'bubblewrap (fail-closed, no network)');
  }
  detailLine('runtime:', `${runtime || 'luau (default)'}${opts.executor ? `, executor identity: ${opts.executor}` : ''}${opts.exploreEvents || opts.exploreCallbacks ? ', event/callback exploration on' : ''}${timeoutMs ? `, timeout ${timeoutMs / 1000}s` : ''}`);
  step(3, 'Logging', 'executing under isolation and recording behaviour');

  // The bot screens an upload before it gets here (`hostile-source.js`); this CLI
  // is the same logger without a Discord message around it, so it keeps the one
  // rule that does not need a verdict: a credential that reaches the trace is
  // removed from it on the way out.
  let scrub = null;
  try { scrub = require(path.resolve(__dirname, '../Core/src/credential-scrub')).scrubCredentials; } catch { scrub = null; }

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
      if (process.stderr.isTTY && !opts.quiet) process.stderr.write(`      ${dim('...')} ${dim(stage.toLowerCase())}\n`);
    },
  });
  if (scrub && typeof result.source === 'string') result.source = scrub(result.source);
  if (!result.source || !result.source.trim()) {
    writeWrapped('[!]', 'No observable behaviour -- the script recorded nothing in the simulated environment.',
      (line) => line.replace('[!]', paint(errColor, '1;97', '[!]')));
    for (const line of wrapText('It may be waiting on something the simulation does not provide, or it exited before doing anything observable. Try --explore.', width, '    ')) {
      process.stderr.write(`${dim(line)}\n`);
    }
    process.exitCode = 66;
    return;
  }
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  const outKb = formatKb(Buffer.byteLength(result.source, 'utf8'));
  const outLines = result.source.split('\n').length;
  if (outputPath) {
    fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
    fs.writeFileSync(outputPath, result.source);
  } else {
    process.stdout.write(result.source.endsWith('\n') ? result.source : result.source + '\n');
  }
  if (!opts.quiet) {
    const rule = '-'.repeat(Math.min(width, 64));
    process.stderr.write(`${paint(errColor, '90', rule)}\n`);
    step(4, 'Result', 'reconstructed source ready');
    detailLine('status:', 'ok -- behaviour recorded and source reconstructed');
    detailLine('output:', outputPath ? `${outputPath} (saved)` : 'stdout');
    detailLine('size:', `${outKb}, ${outLines} lines`);
    detailLine('time:', `${elapsed}s`);
    detailLine('note:', 'simulated environment -- only observed behaviour is included');
    process.stderr.write(`${paint(errColor, '90', rule)}\n`);
  }
}

main().catch((error) => {
  const errColor = useColor(process.stderr);
  const width = termWidth(process.stderr);
  const label = error instanceof UsageError ? 'usage error' : 'error';
  for (const line of wrapText(`[!] ${label.toUpperCase()} -- ${error.message}`, width, '    ')) {
    process.stderr.write(`${paint(errColor, '37', line)}\n`);
  }
  if (error instanceof UsageError) {
    for (const line of wrapText('check the command, or run with --help for full usage and examples', width, '    ')) {
      process.stderr.write(`${paint(errColor, '90', line)}\n`);
    }
    process.exitCode = 2;
  } else {
    process.exitCode = 1;
  }
});
