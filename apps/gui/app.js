'use strict';
/* Astral Logger GUI logic. Talks to the local GUI server on Windows
   (fetch + per-launch token) or to the Android bridge in the APK.
   The engine is the same CLI either way; this file is only the face. */
var mode = 'code', fileData = null, lastResult = null;
var callbacks = {}, callbackSeq = 0;

function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function kb(n) { return Math.max(0.1, Math.round(n / 102.4) / 10) + ' KB'; }
function setStatus(t, e) {
  var el = $('status');
  el.textContent = t;
  el.className = 'status' + (e ? ' err' : '');
}
function icon(name) { return '<img class="ic" src="icons/' + name + '.svg" alt="">'; }

/* ---- tabs: sliding glass thumb ---- */
var tabButtons = Array.prototype.slice.call(document.querySelectorAll('#tabBar button'));
function moveTabThumb() {
  var idx = tabButtons.findIndex(function (b) { return b.classList.contains('active'); });
  document.querySelector('#tabBar .thumb').style.transform =
    'translateX(' + Math.max(0, idx) * 100 + '%)';
}
tabButtons.forEach(function (b) {
  b.addEventListener('click', function () {
    tabButtons.forEach(function (x) { x.classList.toggle('active', x === b); });
    document.querySelectorAll('.pane').forEach(function (p) {
      p.classList.toggle('active', p.id === 'pane-' + b.dataset.tab);
    });
    moveTabThumb();
    if (b.dataset.tab === 'files') loadFiles();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
});
window.addEventListener('resize', moveTabThumb);

/* ---- input modes: sliding segmented thumb ---- */
var segButtons = Array.prototype.slice.call(document.querySelectorAll('#modeSeg button'));
segButtons.forEach(function (b, idx) {
  b.addEventListener('click', function () {
    mode = b.dataset.mode;
    segButtons.forEach(function (x) { x.classList.toggle('active', x === b); });
    document.querySelector('#modeSeg .thumb').style.transform = 'translateX(' + idx * 100 + '%)';
    ['code', 'link', 'file'].forEach(function (m) {
      $('in-' + m).classList.toggle('hidden', m !== mode);
    });
  });
});

/* ---- settings ---- */
var settings = { executor: '', timeout: 45, explore: false, exploreCallbacks: false };
try { Object.assign(settings, JSON.parse(localStorage.getItem('astral-settings') || '{}')); } catch (e) { /* fresh device */ }
function saveSettings() {
  try { localStorage.setItem('astral-settings', JSON.stringify(settings)); } catch (e) { /* private mode */ }
}
$('setExecutor').value = settings.executor || '';
$('setTimeout').value = settings.timeout || 45;
$('setExplore').checked = !!settings.explore;
$('setExploreCb').checked = !!settings.exploreCallbacks;
$('setExecutor').addEventListener('change', function () { settings.executor = this.value; saveSettings(); });
$('setTimeout').addEventListener('change', function () {
  settings.timeout = Math.min(120, Math.max(5, +this.value || 45));
  this.value = settings.timeout; saveSettings();
});
$('setExplore').addEventListener('change', function () { settings.explore = this.checked; saveSettings(); });
$('setExploreCb').addEventListener('change', function () { settings.exploreCallbacks = this.checked; saveSettings(); });

/* ---- file pick ---- */
$('pickFile').addEventListener('click', function () {
  if (window.AstralAndroid && window.AstralAndroid.pickFile) window.AstralAndroid.pickFile();
  else $('fileInput').click();
});
$('fileInput').addEventListener('change', function (ev) {
  var f = ev.target.files && ev.target.files[0];
  if (!f) return;
  f.text().then(function (c) {
    fileData = { name: f.name, content: c };
    $('fileName').textContent = f.name + ' (' + kb(c.length) + ')';
  });
});
window.__astralFilePicked = function (name, content) {
  fileData = { name: name, content: content };
  $('fileName').textContent = name;
};

/* ---- bridge: local server (Windows) or Android ---- */
function token() { return new URLSearchParams(location.search).get('t') || ''; }
function api(path, opts) {
  opts = opts || {};
  opts.headers = Object.assign({ 'X-Astral-Token': token() }, opts.headers || {});
  return fetch(path, opts).then(function (r) { return r.json(); });
}
function androidCall(method, arg) {
  return new Promise(function (resolve) {
    var id = ++callbackSeq;
    callbacks[id] = resolve;
    if (arg === undefined) window.AstralAndroid[method](id);
    else window.AstralAndroid[method](arg, id);
  });
}
window.__astralCallback = function (id, json) {
  var r = callbacks[id];
  delete callbacks[id];
  if (r) { try { r(JSON.parse(json)); } catch (e) { r({ ok: false, error: String(e) }); } }
};

/* ---- run ---- */
function collectInput() {
  var p = { settings: settings };
  if (mode === 'code') {
    var c = $('codeInput').value;
    if (!c.trim()) throw new Error('Paste a script first.');
    p.mode = 'code'; p.code = c;
  } else if (mode === 'link') {
    var l = $('linkInput').value.trim();
    if (!/^https:\/\//i.test(l)) throw new Error('Enter an https link.');
    p.mode = 'link'; p.url = l;
  } else {
    if (!fileData) throw new Error('Choose a file first.');
    p.mode = 'file'; p.name = fileData.name; p.content = fileData.content;
  }
  return p;
}
function showOutput(name, source, savedTo) {
  lastResult = { name: name, source: source };
  $('outName').textContent = name;
  var lines = source.split('\n').length;
  $('outMeta').textContent = kb(source.length) + ' · ' + lines + ' lines'
    + (savedTo ? ' · saved to ' + savedTo : '');
  $('codeBox').innerHTML = '<table>' + source.replace(/\n$/, '').split('\n').map(function (line, i) {
    return '<tr><td class="ln">' + (i + 1) + '</td><td>' + esc(line || ' ') + '</td></tr>';
  }).join('') + '</table>';
  $('copyBtn').disabled = false;
  $('saveBtn').disabled = false;
}
$('runBtn').addEventListener('click', function () {
  var payload;
  try { payload = collectInput(); } catch (e) { setStatus(e.message, true); return; }
  var btn = $('runBtn');
  btn.disabled = true;
  btn.querySelector('span').textContent = 'Logging…';
  setStatus('Executing in the simulated environment…');
  var run = (window.AstralAndroid && window.AstralAndroid.run)
    ? androidCall('run', JSON.stringify(payload))
    : api('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  run.then(function (res) {
    btn.disabled = false;
    btn.querySelector('span').textContent = 'Log script';
    if (res && res.log) { $('runLog').textContent = res.log; $('logBox').classList.remove('hidden'); }
    if (!res || !res.ok) {
      setStatus('Failed: ' + ((res && res.error) || 'unknown error'), true);
      return;
    }
    showOutput(res.name || 'output.lua', res.source || '', res.savedTo);
    setStatus('Done. Source reconstructed.');
    loadFiles(true);
    $('outCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }).catch(function (e) {
    btn.disabled = false;
    btn.querySelector('span').textContent = 'Log script';
    setStatus('Failed: ' + e.message, true);
  });
});
$('copyBtn').addEventListener('click', function () {
  if (!lastResult) return;
  if (window.AstralAndroid && window.AstralAndroid.copy) {
    window.AstralAndroid.copy(lastResult.source);
    setStatus('Copied.');
    return;
  }
  navigator.clipboard.writeText(lastResult.source).then(function () { setStatus('Copied.'); });
});
$('saveBtn').addEventListener('click', function () {
  if (!lastResult) return;
  if (window.AstralAndroid && window.AstralAndroid.save) {
    window.AstralAndroid.save(lastResult.name, lastResult.source);
    setStatus('Saved to Downloads/' + lastResult.name);
    return;
  }
  var a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lastResult.source], { type: 'text/plain' }));
  a.download = lastResult.name;
  a.click();
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
});

/* ---- files / outputs ---- */
function renderFiles(files) {
  var box = $('filesList');
  $('statOutputs').textContent = (files ? files.length : 0)
    + ' output' + (files && files.length === 1 ? '' : 's');
  if (!files || !files.length) {
    box.innerHTML = '<div class="empty">' + icon('files')
      + '<br>No outputs yet.<br>Log a script and it will show up here.</div>';
    return;
  }
  box.innerHTML = files.map(function (f) {
    return '<div class="file-row" data-name="' + esc(f.name) + '">'
      + '<div class="file-ic">' + icon('filecode-teal') + '</div>'
      + '<div class="grow"><div class="out-name">' + esc(f.name) + '</div>'
      + '<div class="out-meta">' + kb(f.size || 0)
      + (f.modified ? ' · ' + new Date(f.modified).toLocaleString() : '') + '</div></div>'
      + '<button class="iconbtn" data-del="' + esc(f.name) + '" title="Delete">'
      + icon('trash-red') + '</button></div>';
  }).join('');
  box.querySelectorAll('.file-row').forEach(function (row) {
    row.addEventListener('click', function (ev) {
      if (ev.target.closest && ev.target.closest('[data-del]')) return;
      openOutput(row.dataset.name);
    });
  });
  box.querySelectorAll('[data-del]').forEach(function (b) {
    b.addEventListener('click', function () { deleteOutput(b.dataset.del); });
  });
}
function loadFiles(quiet) {
  var done = function (r) { renderFiles(r && r.files); };
  if (window.AstralAndroid && window.AstralAndroid.listOutputs) {
    androidCall('listOutputs').then(done);
  } else {
    api('/api/outputs').then(done).catch(function () { if (!quiet) renderFiles([]); });
  }
}
function openOutput(name) {
  var done = function (r) {
    if (r && r.ok) {
      showOutput(r.name, r.source, 'Outputs/' + r.name);
      document.querySelector('[data-tab="logger"]').click();
      setTimeout(function () { $('outCard').scrollIntoView({ behavior: 'smooth' }); }, 60);
    }
  };
  if (window.AstralAndroid && window.AstralAndroid.readOutput) androidCall('readOutput', name).then(done);
  else api('/api/output?name=' + encodeURIComponent(name)).then(done);
}
function deleteOutput(name) {
  var done = function () { loadFiles(); };
  if (window.AstralAndroid && window.AstralAndroid.deleteOutput) {
    androidCall('deleteOutput', name).then(done);
  } else {
    api('/api/output?name=' + encodeURIComponent(name), { method: 'DELETE' }).then(done);
  }
}
$('refreshFiles').addEventListener('click', function () { loadFiles(); });

/* ---- updates ---- */
$('checkUpdate').addEventListener('click', function () {
  var el = $('updateStatus');
  el.textContent = 'Checking GitHub…';
  fetch('https://api.github.com/repos/z-7z/Astral-Logger/releases/latest')
    .then(function (r) { if (!r.ok) throw new Error('no release yet'); return r.json(); })
    .then(function (r) {
      el.innerHTML = 'Latest release: <b>' + esc(r.tag_name || '') + '</b> — '
        + '<a style="color:#fff" href="' + esc(r.html_url || '#')
        + '" target="_blank" rel="noopener">open</a>';
    })
    .catch(function () {
      el.innerHTML = 'No published release found. Latest code: '
        + '<a style="color:#fff" href="https://github.com/z-7z/Astral-Logger" '
        + 'target="_blank" rel="noopener">github.com/z-7z/Astral-Logger</a>';
    });
});

/* ---- boot + loading screen ---- */
moveTabThumb();
loadFiles(true);
(function splash() {
  var el = $('splash'), fill = $('splashFill'), status = $('splashStatus');
  if (!el) return;
  var steps = [[38, 'Loading Luau environment…'], [68, 'Preparing sandbox…'],
               [92, 'Loading your outputs…'], [100, 'Ready']];
  steps.forEach(function (step, i) {
    setTimeout(function () {
      fill.style.width = step[0] + '%';
      status.textContent = step[1];
    }, 260 * (i + 1));
  });
  setTimeout(function () { el.classList.add('done'); }, 260 * steps.length + 320);
  setTimeout(function () { el.remove(); }, 260 * steps.length + 900);
})();
