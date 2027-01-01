'use strict';

// Disposable legacy-dumper child. dumpPrimary forks this file inside the
// isolation boundary (bubblewrap on Linux, Node permission model +
// network guard in Termux mode) so a synchronous infinite WASM loop can
// be killed as a process group at the wall-clock deadline instead of
// wedging the host. It runs exactly one job from IPC and exits.
//
// termuxChild is set here, inside the isolated process, never accepted
// from the IPC payload: dumpEnvironmentInProcess refuses the legacy
// backend in Termux mode unless this marker proves the code is already
// running inside the isolated child rather than the host process.

const { dumpEnvironmentInProcess } = require('./dumper');

let started = false;

function send(message) {
  if (process.connected) process.send(message, () => process.exit(0));
  else process.exit(1);
}

process.once('message', async (data) => {
  if (started || !data || typeof data.source !== 'string') return process.exit(2);
  started = true;
  const options = { ...(data.options || {}) };
  delete options.termuxChild;
  if (options.termux === true) options.termuxChild = true;
  options.onStage = (stage) => {
    if (process.connected) {
      try { process.send({ progress: true, stage }); } catch { /* parent may be closing */ }
    }
  };
  try {
    const result = await dumpEnvironmentInProcess(data.source, options);
    send({ ok: true, result });
  } catch (error) {
    send({
      ok: false,
      code: error && error.code ? error.code : 'DUMPER_LUAU_FAILED',
      message: error && error.message ? String(error.message) : 'Dumper worker failed.',
    });
  }
});

process.on('disconnect', () => process.exit(1));
