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
- `DiscordBot/src/dumper.js` is the bounded runner used by both the CLI and
  the Astral Discord bot. Execution happens in a disposable child process
  inside a fail-closed bubblewrap sandbox on Linux: no network, cleared
  environment, private `/proc`, fresh `/tmp`, hard timeout. If isolation
  cannot start, the run is refused — there is no unsandboxed retry.
- Credentials that reach the trace are scrubbed from the output
  (`Env/credential-scrub.js`, `DiscordBot/src/credential-scrub.js`).
- `Env/Kolenv.lua` / `Env/ArenaEnv.lua` are the legacy standalone Lua
  loggers, kept for direct use with a plain Lua interpreter.

Output is honest: when only part of a script's behaviour could be observed,
the result is a labelled partial reconstruction, never presented as the
complete original source.

## Requirements

- Node.js >= 22
- Linux with `bubblewrap` (`bwrap`) installed for the Luau sandbox path
- npm dependencies: `luau-web`, `wasmoon` (see `package.json`)

## Usage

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

# Simulate a specific executor identity
node Env/run.js script.lua out.luau --executor Delta

# Explore registered callbacks/events in isolated rounds
node Env/run.js script.lua out.luau --explore

# Legacy standalone logger with plain Lua
lua Env/compat.lua Env/Kolenv.lua script.lua out.luau
```

## Layout

- `Env/` — the logger itself: runtime, dumper, worker/child runners,
  executor profiles, API data, corpus samples, and the EnvLogger test script.
- `DiscordBot/src/` — the bounded runner (`dumper.js`), sandbox
  (`sandbox.js`), and credential scrubbing shared with the Astral bot.
- `DiscordBot/test/` — runner, sandbox, corpus, and credential-scrub tests.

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
