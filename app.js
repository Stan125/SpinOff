// ─── Service Worker ───────────────────────────────────────────────────────────
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(function(e) { console.log('SW:', e); });
}

// ─── Config ───────────────────────────────────────────────────────────────────
const APP_KEY      = '1ko2h058qpnvrn1';
const REDIRECT_URI = new URL('auth.html', window.location.href).href;
const DBX_ROOT     = '';
const DBX_API      = 'https://api.dropboxapi.com/2';
const DBX_CONTENT  = 'https://content.dropboxapi.com/2';

// ─── Auth ─────────────────────────────────────────────────────────────────────
function startDropboxAuth() {
  const url = 'https://www.dropbox.com/oauth2/authorize'
    + '?client_id=' + APP_KEY
    + '&response_type=token'
    + '&redirect_uri=' + encodeURIComponent(REDIRECT_URI);
  window.location.href = url;
}

function logout() {
  localStorage.removeItem('dbx_token');
  window.location.href = 'index.html';
}

async function forceUpdate() {
  if ('caches' in window) {
    var keys = await caches.keys();
    await Promise.all(keys.map(function(k) { return caches.delete(k); }));
  }
  if ('serviceWorker' in navigator) {
    var regs = await navigator.serviceWorker.getRegistrations();
    await Promise.all(regs.map(function(r) { return r.unregister(); }));
  }
  window.location.reload(true);
}

function getToken() {
  return localStorage.getItem('dbx_token');
}

// ─── Dropbox API helpers ───────────────────────────────────────────────────────
// HTTP headers must be ASCII — escape any non-ASCII chars in path JSON
function dropboxArg(obj) {
  return JSON.stringify(obj).replace(/[^\x00-\x7F]/g, function(c) {
    return '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4);
  });
}

async function dbxPost(endpoint, body) {
  const res = await fetch(DBX_API + endpoint, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + getToken(),
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error('Dropbox API error ' + res.status + ': ' + err);
  }
  return res.json();
}

async function dbxDownloadText(path) {
  const res = await fetch(DBX_CONTENT + '/files/download', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + getToken(),
      'Dropbox-API-Arg': dropboxArg({ path: path })
    }
  });
  if (!res.ok) throw new Error('Download failed for ' + path);
  return res.text();
}

async function dbxUploadText(path, text) {
  const res = await fetch(DBX_CONTENT + '/files/upload', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + getToken(),
      'Dropbox-API-Arg': dropboxArg({ path: path, mode: 'overwrite', mute: true }),
      'Content-Type': 'application/octet-stream'
    },
    body: text
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error('Upload failed ' + res.status + ': ' + err);
  }
  return res.json();
}

var MIME_MAP = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac',
                 wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac',
                 opus: 'audio/ogg; codecs=opus', webm: 'audio/webm' };

function mimeFromPath(path) {
  return MIME_MAP[path.split('.').pop().toLowerCase()] || 'audio/mpeg';
}

// ─── Shared classes (no sign-in) ──────────────────────────────────────────────
// A class opened from a share link (share.html, see share.js) has no Dropbox
// sign-in behind it: class.txt and the audio come from public Dropbox links
// listed in the class's share.json. Opened shares are remembered under
// SHARES_KEY, keyed by a stand-in folder path ('/~shared-<id>/<class folder>')
// that is used like a Dropbox folder path everywhere else (current_class,
// IndexedDB keys, audioPath = folderPath + '/' + file).
var SHARES_KEY = 'spinoff_shares';

function readShares() {
  var raw = null;
  try { raw = localStorage.getItem(SHARES_KEY); } catch (e) {}
  if (!raw) { try { raw = sessionStorage.getItem(SHARES_KEY); } catch (e) {} }
  try { return JSON.parse(raw) || {}; } catch (e) { return {}; }
}

// Also kept in sessionStorage so a share still opens when localStorage is
// unavailable (e.g. some private-browsing modes).
function writeShares(shares) {
  var raw = JSON.stringify(shares);
  try { localStorage.setItem(SHARES_KEY, raw); } catch (e) {}
  try { sessionStorage.setItem(SHARES_KEY, raw); } catch (e) {}
}

function getSharedClass(folderPath) {
  return folderPath ? (readShares()[folderPath] || null) : null;
}

// For an audio path inside a shared class: { url } (url undefined if the file
// isn't in the share). For any other path: null.
function sharedAudioSource(audioPath) {
  var shares = readShares();
  for (var fp in shares) {
    if (audioPath.indexOf(fp + '/') === 0) {
      return { url: shares[fp].files[audioPath.slice(fp.length + 1).toLowerCase()] };
    }
  }
  return null;
}

async function fetchPublic(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error('Shared file unavailable (' + res.status + ') — the share may have been stopped');
  return res;
}

async function fetchShareManifest(url) {
  var m;
  try { m = JSON.parse(await (await fetchPublic(url)).text()); } catch (e) {
    if (e instanceof SyntaxError) throw new Error('This is not a SpinOff share link');
    throw e;
  }
  if (!m || m.v !== 1 || typeof m.name !== 'string' || typeof m.classTxt !== 'string' ||
      !m.files || typeof m.files !== 'object') {
    throw new Error('This is not a SpinOff share link');
  }
  return { name: m.name, classTxt: m.classTxt, files: m.files };
}

// Re-read share.json so a re-share by the owner (e.g. after changing songs)
// reaches people who opened the class before.
async function refreshSharedClass(folderPath) {
  var sh = getSharedClass(folderPath);
  var m = await fetchShareManifest(sh.manifestUrl);
  var shares = readShares();
  shares[folderPath] = Object.assign({}, sh, { classTxt: m.classTxt, files: m.files });
  writeShares(shares);
  return shares[folderPath];
}

// class.txt of a class — from the signed-in Dropbox, or from the public link
// for a shared class.
async function loadClassTxt(folderPath) {
  var sh = getSharedClass(folderPath);
  if (!sh) return dbxDownloadText(folderPath + '/class.txt');
  try { sh = await refreshSharedClass(folderPath); }
  catch (e) { console.log('share.json refresh skipped:', e.message); }
  return (await fetchPublic(sh.classTxt)).text();
}

// Download audio (Dropbox, or public link for a shared class), persist to
// IndexedDB, return { arrayBuffer, mime }
async function downloadAudio(path) {
  var res;
  var shared = sharedAudioSource(path);
  if (shared) {
    if (!shared.url) throw new Error('Not part of the share: ' + path.split('/').pop());
    res = await fetchPublic(shared.url);
  } else {
    res = await fetch(DBX_CONTENT + '/files/download', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + getToken(),
        'Dropbox-API-Arg': dropboxArg({ path: path })
      }
    });
    if (!res.ok) throw new Error('Audio download failed for ' + path);
  }
  var arrayBuf = await res.arrayBuffer();
  var mime = mimeFromPath(path);
  // Persist to IndexedDB so this class works offline next time
  idbPut('audio', { path: path, buffer: arrayBuf, mime: mime })
    .catch(function(e) { console.warn('IDB audio save failed:', e); });
  return { arrayBuffer: arrayBuf, mime: mime };
}

// ─── IndexedDB helpers ────────────────────────────────────────────────────────
var IDB_NAME    = 'spinoff-db';
var IDB_VERSION = 1;

function idbOpen() {
  return new Promise(function(resolve, reject) {
    var req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = function(e) {
      var db = e.target.result;
      if (!db.objectStoreNames.contains('classes'))
        db.createObjectStore('classes', { keyPath: 'folderPath' });
      if (!db.objectStoreNames.contains('audio'))
        db.createObjectStore('audio', { keyPath: 'path' });
    };
    req.onsuccess = function(e) { resolve(e.target.result); };
    req.onerror   = function(e) { reject(e.target.error); };
  });
}

function idbGet(store, key) {
  return idbOpen().then(function(db) {
    return new Promise(function(resolve, reject) {
      var req = db.transaction(store, 'readonly').objectStore(store).get(key);
      req.onsuccess = function() { resolve(req.result); };
      req.onerror   = function() { reject(req.error); };
    });
  });
}

function idbPut(store, value) {
  return idbOpen().then(function(db) {
    return new Promise(function(resolve, reject) {
      var req = db.transaction(store, 'readwrite').objectStore(store).put(value);
      req.onsuccess = function() { resolve(); };
      req.onerror   = function() { reject(req.error); };
    });
  });
}

function idbDelete(store, key) {
  return idbOpen().then(function(db) {
    return new Promise(function(resolve, reject) {
      var req = db.transaction(store, 'readwrite').objectStore(store).delete(key);
      req.onsuccess = function() { resolve(); };
      req.onerror   = function() { reject(req.error); };
    });
  });
}

function idbGetAllKeys(store) {
  return idbOpen().then(function(db) {
    return new Promise(function(resolve, reject) {
      var req = db.transaction(store, 'readonly').objectStore(store).getAllKeys();
      req.onsuccess = function() { resolve(req.result); };
      req.onerror   = function() { reject(req.error); };
    });
  });
}

// ─── Screen routing ───────────────────────────────────────────────────────────
function showScreen(id) {
  document.querySelectorAll('.screen').forEach(function(s) { s.classList.add('hidden'); });
  var el = document.getElementById(id);
  if (el) el.classList.remove('hidden');
}

async function clearClassCache() {
  var folderPath = sessionStorage.getItem('current_class');
  if (!folderPath) return;
  var btn = document.getElementById('clear-cache-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Clearing…'; }
  await Promise.all(tracks.map(function(t) {
    if (!t.audioPath) return Promise.resolve();
    return idbDelete('audio', t.audioPath).catch(function() {});
  }));
  await idbDelete('classes', folderPath).catch(function() {});
  window.location.reload();
}

async function deleteClassCache(folderPath, cardEl) {
  var cached = await idbGet('classes', folderPath).catch(function() { return null; });
  if (cached && cached.tracks) {
    await Promise.all(cached.tracks.map(function(t) {
      if (!t.audioPath) return Promise.resolve();
      return idbDelete('audio', t.audioPath).catch(function() {});
    }));
  }
  await idbDelete('classes', folderPath).catch(function() {});
  if (cardEl) {
    var badge = cardEl.querySelector('.offline-badge');
    if (badge) badge.remove();
    var delBtn = cardEl.querySelector('.class-delete-btn');
    if (delBtn) delBtn.remove();
  }
}

// Music-only playback of the current class (listen.html) — works with the
// phone locked and reuses the audio this screen stored offline.
function listenToClass() {
  window.location.href = 'listen.html';
}

function goHome() {
  releaseWakeLock();
  stopSources();
  if (audioCtx) { audioCtx.close(); audioCtx = null; }
  blobUrls.forEach(function(u) { URL.revokeObjectURL(u); });
  window.location.href = 'index.html';
}

// ─── Class list ───────────────────────────────────────────────────────────────
async function loadClasses() {
  var list = document.getElementById('class-list');
  var cachedKeys = await idbGetAllKeys('classes').catch(function() { return []; });

  try {
    var data = await dbxPost('/files/list_folder', {
      path: DBX_ROOT,
      recursive: false,
      include_media_info: false,
      include_deleted: false,
      include_has_explicit_shared_members: false,
      include_mounted_folders: true
    });
    var folders = data.entries.filter(function(e) { return e['.tag'] === 'folder'; });
    if (folders.length === 0) {
      list.innerHTML = '<div class="empty-state">No classes found in Dropbox/Apps/SpinOffApp</div>';
      return;
    }
    list.innerHTML = '';
    folders.forEach(function(folder) {
      var isOffline = cachedKeys.indexOf(folder.path_lower) !== -1;
      var card = document.createElement('div');
      card.className = 'class-card';
      card.innerHTML =
        '<div class="class-card-info" style="flex:1;min-width:0">' +
          '<div class="class-card-name">' + formatFolderName(folder.name) +
            (isOffline ? '<span class="offline-badge">✓ offline</span>' : '') + '</div>' +
          '<div class="class-card-sub">' + folder.name + '</div>' +
        '</div>' +
        '<div class="class-card-arrow">›</div>';
      card.style.display = 'flex';
      card.style.alignItems = 'center';
      card.addEventListener('click', function() { openClass(folder.path_lower); });
      if (isOffline) {
        var delBtn = document.createElement('button');
        delBtn.className = 'class-delete-btn';
        delBtn.textContent = '✕';
        delBtn.title = 'Delete local cache';
        delBtn.addEventListener('click', function(e) {
          e.stopPropagation();
          deleteClassCache(folder.path_lower, card);
        });
        card.insertBefore(delBtn, card.querySelector('.class-card-arrow'));
      }
      list.appendChild(card);
    });
  } catch (e) {
    // Offline fallback — show whatever is cached in IDB
    if (cachedKeys.length === 0) {
      list.innerHTML = '<div class="empty-state error">No connection and no cached classes.</div>';
      return;
    }
    list.innerHTML = '';
    cachedKeys.forEach(function(folderPath) {
      var name = folderPath.split('/').pop();
      var card = document.createElement('div');
      card.className = 'class-card';
      card.style.display = 'flex';
      card.style.alignItems = 'center';
      card.innerHTML =
        '<div class="class-card-info" style="flex:1;min-width:0">' +
          '<div class="class-card-name">' + formatFolderName(name) +
            '<span class="offline-badge">✓ offline</span></div>' +
          '<div class="class-card-sub">' + name + '</div>' +
        '</div>' +
        '<div class="class-card-arrow">›</div>';
      card.addEventListener('click', function() { openClass(folderPath); });
      var delBtn = document.createElement('button');
      delBtn.className = 'class-delete-btn';
      delBtn.textContent = '✕';
      delBtn.title = 'Delete local cache';
      delBtn.addEventListener('click', function(e) {
        e.stopPropagation();
        deleteClassCache(folderPath, card);
      });
      card.insertBefore(delBtn, card.querySelector('.class-card-arrow'));
      list.appendChild(card);
    });
  }
}

function formatFolderName(name) {
  return name.replace(/-/g, ' ').replace(/\b\w/g, function(c) { return c.toUpperCase(); });
}

function openClass(folderPath) {
  sessionStorage.setItem('current_class', folderPath);
  window.location.href = 'class.html';
}

// ─── Class txt parser ─────────────────────────────────────────────────────────
function bpmToRpm(bpm) {
  var n = parseInt(bpm) || 0;
  return n > 0 ? (n < 110 ? n : Math.round(n / 2)) : 0;
}

function parseTxt(txt, folderPath) {
  var tracks = [];
  var sections = txt.split(/^##\s+/m).filter(function(s) { return s.trim(); });

  sections.forEach(function(section) {
    var lines = section.split('\n')
      .map(function(l) { return l.trim(); })
      .filter(function(l) { return l && !l.startsWith('#'); });
    if (lines.length === 0) return;

    var song, artist, type, bpm, ftpStr, resistance, filename;
    var cues = [];

    var pipeCount = (lines[0].match(/\|/g) || []).length;
    if (pipeCount >= 3) {
      // Legacy pipe format: Song | Artist | Type | BPM | FTP | Resistance | file
      var parts = lines[0].split('|').map(function(p) { return p.trim(); });
      song       = parts[0] || '?';
      artist     = parts[1] || '';
      type       = parts[2] || '';
      var rawBpm = (parts[3] || '').replace(/bpm\s*/i, '').trim();
      bpm        = rawBpm ? String(bpmToRpm(parseInt(rawBpm))) : '';
      ftpStr     = (parts[4] || '').replace(/ftp\s*/i, '').trim();
      resistance = parseInt((parts[5] || '0').replace(/r/i, '')) || 0;
      filename   = parts[6] || '';
      for (var i = 1; i < lines.length; i++) {
        var m = lines[i].match(/^(\d+):(\d{2})\s+(.+)$/);
        if (m) cues.push({ at: parseInt(m[1]) * 60 + parseInt(m[2]), text: m[3] });
      }
    } else {
      // New key:value format: first line is "Song | Artist", rest are "key: value" or cues
      var header = lines[0].split('|').map(function(p) { return p.trim(); });
      song = header[0] || '?';
      artist = header[1] || '';
      type = ''; bpm = ''; ftpStr = ''; resistance = 0; filename = '';
      for (var i = 1; i < lines.length; i++) {
        var kv = lines[i].match(/^([a-zA-Z]\w*):\s*(.*)$/);
        if (kv) {
          var key = kv[1].toLowerCase(), val = kv[2].trim();
          if      (key === 'type')       type = val;
          else if (key === 'rpm')        bpm  = val;
          else if (key === 'ftp')        ftpStr = val;
          else if (key === 'resistance') resistance = parseInt(val) || 0;
          else if (key === 'file')       filename = val;
          continue;
        }
        var cm = lines[i].match(/^(\d+):(\d{2})\s+(.+)$/);
        if (cm) cues.push({ at: parseInt(cm[1]) * 60 + parseInt(cm[2]), text: cm[3] });
      }
    }

    var ftps = ftpStr ? ftpStr.split(/[\/,]/).map(function(s) { return parseInt(s.trim()) || 0; }).filter(Boolean) : [];
    var ftp  = ftps.length > 0 ? String(ftps[0]) : '';
    var audioPath = filename ? folderPath + '/' + filename : null;
    tracks.push({ song: song, artist: artist, type: type, bpm: bpm, ftp: ftp, ftps: ftps,
                  resistance: resistance, audioPath: audioPath, cues: cues, blobUrl: null });
  });
  return tracks;
}

// ─── Runner state ─────────────────────────────────────────────────────────────
var tracks          = [];
var currentTrackIdx = 0;
var currentCueIdx   = -1;
var isPlaying       = false;
var blobUrls        = [];
var wakeLock        = null;
var trackOffsets    = [0];   // cumulative class seconds at the start of each track

// ─── Web Audio engine globals ─────────────────────────────────────────────────
var audioCtx            = null;
var audioBuffers        = [];    // decoded AudioBuffer per track index — only a window
                                 // (current + next) is kept, see ensureDecoded()
var decodePromises      = [];    // in-flight decode per track index
var playToken           = 0;     // bumped by stopSources(); stale async plays abort
var currentSource       = null;  // currently playing AudioBufferSourceNode
var nextSource          = null;  // pre-scheduled next AudioBufferSourceNode
var trackStartCtxTime   = 0;     // audioCtx.currentTime when track position 0 would be
var pausedTrackOffset   = 0;     // track position (seconds) when paused
var rafId               = null;
var nextTransitionTimer = null;
var lastDisplayedSecond = -1;  // used to tick all timer displays together

// ─── Wake lock ────────────────────────────────────────────────────────────────
async function requestWakeLock() {
  if ('wakeLock' in navigator) {
    try { wakeLock = await navigator.wakeLock.request('screen'); }
    catch (e) { console.log('Wake lock:', e.message); }
  }
}

function releaseWakeLock() {
  if (wakeLock) { wakeLock.release(); wakeLock = null; }
}

document.addEventListener('visibilitychange', function() {
  if (document.visibilityState === 'visible' && isPlaying) requestWakeLock();
});

// ─── Init runner ──────────────────────────────────────────────────────────────
async function initRunner(folderPath) {
  var title = formatFolderName(folderPath.split('/').pop());
  document.getElementById('class-title').textContent = title;
  document.getElementById('prep-title').textContent  = title;
  showScreen('prep-screen');

  // ── Try loading from IndexedDB cache first ──────────────────────────────────
  var cached = await idbGet('classes', folderPath).catch(function() { return null; });
  if (cached) {
    tracks = cached.tracks;
    renderPrepList();
    for (var ci = 0; ci < tracks.length; ci++) {
      if (tracks[ci].audioPath) {
        setPrepStatus(ci, 'loading');
        var audioRec = await idbGet('audio', tracks[ci].audioPath).catch(function() { return null; });
        if (audioRec) {
          // Keep the raw ArrayBuffer so startClass() can decode it directly on
          // the unlocked AudioContext — avoids the blob-URL fetch round-trip
          // that is unreliable on iOS Safari.
          tracks[ci].rawArrayBuffer = audioRec.buffer;
          tracks[ci].mime = audioRec.mime;
          setPrepStatus(ci, 'ok');
          // Fire-and-forget: probe duration so showClassInfo() can display total length
          ;(function(idx, buf, m) {
            probeAudioDuration(buf, m).then(function(d) { if (d > 0) tracks[idx].duration = d; });
          })(ci, audioRec.buffer, audioRec.mime);
        } else {
          setPrepStatus(ci, 'error');
        }
      } else {
        setPrepStatus(ci, 'none');
      }
    }

    // Re-download class.txt to refresh metadata (bpm/ftp/type/cues) — the
    // cached metadata may be stale if the file was saved by an older app
    // version that didn't parse all fields.  Audio stays from cache.
    try {
      var metaTxt = await loadClassTxt(folderPath);
      var freshMeta = parseTxt(metaTxt, folderPath);
      for (var mi = 0; mi < tracks.length && mi < freshMeta.length; mi++) {
        tracks[mi].bpm        = freshMeta[mi].bpm;
        tracks[mi].ftp        = freshMeta[mi].ftp;
        tracks[mi].ftps       = freshMeta[mi].ftps;
        tracks[mi].type       = freshMeta[mi].type;
        tracks[mi].resistance = freshMeta[mi].resistance;
        tracks[mi].cues       = freshMeta[mi].cues;
      }
      renderPrepList();
      var updatedMeta = tracks.map(function(t) {
        return { song: t.song, artist: t.artist, type: t.type, bpm: t.bpm, ftp: t.ftp,
                 ftps: t.ftps || [], resistance: t.resistance, audioPath: t.audioPath,
                 cues: t.cues, blobUrl: null };
      });
      idbPut('classes', { folderPath: folderPath, tracks: updatedMeta })
        .catch(function(e) { console.warn('IDB meta update failed:', e); });
    } catch (e) {
      console.log('Metadata refresh skipped (offline?):', e.message);
    }
  } else {
    // ── Download from Dropbox ─────────────────────────────────────────────────
    var txt;
    try {
      txt = await loadClassTxt(folderPath);
    } catch (e) {
      document.getElementById('prep-track-list').innerHTML =
        '<div class="empty-state error">Could not load class.txt<br>' + e.message + '</div>';
      return;
    }

    tracks = parseTxt(txt, folderPath);
    if (tracks.length === 0) {
      document.getElementById('prep-track-list').innerHTML =
        '<div class="empty-state error">No tracks found in class.txt</div>';
      return;
    }

    renderPrepList();

    for (var i = 0; i < tracks.length; i++) {
      if (tracks[i].audioPath) {
        setPrepStatus(i, 'loading');
        try {
          var dl = await downloadAudio(tracks[i].audioPath);
          tracks[i].rawArrayBuffer = dl.arrayBuffer;
          tracks[i].mime = dl.mime;
          setPrepStatus(i, 'ok');
          // Fire-and-forget: probe duration so showClassInfo() can display total length
          ;(function(idx, buf, m) {
            probeAudioDuration(buf, m).then(function(d) { if (d > 0) tracks[idx].duration = d; });
          })(i, dl.arrayBuffer, dl.mime);
        } catch (e) {
          setPrepStatus(i, 'error');
          console.error('Preload failed:', tracks[i].song, e);
        }
      } else {
        setPrepStatus(i, 'none');
      }
    }

    // Save class metadata to IDB (audio was already saved inside downloadAudio)
    var trackMeta = tracks.map(function(t) {
      return { song: t.song, artist: t.artist, type: t.type, bpm: t.bpm, ftp: t.ftp, ftps: t.ftps || [],
               resistance: t.resistance, audioPath: t.audioPath, cues: t.cues, blobUrl: null };
    });
    idbPut('classes', { folderPath: folderPath, tracks: trackMeta })
      .catch(function(e) { console.warn('IDB class save failed:', e); });
  }

  // Audio is decoded in startClass() after the AudioContext is unlocked by a
  // user gesture. Decoding here (on a suspended context) is unreliable on iOS.
  audioBuffers = new Array(tracks.length).fill(null);

  renderClassOverview();

  var startBtn = document.getElementById('start-btn');
  startBtn.disabled = false;
  startBtn.textContent = 'Start Class ▶';
}

// ─── Prep screen helpers ──────────────────────────────────────────────────────
function renderPrepList() {
  var list = document.getElementById('prep-track-list');
  list.innerHTML = '';
  tracks.forEach(function(track, i) {
    var meta = [];
    if (track.bpm) meta.push(track.bpm + ' RPM');
    if (track.ftp) meta.push(track.ftp + '% FTP');
    meta.push(track.cues.length + ' cue' + (track.cues.length !== 1 ? 's' : ''));

    var row = document.createElement('div');
    row.className = 'prep-track';
    row.innerHTML =
      '<div class="prep-status" id="prep-status-' + i + '">—</div>' +
      '<div class="prep-info">' +
        '<div class="prep-name">' + track.song +
          (track.artist ? '<span class="prep-artist"> — ' + track.artist + '</span>' : '') + '</div>' +
        '<div class="prep-meta">' + meta.join(' · ') + '</div>' +
      '</div>' +
      '<span class="type-tag">' + zoneLabel(track) + '</span>';
    list.appendChild(row);
  });
}

function setPrepStatus(i, status) {
  var el = document.getElementById('prep-status-' + i);
  if (!el) return;
  var labels = { loading: '⏳', ok: '✓', error: '✗', none: '—' };
  el.textContent = labels[status] || '?';
  el.className = 'prep-status prep-status-' + status;
}

// ─── iOS silent-switch bypass ──────────────────────────────────────────────────
// Playing through an <audio> element promotes the iOS audio session from the
// default "ambient" category (muted by the ringer/silent switch) to "playback"
// (ignores the switch), so Web Audio output is also unaffected.
function createSilentWavBlob(sampleRate) {
  var numSamples = sampleRate; // 1 second
  var dataSize   = numSamples * 2;
  var buf  = new ArrayBuffer(44 + dataSize);
  var view = new DataView(buf);
  function str(off, s) { for (var i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); }
  str(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true);
  str(8, 'WAVE');
  str(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  str(36, 'data'); view.setUint32(40, dataSize, true);
  // samples remain 0 (silence)
  return new Blob([buf], { type: 'audio/wav' });
}

// decodeAudioData wrapper using callbacks — works on all iOS Safari versions.
// The Promise-returning form of decodeAudioData is only guaranteed from iOS 14.1+;
// on older versions it returns undefined, so awaiting it gives undefined (not a buffer).
function decodeAudio(ctx, arrayBuffer) {
  return new Promise(function(resolve, reject) {
    ctx.decodeAudioData(arrayBuffer, resolve, function(e) {
      reject(e || new Error('decodeAudioData failed'));
    });
  });
}

// Probe audio duration via HTMLAudioElement — no AudioContext or user gesture
// needed. Creates a temporary Blob URL (copying the data) so the original
// ArrayBuffer remains intact for decodeAudioData later.
function probeAudioDuration(arrayBuffer, mime) {
  return new Promise(function(resolve) {
    try {
      var blob = new Blob([arrayBuffer], { type: mime || 'audio/mpeg' });
      var url  = URL.createObjectURL(blob);
      var el   = document.createElement('audio');
      el.preload = 'metadata';
      // Detach the source once done so iOS tears down the media player and
      // frees the blob copy — revoking the URL alone leaves the player alive.
      function release() { URL.revokeObjectURL(url); el.removeAttribute('src'); el.load(); }
      el.onloadedmetadata = function() { var d = el.duration; release(); resolve(isFinite(d) ? d : 0); };
      el.onerror          = function() { release(); resolve(0); };
      el.src = url;
    } catch (e) { resolve(0); }
  });
}

// ─── Start class (must be called from a user gesture) ─────────────────────────
async function startClass() {
  showScreen('runner-screen');

  // Create AudioContext inside the user gesture so iOS starts it in a resumable
  // state. Never reuse a context from initRunner — on iOS Safari, AudioBuffers
  // decoded on a suspended context are unreliable when played back.
  if (audioCtx) { try { audioCtx.close(); } catch (e) {} }
  // Force 48 kHz: on iOS, decodeAudioData of AAC into a 44.1 kHz context is
  // ~100x slower (27 s vs 0.3 s for a 5.5 min track, measured on iPhone).
  // Without this, the context inherits the output device's rate, which is
  // 44.1 kHz with some cabled audio interfaces.
  // Older webkitAudioContext rejects the options argument — fall back.
  var AC = window.AudioContext || window.webkitAudioContext;
  try { audioCtx = new AC({ sampleRate: 48000 }); }
  catch (e) { audioCtx = new AC(); }

  // iOS unlock: silent 1-sample buffer + explicit resume within the gesture.
  var unlock = audioCtx.createBuffer(1, 1, audioCtx.sampleRate);
  var unlockSrc = audioCtx.createBufferSource();
  unlockSrc.buffer = unlock;
  unlockSrc.connect(audioCtx.destination);
  unlockSrc.start(0);
  await audioCtx.resume();

  // iOS silent-switch bypass: play silent WAV through an <audio> element within
  // the same user gesture to promote the session to "playback" category so that
  // Web Audio is not muted by the physical ringer/silent switch.
  try {
    var silentBlob = createSilentWavBlob(audioCtx.sampleRate);
    var silentUrl  = URL.createObjectURL(silentBlob);
    var silentEl   = document.createElement('audio');
    silentEl.src   = silentUrl;
    silentEl.play().catch(function() {});
    setTimeout(function() { URL.revokeObjectURL(silentUrl); }, 6000);
  } catch (e) { console.warn('Silent audio bypass failed:', e); }

  // Tracks are decoded lazily: only the playing track and the next one are kept
  // as PCM (see ensureDecoded / keepOnlyWindow). Decoded audio is ~23 MB per
  // minute at 48 kHz stereo, so decoding a whole 96-minute class (~2.2 GB) got the
  // page killed by iOS ("A problem repeatedly occurred") seconds after Start.
  audioBuffers   = new Array(tracks.length).fill(null);
  decodePromises = new Array(tracks.length).fill(null);
  document.getElementById('cue-text').textContent  = 'Preparing audio…';
  document.getElementById('cue-label').textContent = '';
  document.getElementById('cue-next-text').textContent = '';

  var firstAudioIdx = nextAudioIdx(0);
  if (firstAudioIdx >= tracks.length) {
    document.getElementById('cue-text').textContent  = 'No audio found';
    document.getElementById('cue-label').textContent = 'Check that tracks have audio files';
    return;
  }
  var first = await ensureDecoded(firstAudioIdx);
  if (!first) {
    document.getElementById('cue-text').textContent  = 'Audio error';
    document.getElementById('cue-label').textContent = 'Format may be unsupported on this device';
    return;
  }

  trackOffsets = [0];
  playFromOffset(0, 0);
}

// ─── Lazy decoding ────────────────────────────────────────────────────────────
function hasAudio(i) {
  var t = tracks[i];
  return !!(t && (t.rawArrayBuffer || t.blobUrl));
}

// First index ≥ i that has audio (tracks.length if none).
function nextAudioIdx(i) {
  while (i < tracks.length && !hasAudio(i)) i++;
  return i;
}

// Track length in seconds: decoded buffer if present, else the probed duration.
function trackDuration(i) {
  if (audioBuffers[i]) return audioBuffers[i].duration;
  return (tracks[i] && tracks[i].duration) || 0;
}

// Decode track i (once; concurrent callers share the promise). The compressed
// ArrayBuffer is kept — decodeAudioData detaches what it is given, so it gets a
// copy — so a track freed by keepOnlyWindow() can be decoded again (prev / seek).
function ensureDecoded(i) {
  if (i < 0 || i >= tracks.length || !hasAudio(i)) return Promise.resolve(null);
  if (audioBuffers[i]) return Promise.resolve(audioBuffers[i]);
  if (decodePromises[i]) return decodePromises[i];
  var ctx = audioCtx;
  var t = tracks[i];
  var abP = t.rawArrayBuffer
    ? Promise.resolve(t.rawArrayBuffer.slice(0))
    : fetch(t.blobUrl).then(function(r) { return r.arrayBuffer(); });
  var p = abP.then(function(ab) { return decodeAudio(ctx, ab); }).then(function(buf) {
    decodePromises[i] = null;
    if (audioCtx !== ctx) return null;      // class restarted meanwhile
    audioBuffers[i] = buf;
    if (buf) tracks[i].duration = buf.duration;
    return buf;
  }, function(e) {
    decodePromises[i] = null;
    console.warn('Decode error track ' + i + ':', e);
    return null;
  });
  decodePromises[i] = p;
  return p;
}

// Free decoded PCM for every track except idx and the next track with audio.
function keepOnlyWindow(idx) {
  var keepNext = nextAudioIdx(idx + 1);
  for (var i = 0; i < audioBuffers.length; i++) {
    if (i !== idx && i !== keepNext) audioBuffers[i] = null;
  }
}

// ─── Web Audio engine ─────────────────────────────────────────────────────────
function stopSources() {
  playToken++;   // any playFromOffset / next-track decode still in flight is now stale
  if (nextTransitionTimer) { clearTimeout(nextTransitionTimer); nextTransitionTimer = null; }
  if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
  if (currentSource) { try { currentSource.stop(); } catch (e) {} currentSource = null; }
  if (nextSource)    { try { nextSource.stop();    } catch (e) {} nextSource = null; }
}

// Start playing from track `idx` at position `offset` seconds.
// Schedules the following track at an exact sample boundary for gapless playback.
async function playFromOffset(idx, offset) {
  stopSources();
  // Ensure context is running (iOS may suspend it again after a pause)
  if (audioCtx.state !== 'running') await audioCtx.resume();

  var token = playToken;

  // Skip tracks without audio
  while (idx < tracks.length && !hasAudio(idx)) {
    trackOffsets[idx + 1] = trackOffsets[idx] || 0;
    idx++;
  }
  if (idx >= tracks.length) { endOfClass(); return; }

  // Update track state and UI before scheduling audio so the song card always
  // reflects the track that is actually playing (fixes Next button display bug).
  currentTrackIdx = idx;
  currentCueIdx   = -1;
  mountTrack(idx);

  // Decode on demand (prev / jump / seek to a track outside the kept window)
  var buffer = await ensureDecoded(idx);
  if (token !== playToken) return;           // paused or another play started meanwhile
  if (!buffer) {                             // undecodable — skip it
    trackOffsets[idx + 1] = trackOffsets[idx] || 0;
    playFromOffset(idx + 1, 0);
    return;
  }
  keepOnlyWindow(idx);
  var now    = audioCtx.currentTime;
  trackStartCtxTime = now - offset;

  currentSource = audioCtx.createBufferSource();
  currentSource.buffer = buffer;
  currentSource.connect(audioCtx.destination);
  currentSource.start(now, offset);

  isPlaying = true;
  pausedTrackOffset = 0;
  document.getElementById('play-btn').textContent = 'PAUSE';
  requestWakeLock();
  startRaf();
  scheduleNextSource(idx);
}

// Pre-schedule the next track and set a timer to update the UI at the transition point.
function scheduleNextSource(idx) {
  var buffer = audioBuffers[idx];
  if (!buffer) return;

  // Find the next track that has audio
  var nextIdx = idx + 1;
  var audioNextIdx = nextAudioIdx(nextIdx);

  // When (in audioCtx time) track idx ends
  var nextStartCtxTime = trackStartCtxTime + buffer.duration;
  var msUntilNext = (nextStartCtxTime - audioCtx.currentTime) * 1000;
  var token = playToken;

  // Sample-accurate: start next audio node exactly when current one ends. The next
  // track is decoded now (≈0.3 s on iPhone) — long before the current one ends.
  if (audioNextIdx < tracks.length) {
    ensureDecoded(audioNextIdx).then(function(nbuf) {
      if (token !== playToken || !nbuf || nextSource) return;
      if (audioCtx.currentTime > nextStartCtxTime - 0.05) return;   // too late — timer falls back
      nextSource = audioCtx.createBufferSource();
      nextSource.buffer = nbuf;
      nextSource.connect(audioCtx.destination);
      nextSource.start(nextStartCtxTime, 0);
    });
  }

  // UI update fires at the same moment (wall-clock approximation — audio is already locked in)
  nextTransitionTimer = setTimeout(function() {
    nextTransitionTimer = null;
    if (audioNextIdx >= tracks.length) { endOfClass(); return; }

    // Fill in offsets for the finished track and any skipped (no-audio) tracks
    for (var i = idx; i < audioNextIdx; i++) {
      trackOffsets[i + 1] = (trackOffsets[i] || 0) + (i === idx ? buffer.duration : 0);
    }

    if (!nextSource) {
      // Next track wasn't decoded in time (or failed): start it the slow way.
      playFromOffset(audioNextIdx, 0);
      return;
    }

    // The pre-scheduled nextSource is now the active source
    currentSource = nextSource;
    nextSource = null;
    trackStartCtxTime = nextStartCtxTime;
    currentTrackIdx = audioNextIdx;
    currentCueIdx = -1;
    mountTrack(currentTrackIdx);
    keepOnlyWindow(currentTrackIdx);          // free the finished track's PCM
    scheduleNextSource(currentTrackIdx);
  }, Math.max(0, msUntilNext));
}

function startRaf() {
  if (rafId) cancelAnimationFrame(rafId);
  lastDisplayedSecond = -1;
  function loop() {
    if (!isPlaying || !audioCtx) return;
    var t = audioCtx.currentTime - trackStartCtxTime;
    checkCues(t);
    fillNextDuration();
    var tFloor = Math.floor(t);
    if (tFloor !== lastDisplayedSecond) {
      lastDisplayedSecond = tFloor;
      updateTrackProgress(t);
      updateCueCountdown(t);
    }
    rafId = requestAnimationFrame(loop);
  }
  rafId = requestAnimationFrame(loop);
}

// Keep next-duration and song-countdown in sync every frame.
// mountTrack() may run before background decode finishes, leaving these empty;
// the RAF loop fills them in as soon as each buffer is available.
function fillNextDuration() {
  var el = document.getElementById('next-duration');
  if (el) {
    var nd = trackDuration(currentTrackIdx + 1);
    var val = nd ? formatTime(nd) : '';
    if (el.textContent !== val) el.textContent = val;
  }
}

// ─── Zone colors ──────────────────────────────────────────────────────────────
var ZONE_HEX = ['', '#c8c8c8', '#888892', '#1a5cc2', '#1e7d3a', '#c89600', '#b81a1a'];

// Semi-transparent backgrounds/borders for card coloring
var ZONE_CARD_BG = [
  '',
  'rgba(180,180,180,0.22)',
  'rgba(100,100,110,0.18)',
  'rgba(26,92,194,0.13)',
  'rgba(30,125,58,0.13)',
  'rgba(200,134,10,0.16)',
  'rgba(184,26,26,0.13)'
];
var ZONE_CARD_BORDER = [
  '',
  'rgba(180,180,180,0.45)',
  'rgba(100,100,110,0.38)',
  'rgba(26,92,194,0.38)',
  'rgba(30,125,58,0.38)',
  'rgba(200,134,10,0.42)',
  'rgba(184,26,26,0.38)'
];

function zoneColorHex(ftpPct) {
  return ZONE_HEX[ftpZone(ftpPct)] || '#c8c8c8';
}

// Returns { bg, border } for a next-card given an array of FTP values
function nextCardStyle(ftps) {
  if (!ftps || ftps.length === 0) return { bg: '', border: '' };
  if (ftps.length === 1) {
    var z = ftpZone(ftps[0]);
    return { bg: ZONE_CARD_BG[z], border: ZONE_CARD_BORDER[z] };
  }
  // Horizontal stripes, one per zone
  var stops = ftps.map(function(f, i) {
    var bg = ZONE_CARD_BG[ftpZone(f)];
    var p0 = (i / ftps.length * 100).toFixed(1) + '%';
    var p1 = ((i + 1) / ftps.length * 100).toFixed(1) + '%';
    return bg + ' ' + p0 + ' ' + p1;
  }).join(', ');
  return {
    bg: 'linear-gradient(to right, ' + stops + ')',
    border: ZONE_CARD_BORDER[ftpZone(ftps[0])]
  };
}

function fitSongName() {
  var el = document.getElementById('song-name');
  if (!el) return;
  el.style.fontSize = '';          // reset to CSS default (38px)
  if (el.scrollWidth <= el.clientWidth) return;
  var lo = 14, hi = 38;
  while (lo < hi - 1) {
    var mid = (lo + hi) >> 1;
    el.style.fontSize = mid + 'px';
    if (el.scrollWidth <= el.clientWidth) lo = mid; else hi = mid;
  }
  el.style.fontSize = lo + 'px';
}

// ─── Mount track (UI only) ────────────────────────────────────────────────────
function mountTrack(idx) {
  currentTrackIdx = idx;
  currentCueIdx   = -1;
  var track = tracks[idx];

  document.getElementById('track-label').textContent    = 'Track ' + (idx + 1) + ' / ' + tracks.length;
  document.getElementById('song-name').textContent      = track.song;
  fitSongName();
  document.getElementById('song-artist').textContent    = track.artist;
  var typeTagEl = document.getElementById('track-type-tag');
  typeTagEl.textContent = zoneLabel(track);
  var tagFtps = track.ftps && track.ftps.length ? track.ftps : (track.ftp ? [parseInt(track.ftp)] : []);
  typeTagEl.className = 'type-tag' + (tagFtps.length ? ' zone-' + ftpZone(tagFtps[0]) : '');
  document.getElementById('meta-bpm').textContent       = track.bpm ? track.bpm + ' RPM' : '—';

  // Multi-zone FTP pill
  var ftps = track.ftps && track.ftps.length ? track.ftps : (track.ftp ? [parseInt(track.ftp)] : []);
  var ftpEl = document.getElementById('meta-rpe');
  if (ftps.length === 0) {
    ftpEl.textContent = '—';
    ftpEl.className = 'meta-pill';
  } else {
    ftpEl.textContent = ftps.map(function(f) { return f + '%'; }).join('/') + ' FTP';
    ftpEl.className = 'meta-pill zone-' + ftpZone(ftps[0]);
  }

  // Zone strip — solid or gradient for multi-zone
  var strip = document.getElementById('song-zone-strip');
  if (strip) {
    if (ftps.length === 0) {
      strip.style.background = 'var(--accent)';
    } else if (ftps.length === 1) {
      strip.style.background = zoneColorHex(ftps[0]);
    } else {
      var stops = ftps.map(function(f, i) {
        var pct0 = (i / ftps.length * 100).toFixed(1) + '%';
        var pct1 = ((i + 1) / ftps.length * 100).toFixed(1) + '%';
        return zoneColorHex(f) + ' ' + pct0 + ' ' + pct1;
      }).join(', ');
      strip.style.background = 'linear-gradient(to bottom, ' + stops + ')';
    }
  }

  var scEl = document.getElementById('song-countdown');
  if (scEl) scEl.textContent = '—';
  renderCueDots(track.cues, -1);

  document.getElementById('cue-text').textContent = 'Get ready…';
  if (track.cues.length) {
    document.getElementById('cue-label').textContent     = 'Next cue';
    document.getElementById('cue-countdown').textContent = formatTime(track.cues[0].at);
    document.getElementById('cue-next-text').innerHTML   = renderMarkdown(track.cues[0].text);
  } else {
    var nextTrkForCue = tracks[idx + 1];
    if (nextTrkForCue && nextTrkForCue.cues.length) {
      document.getElementById('cue-label').textContent     = 'Next cue';
      document.getElementById('cue-countdown').textContent = '—';
      document.getElementById('cue-next-text').innerHTML   = renderMarkdown(nextTrkForCue.cues[0].text);
    } else {
      document.getElementById('cue-label').textContent     = '—';
      document.getElementById('cue-countdown').textContent = '—';
      document.getElementById('cue-next-text').textContent = '—';
    }
  }

  var next = tracks[idx + 1];
  var nextCardEl = document.getElementById('next-card');
  document.getElementById('next-song').textContent = next ? next.song + ' — ' + next.artist : 'End of class';

  if (next) {
    var nextFtps = next.ftps && next.ftps.length ? next.ftps : (next.ftp ? [parseInt(next.ftp)] : []);
    var nextMeta = [];
    nextMeta.push(zoneLabel(next));
    if (nextFtps.length) nextMeta.push(nextFtps.map(function(f) { return f + '%'; }).join('/') + ' FTP');
    document.getElementById('next-type').textContent = nextMeta.join(' · ');
    var ndEl = document.getElementById('next-duration');
    if (ndEl) ndEl.textContent = trackDuration(idx + 1) ? formatTime(trackDuration(idx + 1)) : '';
    if (nextCardEl) {
      var ns = nextCardStyle(nextFtps);
      nextCardEl.style.background  = ns.bg;
      nextCardEl.style.borderColor = ns.border;
    }
  } else {
    document.getElementById('next-type').textContent = '';
    var ndEl2 = document.getElementById('next-duration');
    if (ndEl2) ndEl2.textContent = '';
    if (nextCardEl) { nextCardEl.style.background = ''; nextCardEl.style.borderColor = ''; }
  }

  if (idx === tracks.length - 1) {
    var fp = sessionStorage.getItem('current_class');
    if (fp) localStorage.setItem('spinoff_last_played_' + fp, new Date().toISOString());
  }

  updateClassProgress();
  updateClassOverview(idx);
}

// ─── Cue logic ────────────────────────────────────────────────────────────────
function checkCues(t) {
  var track = tracks[currentTrackIdx];
  if (!track || !track.cues.length) return;

  var newIdx = -1;
  for (var i = 0; i < track.cues.length; i++) {
    if (t >= track.cues[i].at) newIdx = i;
  }

  if (newIdx !== currentCueIdx) {
    currentCueIdx = newIdx;
    if (newIdx >= 0) {
      document.getElementById('cue-text').innerHTML = renderMarkdown(track.cues[newIdx].text);
      var upcoming = track.cues[newIdx + 1];
      if (upcoming) {
        document.getElementById('cue-next-text').innerHTML = renderMarkdown(upcoming.text);
      } else {
        var nextTrk = tracks[currentTrackIdx + 1];
        document.getElementById('cue-next-text').innerHTML =
          nextTrk && nextTrk.cues.length ? renderMarkdown(nextTrk.cues[0].text) : '—';
      }
      var cueBox = document.getElementById('cue-box');
      cueBox.classList.add('cue-flash');
      setTimeout(function() { cueBox.classList.remove('cue-flash'); }, 600);
    }
    renderCueDots(track.cues, newIdx);
  }
}

function updateCueCountdown(t) {
  var track = tracks[currentTrackIdx];
  var cdEl  = document.getElementById('cue-countdown');
  var lblEl = document.getElementById('cue-label');
  if (!track || !track.cues.length) {
    var nextTrkCd = tracks[currentTrackIdx + 1];
    if (nextTrkCd && nextTrkCd.cues.length) {
      if (lblEl) lblEl.textContent = 'Next cue';
      var buf = audioBuffers[currentTrackIdx];
      if (buf && cdEl) {
        cdEl.textContent = formatTime(Math.max(0, buf.duration - t) + nextTrkCd.cues[0].at);
      } else if (cdEl) {
        cdEl.textContent = '—';
      }
    } else {
      if (cdEl)  cdEl.textContent  = '—';
      if (lblEl) lblEl.textContent = '—';
    }
    return;
  }

  var nextAt;
  if (currentCueIdx === -1) {
    nextAt = track.cues[0].at;
  } else {
    var nextIdx = currentCueIdx + 1;
    if (nextIdx < track.cues.length) {
      nextAt = track.cues[nextIdx].at;
    } else {
      // Past the last cue — show countdown to first cue of next track if available
      var nextTrk = tracks[currentTrackIdx + 1];
      if (nextTrk && nextTrk.cues.length) {
        var buf = audioBuffers[currentTrackIdx];
        if (buf && cdEl) {
          cdEl.textContent = formatTime(Math.max(0, buf.duration - t) + nextTrk.cues[0].at);
        } else if (cdEl) {
          cdEl.textContent = '—';
        }
        if (lblEl) lblEl.textContent = 'Next cue';
      } else {
        if (cdEl)  cdEl.textContent  = '—';
        if (lblEl) lblEl.textContent = nextTrk ? 'Up next: ' + nextTrk.song : 'Last cue';
      }
      return;
    }
  }

  var secs = Math.max(0, nextAt - t);
  if (cdEl)  cdEl.textContent  = formatTime(secs);
  if (lblEl) lblEl.textContent = 'Next cue';
}

function renderMarkdown(text) {
  return text.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

function renderCueDots(cues, activeIdx) {
  var container = document.getElementById('cue-dots');
  container.innerHTML = '';
  cues.forEach(function(_, i) {
    var dot = document.createElement('div');
    dot.className = 'cue-dot' + (i === activeIdx ? ' active' : i < activeIdx ? ' done' : '');
    container.appendChild(dot);
  });
}

// ─── Remaining-cues modal ────────────────────────────────────────────────────
function showCueList() {
  var body = document.getElementById('cue-list-body');
  body.innerHTML = '';

  for (var i = currentTrackIdx; i < tracks.length; i++) {
    var track = tracks[i];
    var firstCue = (i === currentTrackIdx) ? currentCueIdx + 1 : 0;

    var header = document.createElement('div');
    header.className = 'cue-list-track-header' + (i === currentTrackIdx ? ' current' : '');
    header.textContent = 'Track ' + (i + 1) + ' — ' + track.song;
    body.appendChild(header);

    var remaining = track.cues.slice(firstCue);
    if (remaining.length === 0) {
      var none = document.createElement('div');
      none.className = 'cue-list-none';
      none.textContent = i === currentTrackIdx ? 'No more cues this track' : 'No cues';
      body.appendChild(none);
    } else {
      remaining.forEach(function(cue) {
        var row = document.createElement('div');
        row.className = 'cue-list-row';
        row.innerHTML =
          '<span class="cue-list-time">' + formatTime(cue.at) + '</span>' +
          '<span class="cue-list-text">' + renderMarkdown(cue.text) + '</span>';
        body.appendChild(row);
      });
    }
  }

  document.getElementById('cue-list-modal').classList.remove('hidden');
}

function hideCueList() {
  document.getElementById('cue-list-modal').classList.add('hidden');
}

// ─── Progress display ─────────────────────────────────────────────────────────
function updateTrackProgress(t) {
  var dur = trackDuration(currentTrackIdx);
  var cur = Math.max(0, Math.min(t, dur));
  var remaining = Math.max(0, dur - cur);
  document.getElementById('track-current').textContent = formatTime(cur);
  var trEl = document.getElementById('track-remaining');
  if (trEl) trEl.textContent = '-' + formatTime(remaining);
  var scEl2 = document.getElementById('song-countdown');
  if (scEl2) scEl2.textContent = '-' + formatTime(remaining);
  document.getElementById('track-fill').style.width = (dur > 0 ? (cur / dur * 100) : 0) + '%';
  document.getElementById('class-elapsed').textContent =
    formatTime((trackOffsets[currentTrackIdx] || 0) + cur);
}

function updateClassProgress() {
  document.getElementById('class-progress').style.width = (currentTrackIdx / tracks.length * 100) + '%';
}

// ─── Class intensity overview ─────────────────────────────────────────────────
function renderClassOverview() {
  var container = document.getElementById('class-overview');
  if (!container) return;
  container.innerHTML = '';
  tracks.forEach(function(track, i) {
    var col = document.createElement('div');
    col.className = 'overview-col';
    col.id = 'overview-col-' + i;

    var ftps = track.ftps && track.ftps.length ? track.ftps : (track.ftp ? [parseInt(track.ftp)] : []);
    var maxFtp = ftps.length > 0 ? Math.max.apply(null, ftps) : 0;

    // Height: proportional to max FTP%, mapped from 0-150 → 16-56px
    var h = maxFtp > 0 ? Math.max(16, Math.min(56, maxFtp / 150 * 56)) : 16;
    col.style.height = h + 'px';

    if (ftps.length === 0) {
      col.style.background = 'rgba(0,0,0,0.08)';
    } else if (ftps.length === 1) {
      col.style.background = zoneColorHex(ftps[0]);
    } else {
      // Horizontal stripes (vertical split) for multi-zone
      var stops = ftps.map(function(f, idx) {
        var p0 = (idx / ftps.length * 100).toFixed(1) + '%';
        var p1 = ((idx + 1) / ftps.length * 100).toFixed(1) + '%';
        return zoneColorHex(f) + ' ' + p0 + ' ' + p1;
      }).join(', ');
      col.style.background = 'linear-gradient(to right, ' + stops + ')';
    }

    // Terrain icon based on RPM: ≤80 = climb (mountain), >80 = flat
    var rpm = parseInt(track.bpm) || 0;
    if (rpm > 0) {
      var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', '12');
      svg.setAttribute('height', '8');
      svg.setAttribute('viewBox', '0 0 12 8');
      svg.style.cssText = 'position:absolute;bottom:3px;left:50%;transform:translateX(-50%);pointer-events:none';
      var p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      if (rpm <= 80) {
        p.setAttribute('d', 'M2 7 L6 1 L10 7Z');
        p.setAttribute('fill', 'rgba(255,255,255,0.75)');
      } else {
        p.setAttribute('d', 'M1 5 L11 5');
        p.setAttribute('stroke', 'rgba(255,255,255,0.75)');
        p.setAttribute('stroke-width', '2');
        p.setAttribute('stroke-linecap', 'round');
        p.setAttribute('fill', 'none');
      }
      svg.appendChild(p);
      col.appendChild(svg);
    }

    container.appendChild(col);
  });
}

function updateClassOverview(activeIdx) {
  var cols = document.querySelectorAll('.overview-col');
  cols.forEach(function(col, i) {
    col.classList.toggle('overview-active', i === activeIdx);
  });
}

// ─── Playback controls ────────────────────────────────────────────────────────
function togglePlay() {
  if (!audioCtx) return;
  if (isPlaying) {
    // Record current position before stopping
    pausedTrackOffset = audioCtx.currentTime - trackStartCtxTime;
    stopSources();
    isPlaying = false;
    document.getElementById('play-btn').textContent = 'PLAY';
    releaseWakeLock();
  } else {
    playFromOffset(currentTrackIdx, pausedTrackOffset);
  }
}

function nextTrack() {
  if (!audioCtx) return;
  var nextIdx = currentTrackIdx + 1;
  if (nextIdx >= tracks.length) return;
  // Ensure offset is recorded
  if (!trackOffsets[nextIdx]) {
    trackOffsets[nextIdx] = (trackOffsets[currentTrackIdx] || 0) + trackDuration(currentTrackIdx);
  }
  if (isPlaying) {
    playFromOffset(nextIdx, 0);
  } else {
    currentTrackIdx = nextIdx;
    currentCueIdx = -1;
    pausedTrackOffset = 0;
    mountTrack(nextIdx);
  }
}

function prevTrack() {
  if (!audioCtx) return;
  var t = isPlaying ? (audioCtx.currentTime - trackStartCtxTime) : pausedTrackOffset;
  var targetIdx = (t > 3 || currentTrackIdx === 0) ? currentTrackIdx : currentTrackIdx - 1;
  if (isPlaying) {
    playFromOffset(targetIdx, 0);
  } else {
    currentTrackIdx = targetIdx;
    currentCueIdx = -1;
    pausedTrackOffset = 0;
    mountTrack(targetIdx);
  }
}

function seekTrack(e) {
  if (!audioCtx || !trackDuration(currentTrackIdx)) return;
  var bar  = document.getElementById('track-bar');
  var rect = bar.getBoundingClientRect();
  var pct  = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  var newOffset = pct * trackDuration(currentTrackIdx);
  if (isPlaying) {
    playFromOffset(currentTrackIdx, newOffset);
  } else {
    pausedTrackOffset = newOffset;
    updateTrackProgress(newOffset);
  }
}

function endOfClass() {
  isPlaying = false;
  if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
  document.getElementById('play-btn').textContent = 'PLAY';
  document.getElementById('cue-label').textContent = 'Done';
  document.getElementById('cue-text').textContent  = 'Great work! Class complete.';
  document.getElementById('class-progress').style.width = '100%';
  releaseWakeLock();
}

// ─── Class info modal ─────────────────────────────────────────────────────────
var infoCues = [];

function showClassInfo() {
  var fp = sessionStorage.getItem('current_class');
  var lastPlayed = fp ? localStorage.getItem('spinoff_last_played_' + fp) : null;
  document.getElementById('info-last-played').textContent = formatLastPlayed(lastPlayed);

  var totalSecs = 0;
  var counted = 0;
  tracks.forEach(function(t, i) {
    var dur = (audioBuffers[i] && audioBuffers[i].duration) || t.duration || 0;
    if (dur > 0) { totalSecs += dur; counted++; }
  });
  document.getElementById('info-length').textContent =
    counted === tracks.length ? formatTime(totalSecs)
    : counted > 0 ? formatTime(totalSecs) + '+'
    : '—';
  document.getElementById('info-tracks').textContent = tracks.length;

  infoCues = [];
  tracks.forEach(function(track, ti) {
    track.cues.forEach(function(cue) {
      infoCues.push({ trackIdx: ti, at: cue.at, text: cue.text });
    });
  });
  document.getElementById('info-cue-count').textContent = infoCues.length;

  var slider = document.getElementById('info-cue-slider');
  var display = document.getElementById('info-cue-display');

  if (infoCues.length === 0) {
    slider.style.display = 'none';
    display.innerHTML = '<div class="cue-list-none">No cues in this class.</div>';
  } else {
    slider.style.display = '';
    slider.min = 0;
    slider.max = infoCues.length - 1;
    slider.value = 0;
    updateInfoSliderFill(slider);
    renderInfoCue(0);
    slider.oninput = function() {
      updateInfoSliderFill(this);
      renderInfoCue(parseInt(this.value));
    };
  }

  document.getElementById('class-info-modal').classList.remove('hidden');
}

function updateInfoSliderFill(slider) {
  var pct = infoCues.length > 1
    ? ((slider.value - slider.min) / (slider.max - slider.min) * 100)
    : 0;
  slider.style.background =
    'linear-gradient(to right, var(--accent) ' + pct + '%, rgba(0,0,0,0.09) ' + pct + '%)';
}

function renderInfoCue(idx) {
  var cue = infoCues[idx];
  var track = tracks[cue.trackIdx];
  document.getElementById('info-cue-display').innerHTML =
    '<div class="info-cue-meta">Track ' + (cue.trackIdx + 1) + ' · ' + track.song +
      ' · <span class="info-cue-time">' + formatTime(cue.at) + '</span></div>' +
    '<div class="info-cue-text">' + renderMarkdown(cue.text) + '</div>' +
    '<div class="info-cue-counter">' + (idx + 1) + ' / ' + infoCues.length + '</div>';
}

function hideClassInfo() {
  document.getElementById('class-info-modal').classList.add('hidden');
}

async function refreshCues() {
  var folderPath = sessionStorage.getItem('current_class');
  if (!folderPath) return;
  var btn = document.getElementById('refresh-cues-btn');
  if (btn) { btn.textContent = '↻ Refreshing…'; btn.disabled = true; }
  try {
    var txt = await loadClassTxt(folderPath);
    var freshTracks = parseTxt(txt, folderPath);
    var totalCues = 0;
    for (var i = 0; i < tracks.length && i < freshTracks.length; i++) {
      var f = freshTracks[i];
      tracks[i].song       = f.song;
      tracks[i].artist     = f.artist;
      tracks[i].type       = f.type;
      tracks[i].bpm        = f.bpm;
      tracks[i].ftp        = f.ftp;
      tracks[i].ftps       = f.ftps;
      tracks[i].resistance = f.resistance;
      tracks[i].cues       = f.cues;
      totalCues += f.cues.length;
    }
    renderPrepList();
    renderClassOverview();
    for (var j = 0; j < tracks.length; j++) {
      setPrepStatus(j, tracks[j].rawArrayBuffer ? 'ok' : (tracks[j].audioPath ? 'none' : 'none'));
    }
    var trackMeta = tracks.map(function(t) {
      return { song: t.song, artist: t.artist, type: t.type, bpm: t.bpm, ftp: t.ftp,
               ftps: t.ftps || [], resistance: t.resistance, audioPath: t.audioPath,
               cues: t.cues, blobUrl: null };
    });
    await idbPut('classes', { folderPath: folderPath, tracks: trackMeta });
    if (btn) {
      btn.textContent = '✓ Updated (' + totalCues + ' cues)';
      setTimeout(function() {
        btn.textContent = '↻ Refresh cues';
        btn.disabled = false;
      }, 2500);
    }
  } catch (e) {
    if (btn) { btn.textContent = '✗ Failed — ' + e.message; btn.disabled = false; }
  }
}

// ─── FTP zone ─────────────────────────────────────────────────────────────────
function ftpZone(ftpPct) {
  var p = parseInt(ftpPct) || 0;
  if (p < 55)  return 1;  // white   — Erholung
  if (p < 75)  return 2;  // grey    — Grundlage
  if (p < 90)  return 3;  // blue    — Kontrolle
  if (p < 105) return 4;  // green   — Schwelle
  if (p < 120) return 5;  // yellow  — Attacke
  return 6;               // red     — Maximal
}

var ZONE_NAMES = ['', 'Erholung', 'Grundlage', 'Kontrolle', 'Schwelle', 'Attacke', 'Maximal'];

// Zone label for a track, derived from its %FTP value(s); falls back to type.
function zoneLabel(track) {
  var ftps = track.ftps && track.ftps.length ? track.ftps : (track.ftp ? [parseInt(track.ftp)] : []);
  var names = [];
  ftps.forEach(function(f) {
    var n = ZONE_NAMES[ftpZone(f)];
    if (names[names.length - 1] !== n) names.push(n);
  });
  return names.length ? names.join(' → ') : (track.type || '—');
}

// ─── Utils ────────────────────────────────────────────────────────────────────
function formatLastPlayed(iso) {
  if (!iso) return 'Never played';
  var then = new Date(iso);
  if (isNaN(then)) return 'Never played';
  var now = new Date();
  // Calendar-day difference (local time), not elapsed 24h periods
  var startOf = function(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); };
  var days = Math.round((startOf(now) - startOf(then)) / 86400000);
  var time = then.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  var weekday = then.toLocaleDateString(undefined, { weekday: 'long' });
  var day;
  if (days === 0)      day = 'Today (' + weekday + ')';
  else if (days === 1) day = 'Yesterday (' + weekday + ')';
  else if (days > 1 && days < 7) day = days + ' days ago (' + weekday + ')';
  else {
    var opts = { weekday: 'short', day: 'numeric', month: 'short' };
    if (then.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
    day = then.toLocaleDateString(undefined, opts);
  }
  return 'Last played: ' + day + ', ' + time;
}

function formatTime(secs) {
  var s = Math.floor(Math.max(0, secs));
  var m = Math.floor(s / 60);
  return m + ':' + String(s % 60).padStart(2, '0');
}

// ─── File editor ─────────────────────────────────────────────────────────────
var editorFilePath = null;

async function openFileEditor(filename) {
  var folderPath = sessionStorage.getItem('current_class');
  if (!folderPath) return;
  hideClassInfo();

  var path     = folderPath + '/' + filename;
  var titleEl  = document.getElementById('editor-title');
  var textarea = document.getElementById('editor-textarea');
  var saveBtn  = document.getElementById('editor-save-btn');

  titleEl.textContent  = filename;
  textarea.value       = 'Loading…';
  textarea.disabled    = true;
  saveBtn.disabled     = true;
  saveBtn.textContent  = 'Save';
  document.getElementById('text-editor-modal').classList.remove('hidden');

  try {
    textarea.value = await dbxDownloadText(path);
  } catch (e) {
    // File doesn't exist yet (e.g. notes.txt) — start blank
    textarea.value = '';
  }
  textarea.disabled = false;
  saveBtn.disabled  = false;
  editorFilePath    = path;
  textarea.focus();
}

async function saveFileEditor() {
  if (!editorFilePath) return;
  var saveBtn  = document.getElementById('editor-save-btn');
  var textarea = document.getElementById('editor-textarea');
  var errEl    = document.getElementById('editor-error');
  errEl.classList.add('hidden');
  saveBtn.textContent = 'Saving…';
  saveBtn.disabled    = true;
  textarea.disabled   = true;
  try {
    await dbxUploadText(editorFilePath, textarea.value);
    saveBtn.textContent = '✓ Saved';
    setTimeout(function() {
      saveBtn.textContent = 'Save';
      saveBtn.disabled    = false;
      textarea.disabled   = false;
    }, 1500);
  } catch (e) {
    console.error('saveFileEditor failed:', e);
    saveBtn.textContent = '✗ Error';
    saveBtn.disabled    = false;
    textarea.disabled   = false;
    errEl.textContent   = e.message || String(e);
    errEl.classList.remove('hidden');
  }
}

function closeFileEditor() {
  document.getElementById('text-editor-modal').classList.add('hidden');
  editorFilePath = null;
}
