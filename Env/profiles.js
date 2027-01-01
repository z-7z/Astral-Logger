'use strict';
const fs = require('node:fs');
const path = require('node:path');

const PROFILE_FILE = path.join(__dirname, 'profiles.json');
const profiles = JSON.parse(fs.readFileSync(PROFILE_FILE, 'utf8')).profiles;

function loadProfile(name = 'default') {
  if (typeof name !== 'string' || !Object.hasOwn(profiles, name)) {
    throw Object.assign(new Error(`Unknown Arena Env profile: ${String(name)}`), {code: 'DUMPER_OPTION_INVALID'});
  }
  const profile = profiles[name];
  // The virtual clock starts at real wall time: a fixed 2023 epoch made
  // tick()/os.time()/DateTime.now() mutually consistent but years stale,
  // so expiry/date anti-tamper branches took paths no client takes.
  // The profile epoch stays only as a floor/fallback.
  const epoch = Math.max(profile.epoch || 0, Math.floor(Date.now() / 1000));
  return Object.freeze({name, playerCount: profile.playerCount, scheduler: profile.scheduler,
    clockStep: profile.clockStep, epoch, description: profile.description});
}

module.exports = {PROFILE_FILE, loadProfile};
