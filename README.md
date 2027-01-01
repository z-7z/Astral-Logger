# Astral Logger

**#1 Free Logger LuaU By [discord.gg/astrl](https://discord.gg/astrl) — CLI**

Astral Logger is an environment logger for Lua/Luau scripts. Instead of
running a script in a real Roblox client or executor, it executes the script
inside a simulated Roblox/executor environment and records what the script
actually does: which services it touches, which instances it creates, which
properties it reads and writes, which events it connects, which remotes it
fires, and which functions it calls. From that recorded behaviour it
reconstructs readable Luau source, so an obfuscated or encrypted script can
be understood without ever trusting it on a real account.

It runs as a CLI on Linux and on Android through
[Termux](https://termux.dev/) — see [Termux (Android)](#termux-android)
for the step-by-step install.

## Apps: Windows exe and Android apk

Two ways to run it, same engine either way:

- **GUI** — a pure black app interface (Inter typeface and Lucide icon images,
  big dark rounded cards, huge thin numerals) with a professional loading
  screen and the Astral app icon, plus
  Settings, Files, Logger, Updates and About Us tabs; Code / Link / File input, a browsable
  Outputs list with search/sort/export-all, reconstructed source with line
  numbers, copy/save/share, run history with one-tap re-run, live stats
  (runs, success rate, sizes), keyboard shortcuts (Ctrl+Enter to log,
  Ctrl+1..5 tabs, Ctrl+K search) and an optional light theme.
- **CLI** — the terminal tool documented below.

**Download the programs:**
[Windows GUI exe](https://github.com/z-7z/Astral-Logger/releases) ·
[Windows CLI exe](https://github.com/z-7z/Astral-Logger/releases) ·
[Android APK](https://github.com/z-7z/Astral-Logger/releases) ·
[All releases](https://github.com/z-7z/Astral-Logger/releases) ·
[downloads/](downloads/README.md)

Downloads are built by GitHub Actions on every push to `main` and
attached to releases on version tags. The workflow lives in
`apps/ci/build-apps.yml` — copy it to `.github/workflows/build-apps.yml`
to enable it (the automation that pushes this repo has no workflows
permission, so it cannot place the file there itself):

- `AstralLogger-GUI.exe` — Windows, double-click opens the GUI in your
  browser (local page on 127.0.0.1, nothing leaves the machine except a
  link you ask it to fetch). Passing a file/link/`--cli` runs the CLI.
- `AstralLogger-CLI.exe` — Windows terminal build:
  `AstralLogger-CLI.exe --link https://pastefy.app/xxxx` or drag a script
  onto it. Results save to `Outputs/<name>.lua`.
- `AstralLogger.apk` — Android (arm64) GUI app. It bundles Node (the
  Termux LTS build) and the engine, so no Termux install is needed;
  results save inside the app and can be exported to Downloads. The APK
  is debug-signed for direct installation.

Isolation honesty: Linux uses the fail-closed bubblewrap sandbox.
Windows and Android have no bubblewrap, so they use the disposable-child
+ Node permission model + network guard boundary (the same one Termux
uses), which the CLI labels as weaker on every run.

Build them yourself:

```sh
npm install
npm run build:windows   # dist/AstralLogger-GUI.exe + dist/AstralLogger-CLI.exe
npm run build:android   # dist/AstralLogger.apk (needs JDK 17 + Android SDK)
npm run gui             # GUI from a checkout, any desktop
```

## How it works

- `Env/luau-runtime.luau` is the simulated environment: Roblox services,
  instances, datatypes, enums, signals, GUI objects, and executor APIs
  (`getgenv`, `hookfunction`, `getrawmetatable`, `setreadonly`, namecall
  handling, filesystem/crypt/websocket surfaces, and more), modelled to
  answer the way a real client answers — including the checks anti-tamper
  code probes.
- `Env/luau-dumper.js` drives the runtime, instruments closures, replays
  registered callbacks and events in isolated rounds, repairs recoverable
  runtime errors, and reconstructs source from the trace
  (`Env/trace-reconstruct.js`) with semantic names instead of register noise.
- `Core/src/dumper.js` is the bounded runner used by both the CLI and
  the Astral Discord bot. On Linux, execution happens in a disposable child
  process inside a fail-closed bubblewrap sandbox: no network, cleared
  environment, private `/proc`, fresh `/tmp`, hard timeout. If isolation
  cannot start, the run is refused — there is no unsandboxed retry.
- On Termux, where bubblewrap cannot exist, execution happens in a
  disposable child process under Node's permission model plus a network
  guard instead (see [Isolation and safety](#isolation-and-safety)).
- Credentials that reach the trace are scrubbed from the output
  (`Env/credential-scrub.js`, `Core/src/credential-scrub.js`).
- `Env/Kolenv.lua` / `Env/ArenaEnv.lua` are the legacy standalone Lua
  loggers, kept for direct use with a plain Lua interpreter.

Output is honest: when only part of a script's behaviour could be observed,
the result is a labelled partial reconstruction, never presented as the
complete original source.

## Requirements

- Node.js >= 22
- Linux with `bubblewrap` (`bwrap`) installed for the Linux sandbox path,
  **or** Termux on Android (no bubblewrap needed there)
- npm dependencies: `luau-web`, `wasmoon` (see `package.json`)

## Termux (Android)

Copy-paste install, step by step:

```sh
pkg update
pkg install nodejs-lts git
git clone https://github.com/z-7z/Astral-Logger.git
cd Astral-Logger
npm install
```

Check it works:

```sh
node Env/run.js --help
node Env/run.js --code 'print("Hello")'
```

Termux is detected automatically (`TERMUX_VERSION` / `PREFIX`), so no extra
flag is needed. `--termux` forces Termux isolation on any host, and
`--no-termux` forces the Linux bubblewrap sandbox.

### Logging a script on Termux

```sh
# A file: result saved automatically to Outputs/script.lua
node Env/run.js script.lua

# A file, reconstructed source written to out.luau
node Env/run.js script.lua out.luau

# A public https link (fetched safely, then logged the same way)
node Env/run.js --url https://example.com/script.lua out.luau
node Env/run.js --link https://example.com/script.lua

# A file can also be named explicitly
node Env/run.js --file script.lua

# Source text directly
node Env/run.js --code 'print("Hello")'

# From stdin
cat script.lua | node Env/run.js -
cat script.lua | node Env/run.js - out.luau

# Simulate a specific executor identity, explore callbacks/events
node Env/run.js script.lua out.luau --executor Delta --explore

# Legacy backend
node Env/run.js script.lua out.luau --legacy
```

`--url` (alias `--link`) accepts public `https://` links only: private/internal addresses
are refused (SSRF guard, redirects re-checked the same way), the download
is capped at 4 MiB and 15 seconds, and the fetched script still runs
inside the same isolation with no network. A file (`--file` or positional), `--url`/`--link`, `--code` and
stdin are interchangeable inputs. By default the reconstructed source
is saved automatically under `Outputs/` in the current directory --
`Outputs/<input-name>.lua` for a file or link, and a slug of the code
for `--code`/stdin, so `print("Hello")` saves `Outputs/printhello.lua`.
The optional second argument (or `--output`) overrides that path, and
`--stdout` prints the source instead of saving it. On a real terminal
the screen is cleared first (`clear`) so only the tool's interface
stays visible; `--no-clear` keeps the scrollback.

The interface adapts to your screen width: on a narrow Termux portrait
display the banner scales down and every status/help line wraps to fit,
instead of breaking mid-word. Rotate the phone or shrink the Termux font
for the full-size banner.

The banner and status lines go to stderr. To pipe the source instead
of saving it under `Outputs/`:

```sh
node Env/run.js script.lua --stdout > out.luau
```

### Termux troubleshooting

- **`node: command not found`** — Node is not installed yet:
  `pkg install nodejs-lts`, then reopen Termux.
- **`Cannot find module 'luau-web'`** (or `wasmoon`) — dependencies are not
  installed; run `npm install` inside the `Astral-Logger` folder.
- **`input file not found`** — check the path; `ls` shows the current
  folder. Scripts in shared storage need `termux-setup-storage` once, then
  they live under `~/storage/shared/`.
- **Slow or timed out on a big script** — a phone CPU is slower than a
  server. Raise the limit: `node Env/run.js script.lua out.luau --timeout 120`.
- **The run was refused with a sandbox error** — Termux isolation needs a
  Node build with the permission model. Update Node
  (`pkg upgrade nodejs-lts`) and try again; the logger refuses rather than
  running a script without isolation.
- **Weird characters instead of the banner** — the banner is plain ASCII;
  if it still looks broken, your Termux font is the issue. `--no-banner`
  or `--quiet` hides it. Colour is greyscale only and turns off with
  `NO_COLOR=1 node Env/run.js script.lua`.

## Usage (Linux)

```sh
npm install
node Env/run.js <input.lua> [output.luau] [--luau|--legacy] \
  [--explore|--explore-callbacks] [--trace] [--compat] \
  [--profile name] [--scheduler deterministic] [--executor Name]
```

Examples:

```sh
# Log a script and write the reconstructed source
node Env/run.js script.lua out.luau

# Links, source text and stdin work the same as on Termux
node Env/run.js --url https://example.com/script.lua out.luau
node Env/run.js --link https://example.com/script.lua
node Env/run.js --file script.lua
node Env/run.js --code 'print("Hello")'
cat script.lua | node Env/run.js - out.luau

# Simulate a specific executor identity
node Env/run.js script.lua out.luau --executor Delta

# Explore registered callbacks/events in isolated rounds
node Env/run.js script.lua out.luau --explore

# Legacy standalone logger with plain Lua
lua Env/compat.lua Env/Kolenv.lua script.lua out.luau
```

Run `node Env/run.js --help` for the full option list, and
`node Env/run.js --version` for the version.

## Isolation and safety

**Linux (default):** bubblewrap, fail-closed. The sample runs in a
disposable child with no network, a cleared environment, a private `/proc`,
a fresh `/tmp`, read-only engine directories, memory caps and a hard
timeout that kills the whole process group. If bubblewrap is unavailable,
the run is refused — there is no unsandboxed fallback.

**Termux (`--termux`, auto-detected):** bubblewrap cannot run on Android,
so the boundary is different, and it is **weaker than bubblewrap**:

- a disposable child process in its own process group, killed as a group
  at the timeout;
- a cleared environment (`PATH`/`LANG` only — no host variables or tokens);
- Node's permission model: filesystem reads only inside the engine
  directories (`Env/`, `Core/src/` for the legacy child, and
  `node_modules`); no writes, no child processes, no native addons, no
  WASI, no inspector;
- a preloaded network guard (`Env/termux-guard.js`): `net`, `dns`, `http`,
  `https`, `http2`, `dgram`, `tls`, `fetch` and `WebSocket` throw instead
  of connecting, and worker threads cannot drop the permission flags;
- the same V8 heap / WASM memory caps as the Linux path;
- LuaJIT samples are not executed natively in Termux mode (a native binary
  cannot be confined by the permission model) — they return a labelled
  partial saying nothing was executed.

What Termux mode does **not** give you: kernel namespaces, a private
`/proc`, or a separate user. The child runs as the same Termux app user.
**Only log scripts you accept running on your own device.** The CLI prints
this warning on every Termux run. If a script is truly untrusted, log it on
Linux with bubblewrap instead.

Outside Termux nothing is weakened: without `--termux` (and without a real
Termux environment) the bubblewrap path is used exactly as before, and a
sample can never select its own isolation mode.

## Layout

- `Env/` — the logger itself: runtime, dumper, worker/child runners,
  executor profiles, API data, corpus samples, and the EnvLogger test script.
  `Env/run.js` is the CLI; `Env/url-input.js` is the guarded `--url`
  fetch; `Env/termux-isolation.js` and
  `Env/termux-guard.js` are the Termux boundary.
- `Core/src/` — the bounded runner (`dumper.js`), sandbox
  (`sandbox.js`), legacy child (`dumper-child.js`), and credential
  scrubbing shared with the Astral bot.
- `Core/test/` — runner, sandbox, corpus, credential-scrub, and
  Termux/CLI tests.

## Tests

```sh
npm test
```

`Env/env-logger-test/Astral-EnvLogger-Test.lua` is the environment test
script used to measure fidelity against a real client.

## Rights

Strict rights apply — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
Removing or altering any copyright notice, attribution, or credit is
prohibited and will be pursued, including through GitHub DMCA takedown
requests.

Community: [discord.gg/astrl](https://discord.gg/astrl)
