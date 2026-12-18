// Mediary — main process.
// This file owns ALL data access (the "storage layer"). The UI never touches
// the disk directly; it asks for things over IPC (see preload.js). When we
// later migrate JSON -> SQLite -> a real server, only this file changes.

const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net, safeStorage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');

// Custom scheme so the UI can show stored images without file:// access.
protocol.registerSchemesAsPrivileged([
  { scheme: 'media-img', privileges: { standard: true, secure: true } },
]);

// By default the data folder is derived from the app name, so renaming the
// app would orphan the library. Pin it to a fixed location instead.
app.setPath('userData', path.join(app.getPath('appData'), 'Mediary'));

let dataDir;   // %APPDATA%/Mediary/library
let imagesDir; // %APPDATA%/Mediary/library/images
let dbFile;    // %APPDATA%/Mediary/library/library.json
let library;   // in-memory copy of the database
let settingsFile;
let settings;  // { tmdbKey, igdbClientId, igdbClientSecret, igdbToken }

// ---------- storage ----------

// Block the main process briefly without burning the CPU (used between
// rename retries below). Atomics.wait is a true synchronous sleep.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Rename tmp -> dest, retrying the transient Windows locks (antivirus and the
// search indexer briefly hold files open, surfacing as EPERM/EBUSY/EACCES).
// On final failure the tmp file is removed and the error is rethrown, so the
// caller — and the UI — learns the save did not land on disk.
function renameWithRetry(tmp, dest) {
  const transient = new Set(['EPERM', 'EBUSY', 'EACCES']);
  let delay = 20;
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tmp, dest);
      return;
    } catch (err) {
      if (attempt >= 5 || !transient.has(err.code)) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
        throw err;
      }
      sleepSync(delay);
      delay *= 3;   // 20, 60, 180, 540 ms
    }
  }
}

// A library file exists but could not be read or parsed. Starting empty and
// then saving would overwrite the user's real data, so preserve the bad file,
// point them at their newest backup, and quit WITHOUT writing anything.
function bailOnCorruptLibrary(err) {
  let corruptCopy = '(could not copy the file)';
  try {
    const dest = dbFile + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(dbFile, dest);
    corruptCopy = dest;
  } catch { /* leave the placeholder */ }

  let newestBackup = '(no backups found)';
  try {
    const backupsDir = path.join(dataDir, 'backups');
    const files = fs.readdirSync(backupsDir)
      .filter((f) => f.startsWith('library-') && f.endsWith('.json'))
      .sort();   // ISO timestamps sort chronologically
    if (files.length) newestBackup = path.join(backupsDir, files[files.length - 1]);
  } catch { /* leave the placeholder */ }

  dialog.showErrorBox(
    'Mediary — your library could not be read',
    'Mediary stopped before it could overwrite your library file, because that '
    + 'file could not be read.\n\n'
    + 'The unreadable file was copied to:\n' + corruptCopy + '\n\n'
    + 'Your newest automatic backup is:\n' + newestBackup + '\n\n'
    + 'To recover: close this, replace library.json with a backup from the '
    + 'backups folder, and reopen Mediary.\n\n'
    + 'Details: ' + (err && err.message ? err.message : String(err)),
  );
  app.exit(1);   // hard exit — never reaches any save path
}

// ENOENT means "no library yet" (genuine first run). Any other read error, or
// a parse failure on a file that exists, is corruption — never start empty
// over it (see bailOnCorruptLibrary). Returns null only after triggering exit.
function loadLibrary() {
  let raw;
  try {
    raw = fs.readFileSync(dbFile, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { version: 1, media: [], logs: [], lists: [] };
    bailOnCorruptLibrary(err);
    return null;
  }
  let lib;
  try {
    lib = JSON.parse(raw);
  } catch (err) {
    bailOnCorruptLibrary(err);
    return null;
  }
  // Ensure newer fields exist for libraries created by older versions.
  if (!Array.isArray(lib.lists)) lib.lists = [];
  return lib;
}

function saveLibrary() {
  // Write to a temp file first, then rename. A crash mid-write can't
  // destroy the existing library this way.
  const tmp = dbFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(library, null, 2));
  renameWithRetry(tmp, dbFile);
}

// On launch, snapshot the current library into backups/, then prune on a
// schedule that survives time, not just launch count: the newest 5 snapshots,
// plus the newest of each of the last 7 days, plus the newest of each of the
// last 4 weeks. So a dozen launches in one afternoon can't rotate out last
// week's good copy. Insurance against a bad edit or a corrupted write.
function backupLibrary() {
  if (!fs.existsSync(dbFile)) return;   // nothing to back up yet (first run)
  const backupsDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try {
    fs.copyFileSync(dbFile, path.join(backupsDir, `library-${stamp}.json`));
  } catch { /* a failed backup must never block startup */ }

  pruneBackups(backupsDir);
}

function pruneBackups(backupsDir) {
  let entries;
  try {
    entries = fs.readdirSync(backupsDir)
      .filter((f) => f.startsWith('library-') && f.endsWith('.json'))
      .map((f) => ({ f, t: fs.statSync(path.join(backupsDir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);   // newest first
  } catch { return; }   // pruning is best-effort

  const DAY = 86400000;
  const now = Date.now();
  const keep = new Set();

  // The newest 5, regardless of age.
  entries.slice(0, 5).forEach((e) => keep.add(e.f));

  // The newest of each of the last 7 calendar days.
  const seenDay = new Set();
  for (const e of entries) {
    if (now - e.t > 7 * DAY) break;
    const k = new Date(e.t).toISOString().slice(0, 10);
    if (!seenDay.has(k)) { seenDay.add(k); keep.add(e.f); }
  }

  // The newest of each of the last 4 weeks.
  const seenWeek = new Set();
  for (const e of entries) {
    if (now - e.t > 28 * DAY) break;
    const k = Math.floor(e.t / (7 * DAY));
    if (!seenWeek.has(k)) { seenWeek.add(k); keep.add(e.f); }
  }

  for (const e of entries) {
    if (keep.has(e.f)) continue;
    try { fs.rmSync(path.join(backupsDir, e.f), { force: true }); } catch { /* best effort */ }
  }
}

// ---------- window ----------

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 850,
    autoHideMenuBar: true,
    backgroundColor: '#14151a',
    icon: path.join(__dirname, 'renderer', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // Set the security boundaries explicitly rather than relying on
      // Electron's defaults. The renderer reaches the disk only through the
      // IPC whitelist in preload.js, which works under the sandbox.
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  // Links with target="_blank" open in the system browser, not a new app window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

// Only one Mediary may run at a time — two processes sharing the same JSON
// library could overwrite each other's changes. If we can't get the lock,
// another instance is already running: hand off to it and quit.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

app.whenReady().then(() => {
  dataDir = path.join(app.getPath('userData'), 'library');
  imagesDir = path.join(dataDir, 'images');

  // One-time migration from the old app name. The old folder is left in
  // place as a backup.
  const oldDataDir = path.join(app.getPath('appData'), 'medialog', 'library');
  if (!fs.existsSync(dataDir) && fs.existsSync(oldDataDir)) {
    fs.cpSync(oldDataDir, dataDir, { recursive: true });
  }

  fs.mkdirSync(imagesDir, { recursive: true });
  dbFile = path.join(dataDir, 'library.json');

  // Load FIRST: a corrupt library quits here (inside loadLibrary) before we
  // snapshot or touch anything, so the bad file and every backup survive.
  library = loadLibrary();
  if (!library) return;   // bailOnCorruptLibrary already called app.exit
  backupLibrary();

  settingsFile = path.join(app.getPath('userData'), 'settings.json');
  loadSettings();

  // Serve stored cover images at media-img://img/<filename>
  protocol.handle('media-img', (request) => {
    const name = path.basename(decodeURIComponent(new URL(request.url).pathname));
    return net.fetch(pathToFileURL(path.join(imagesDir, name)).toString());
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ---------- IPC API (what the UI is allowed to do) ----------

ipcMain.handle('library:get', () => library);

// Insert or update a media item. New items get a UUID here.
ipcMain.handle('media:save', (event, media) => {
  if (media.id) {
    const i = library.media.findIndex((m) => m.id === media.id);
    if (i === -1) throw new Error('media not found: ' + media.id);
    library.media[i] = media;
  } else {
    media.id = crypto.randomUUID();
    library.media.push(media);
  }
  saveLibrary();
  return media;
});

// Insert or update a log (one play/watch/read of a media item).
ipcMain.handle('log:save', (event, log) => {
  const now = new Date().toISOString();
  log.updatedAt = now;
  if (log.id) {
    const i = library.logs.findIndex((l) => l.id === log.id);
    if (i === -1) throw new Error('log not found: ' + log.id);
    log.createdAt = library.logs[i].createdAt;
    library.logs[i] = log;
  } else {
    log.id = crypto.randomUUID();
    log.createdAt = now;
    library.logs.push(log);
  }
  saveLibrary();
  return log;
});

// Deleting a media item also deletes its logs and its cover image file.
ipcMain.handle('media:delete', (event, id) => {
  const media = library.media.find((m) => m.id === id);
  if (media && media.coverImage) {
    fs.rm(path.join(imagesDir, path.basename(media.coverImage)), { force: true }, () => {});
  }
  library.media = library.media.filter((m) => m.id !== id);
  library.logs = library.logs.filter((l) => l.mediaId !== id);
  // Drop the deleted media from every list it appears in.
  for (const list of library.lists) {
    list.items = list.items.filter((mid) => mid !== id);
  }
  saveLibrary();
});

ipcMain.handle('log:delete', (event, id) => {
  library.logs = library.logs.filter((l) => l.id !== id);
  saveLibrary();
});

// ---------- lists / collections ----------

// Upsert a list. New lists get a UUID and an empty items array here.
ipcMain.handle('list:save', (event, list) => {
  const now = new Date().toISOString();
  list.updatedAt = now;
  if (list.id) {
    const i = library.lists.findIndex((l) => l.id === list.id);
    if (i === -1) throw new Error('list not found: ' + list.id);
    list.createdAt = library.lists[i].createdAt;
    // Keep only media ids that still exist, preserving the given order.
    const have = new Set(library.media.map((m) => m.id));
    list.items = (list.items || []).filter((mid) => have.has(mid));
    library.lists[i] = list;
  } else {
    list.id = crypto.randomUUID();
    list.createdAt = now;
    list.items = list.items || [];
    library.lists.push(list);
  }
  saveLibrary();
  return list;
});

ipcMain.handle('list:delete', (event, id) => {
  library.lists = library.lists.filter((l) => l.id !== id);
  saveLibrary();
});

// Open a file picker, copy the chosen image into our images folder under a
// UUID name, and return that name for storing on the media item.
ipcMain.handle('image:pick', async () => {
  const result = await dialog.showOpenDialog({
    title: 'Choose a cover image',
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }],
    properties: ['openFile'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const src = result.filePaths[0];
  const name = crypto.randomUUID() + path.extname(src).toLowerCase();
  fs.copyFileSync(src, path.join(imagesDir, name));
  return name;
});

ipcMain.handle('data:export', async () => {
  const result = await dialog.showSaveDialog({
    title: 'Export library (JSON only — cover images are not included)',
    message: 'Exports the text of your library as JSON. Cover images are NOT '
      + 'included, so this is not a full backup — for that, use "Open data '
      + 'folder" and copy the whole folder.',
    defaultPath: 'mediary-export.json',
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (result.canceled || !result.filePath) return false;
  fs.writeFileSync(result.filePath, JSON.stringify(library, null, 2));
  return true;
});

// Import another library file and MERGE it in: new media/logs are added,
// anything whose id already exists is skipped. Never deletes or overwrites,
// so an import can't destroy the current library.
ipcMain.handle('data:import', async () => {
  const result = await dialog.showOpenDialog({
    title: 'Import library',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (result.canceled || result.filePaths.length === 0) return { canceled: true };

  let incoming;
  try {
    incoming = JSON.parse(fs.readFileSync(result.filePaths[0], 'utf8'));
  } catch {
    return { error: "That file isn't valid JSON." };
  }
  if (!incoming || !Array.isArray(incoming.media) || !Array.isArray(incoming.logs)) {
    return { error: "That doesn't look like a Mediary export (missing media/logs)." };
  }

  const haveMedia = new Set(library.media.map((m) => m.id));
  const haveLogs = new Set(library.logs.map((l) => l.id));
  let addedMedia = 0, addedLogs = 0, skipped = 0;

  for (const m of incoming.media) {
    if (m && m.id && !haveMedia.has(m.id)) {
      // Exports carry no image files; drop cover refs we don't actually have
      // so they fall back to the placeholder instead of showing as broken.
      if (m.coverImage && !fs.existsSync(path.join(imagesDir, path.basename(m.coverImage)))) {
        m.coverImage = null;
      }
      library.media.push(m);
      haveMedia.add(m.id);
      addedMedia++;
    } else { skipped++; }
  }
  // Only import logs whose media exists (either pre-existing or just added).
  for (const l of incoming.logs) {
    if (l && l.id && !haveLogs.has(l.id) && haveMedia.has(l.mediaId)) {
      library.logs.push(l);
      haveLogs.add(l.id);
      addedLogs++;
    }
  }

  saveLibrary();
  return { addedMedia, addedLogs, skipped };
});

ipcMain.handle('data:openFolder', () => shell.openPath(dataDir));

// ---------- settings (API keys for autofill) ----------

// Secret fields encrypted at rest via the OS keystore (Electron safeStorage).
// igdbClientId is a public identifier, so it stays plain. The cached IGDB
// token is encrypted too (handled separately, since it lives inside an object).
const SECRET_FIELDS = ['tmdbKey', 'igdbClientSecret'];
const ENC_PREFIX = 'enc:v1:';

// In memory, `settings` always holds PLAIN text, so every caller below is
// unchanged; encryption happens only at the disk boundary here.
function encField(value) {
  if (!value || !safeStorage.isEncryptionAvailable()) return value;
  try { return ENC_PREFIX + safeStorage.encryptString(value).toString('base64'); }
  catch { return value; }
}
function decField(value) {
  if (typeof value !== 'string' || !value.startsWith(ENC_PREFIX)) return value; // legacy plain text
  return safeStorage.decryptString(Buffer.from(value.slice(ENC_PREFIX.length), 'base64'));
}

// Load settings from disk and decrypt secrets into plain text in memory. If
// the file exists but can't be parsed (e.g. a half-written file from a past
// crash), back it up before falling back to empty — so valid keys are never
// silently destroyed. Legacy plain-text secrets are migrated to encrypted
// on first load (decField is a no-op on them).
function loadSettings() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  } catch (err) {
    if (fs.existsSync(settingsFile)) {
      try { fs.copyFileSync(settingsFile, settingsFile + '.corrupt-' + Date.now()); } catch {}
    }
    settings = {};
    return;
  }

  // Decrypt in place. A value that won't decrypt (e.g. created under another
  // OS user) is dropped so the user simply re-enters it, rather than crashing.
  for (const f of SECRET_FIELDS) {
    if (raw[f]) { try { raw[f] = decField(raw[f]); } catch { raw[f] = ''; } }
  }
  if (raw.igdbToken && raw.igdbToken.token) {
    try { raw.igdbToken = { ...raw.igdbToken, token: decField(raw.igdbToken.token) }; }
    catch { delete raw.igdbToken; }
  }
  settings = raw;

  // One-time migration: re-save so plain-text secrets become encrypted at rest.
  const hasSecret = settings.tmdbKey || settings.igdbClientSecret
    || (settings.igdbToken && settings.igdbToken.token);
  if (!settings.secretsEncrypted && safeStorage.isEncryptionAvailable() && hasSecret) {
    try { saveSettings(); } catch { /* best effort; retried on next save */ }
  }
}

// Atomic write (temp + rename, with retry), same as the library, so a read
// during a write can never see a half-written file. Secrets are encrypted on
// the way out; the in-memory `settings` stays plain.
function saveSettings() {
  const onDisk = { ...settings };
  if (safeStorage.isEncryptionAvailable()) {
    for (const f of SECRET_FIELDS) {
      if (onDisk[f]) onDisk[f] = encField(onDisk[f]);
    }
    if (onDisk.igdbToken && onDisk.igdbToken.token) {
      onDisk.igdbToken = { ...onDisk.igdbToken, token: encField(onDisk.igdbToken.token) };
    }
    onDisk.secretsEncrypted = true;
  } else {
    onDisk.secretsEncrypted = false;
    console.warn('[Mediary] OS encryption unavailable — storing API secrets as plain text.');
  }
  const tmp = settingsFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(onDisk, null, 2));
  renameWithRetry(tmp, settingsFile);
}

ipcMain.handle('settings:get', () => {
  // Re-read from disk so the dialog always reflects the true saved state,
  // self-healing any stale or empty in-memory copy.
  loadSettings();
  return {
    tmdbKey: settings.tmdbKey || '',
    igdbClientId: settings.igdbClientId || '',
    igdbClientSecret: settings.igdbClientSecret || '',
    hasTmdb: !!settings.tmdbKey,
    hasIgdb: !!(settings.igdbClientId && settings.igdbClientSecret),
  };
});

ipcMain.handle('settings:save', (event, s) => {
  // New Twitch credentials invalidate any cached IGDB token.
  if (s.igdbClientId !== settings.igdbClientId || s.igdbClientSecret !== settings.igdbClientSecret) {
    delete settings.igdbToken;
  }
  settings.tmdbKey = s.tmdbKey;
  settings.igdbClientId = s.igdbClientId;
  settings.igdbClientSecret = s.igdbClientSecret;
  saveSettings();
});

// ---------- metadata autofill ----------
// Each provider returns [{ title, year, imageUrl, subtitle, source }].
// Books (Open Library) and music (iTunes) need no key; movies/TV/anime need a
// TMDB key and games need Twitch (IGDB) credentials — both free.

// TMDB accepts either a v3 api key (query param) or a v4 read token (Bearer).
async function tmdbFetch(pathAndQuery) {
  const key = (settings.tmdbKey || '').trim();
  if (!key) throw new Error('Movies/TV need a free TMDB API key — add it in Settings (gear icon).');
  const isV4 = key.startsWith('eyJ');
  const url = 'https://api.themoviedb.org/3' + pathAndQuery +
    (isV4 ? '' : '&api_key=' + encodeURIComponent(key));
  const res = await net.fetch(url, isV4 ? { headers: { Authorization: 'Bearer ' + key } } : undefined);
  if (!res.ok) throw new Error('TMDB error ' + res.status + ' — check your API key in Settings.');
  return res.json();
}

// TMDB returns genres as numeric ids; resolve them via the genre list
// endpoints, fetched once per session.
let tmdbGenreMap = null;
async function tmdbGenres() {
  if (tmdbGenreMap) return tmdbGenreMap;
  const [movies, tv] = await Promise.all([
    tmdbFetch('/genre/movie/list?language=en'),
    tmdbFetch('/genre/tv/list?language=en'),
  ]);
  tmdbGenreMap = {};
  [...movies.genres, ...tv.genres].forEach((g) => { tmdbGenreMap[g.id] = g.name; });
  return tmdbGenreMap;
}

async function searchTMDB(query) {
  const data = await tmdbFetch(`/search/multi?include_adult=false&query=${encodeURIComponent(query)}`);
  let genres = {};
  try { genres = await tmdbGenres(); } catch { /* search still works without genre names */ }
  return data.results
    .filter((r) => r.media_type === 'movie' || r.media_type === 'tv')
    .slice(0, 8)
    .map((r) => ({
      title: r.title || r.name,
      year: parseInt((r.release_date || r.first_air_date || '').slice(0, 4), 10) || null,
      imageUrl: r.poster_path ? 'https://image.tmdb.org/t/p/w342' + r.poster_path : null,
      subtitle: r.media_type === 'tv' ? 'TV' : 'Movie',
      tags: (r.genre_ids || []).map((id) => genres[id]).filter(Boolean).slice(0, 4),
      source: 'TMDB',
    }));
}

async function igdbToken() {
  if (!settings.igdbClientId || !settings.igdbClientSecret) {
    throw new Error('Games need free Twitch/IGDB credentials — add them in Settings (gear icon).');
  }
  const cached = settings.igdbToken;
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const res = await net.fetch(
    'https://id.twitch.tv/oauth2/token' +
    `?client_id=${encodeURIComponent(settings.igdbClientId)}` +
    `&client_secret=${encodeURIComponent(settings.igdbClientSecret)}` +
    '&grant_type=client_credentials',
    { method: 'POST' });
  if (!res.ok) throw new Error('Twitch auth failed (' + res.status + ') — check your IGDB credentials in Settings.');
  const data = await res.json();
  settings.igdbToken = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  saveSettings();
  return settings.igdbToken.token;
}

async function searchIGDB(query) {
  const token = await igdbToken();
  const res = await net.fetch('https://api.igdb.com/v4/games', {
    method: 'POST',
    headers: {
      'Client-ID': settings.igdbClientId,
      Authorization: 'Bearer ' + token,
      'Content-Type': 'text/plain',
    },
    body: `search "${query.replace(/["\\]/g, '')}"; fields name, first_release_date, cover.image_id, genres.name; limit 8;`,
  });
  if (!res.ok) throw new Error('IGDB error ' + res.status);
  const data = await res.json();
  return data.map((g) => ({
    title: g.name,
    year: g.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null,
    imageUrl: g.cover ? `https://images.igdb.com/igdb/image/upload/t_cover_big/${g.cover.image_id}.jpg` : null,
    subtitle: null,
    tags: (g.genres || []).map((x) => x.name).slice(0, 4),
    source: 'IGDB',
  }));
}

async function searchOpenLibrary(query) {
  const res = await net.fetch(
    `https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&limit=8&fields=title,author_name,first_publish_year,cover_i`);
  if (!res.ok) throw new Error('Open Library error ' + res.status);
  const data = await res.json();
  return data.docs.map((d) => ({
    title: d.title,
    year: d.first_publish_year || null,
    imageUrl: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg` : null,
    subtitle: d.author_name ? d.author_name[0] : null,
    tags: [],
    source: 'Open Library',
  }));
}

async function searchITunes(query) {
  const res = await net.fetch(
    `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=album&limit=8`);
  if (!res.ok) throw new Error('iTunes error ' + res.status);
  const data = await res.json();
  return data.results.map((r) => ({
    title: r.collectionName,
    year: r.releaseDate ? new Date(r.releaseDate).getUTCFullYear() : null,
    imageUrl: r.artworkUrl100 ? r.artworkUrl100.replace('100x100', '600x600') : null,
    subtitle: r.artistName || null,
    tags: r.primaryGenreName ? [r.primaryGenreName] : [],
    source: 'iTunes',
  }));
}

ipcMain.handle('meta:search', async (event, { query, type }) => {
  try {
    let results = [];
    if (type === 'game') results = await searchIGDB(query);
    else if (type === 'movie' || type === 'tv' || type === 'anime') results = await searchTMDB(query);
    else if (type === 'book') results = await searchOpenLibrary(query);
    else if (type === 'music') results = await searchITunes(query);
    return { ok: true, results };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Download a cover from a search result into the images folder, same as a
// manually picked file.
ipcMain.handle('image:fromUrl', async (event, url) => {
  if (!/^https:\/\//.test(url)) return null;
  const res = await net.fetch(url);
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  const ext = (res.headers.get('content-type') || '').includes('png') ? '.png' : '.jpg';
  const name = crypto.randomUUID() + ext;
  fs.writeFileSync(path.join(imagesDir, name), buf);
  return name;
});
