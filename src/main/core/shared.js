const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const nbt = require('./nbt');
const { SyncStore, manifestName, readObject, manifestComplete, manifestMissing } = require('./sync');

const execFileAsync = promisify(execFile);

// Server compartido: el server vive en una carpeta que sincroniza Google Drive,
// Dropbox, OneDrive o iCloud entre los amigos. Cada uno lo prende en su compu:
// la app trae la última versión, avisa que lo tiene prendido para que nadie
// más lo prenda a la vez, y al apagarlo sube el mundo actualizado.
//
// Nunca se juega directo sobre la carpeta sincronizada: los programas de
// sincronización pueden pisar o romper archivos que el server está escribiendo.
//
// Formato 1 (Bloque 0.2): un servidor.zip con todo. Formato 2: por partes, ver
// sync.js. Los servers en formato 1 se siguen pudiendo bajar y pasan solos al
// formato 2 la primera vez que se suben.

const INFO_FILE = 'bloque-compartido.json';
const STATE_FILE = 'estado.json';
const LOCK_FILE = 'prendido.json';
const TUNNEL_FILE = 'tunel.json';
// Pedido de "mudanza": quien lo tiene prendido le pasa el server a otra compu.
const HANDOFF_FILE = 'mudanza.json';
const ARCHIVE = 'servidor.zip';
const SETTINGS_IN_ARCHIVE = 'bloque-ajustes.json';
const FORMAT = 2;

// Si quien lo prendió deja de avisar por este tiempo, se asume que se le cortó
// la luz o internet y otro puede prenderlo.
const LOCK_STALE_MS = 3 * 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;

// Ajustes que viajan con el server (el resto, como la RAM, es de cada compu).
const SHARED_KEYS = [
  'name',
  'onlineMode',
  'showHealth',
  'healthApplied',
  'addons',
  'loaderVersion',
  'launch',
  'mcVersion',
  'releaseTime',
  'javaMajor',
  'roles',
  'gamerules',
  'autoRestart',
  'restartEveryHours',
  'idleStopMinutes',
  'discordWebhook',
  'bedrock',
  'resourcePack',
  'bluemap',
  // Bloque 0.4
  'chatFilter',
  'moderation',
  'zones',
  'pendingWorld',
  'welcome',
  'ntfyTopic',
  'invitedBy',
  'modProfiles',
  'activeModProfile',
  'achievementsGranted',
  'discordChannel',
  'closedDims',
];

// Lo que cada compu vuelve a descargar sola y no hace falta subir. Forge y
// NeoForge necesitan su carpeta libraries, porque la arma su instalador.
function excluded(meta) {
  const always = ['logs', 'crash-reports', '.restaurando', '.importando', 'bloque.json', SETTINGS_IN_ARCHIVE];
  // BlueMap guarda el mapa ya dibujado: se puede volver a dibujar y pesa mucho.
  const heavy = ['bluemap'];
  const regenerated = ['libraries', 'versions', 'cache', '.fabric'];
  return new Set(meta.type === 'forge' || meta.type === 'neoforge' ? [...always, ...heavy] : [...always, ...heavy, ...regenerated]);
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function writeJson(file, data) {
  const tmp = `${file}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2));
  // En Windows, Drive u OneDrive traban el archivo un momento mientras lo suben.
  for (let i = 0; ; i++) {
    try {
      await fs.promises.rename(tmp, file);
      return;
    } catch (err) {
      if (i >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

// Nombre para mostrar a los demás, por ejemplo "Thiago (MacBook de Thiago)".
function defaultMachineName() {
  const user = os.userInfo().username;
  const person = user.charAt(0).toUpperCase() + user.slice(1);
  let computer = '';
  try {
    if (process.platform === 'darwin') computer = execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim();
    else if (process.platform === 'win32') computer = process.env.COMPUTERNAME || '';
  } catch {
    computer = '';
  }
  if (!computer) computer = os.hostname().replace(/\.local$/i, '');
  return /^[\d.]+$/.test(computer) || !computer ? person : `${person} (${computer})`;
}

function cleanPersonName(name) {
  return String(name || '').replace(/[\r\n\t#]+/g, ' ').trim().slice(0, 40);
}

// Código corto para invitar: sale del identificador del server compartido.
function inviteCode(sharedId) {
  const hex = String(sharedId).replace(/-/g, '').slice(0, 10).toUpperCase();
  return `${hex.slice(0, 5)}-${hex.slice(5)}`;
}

function codeMatches(sharedId, code) {
  const clean = String(code || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
  return clean.length >= 8 && String(sharedId).replace(/-/g, '').toLowerCase().startsWith(clean);
}

// Carpetas donde suelen estar Google Drive, Dropbox, OneDrive e iCloud Drive.
function cloudRoots() {
  const home = os.homedir();
  const roots = [];
  const addChildren = (dir, filter) => {
    try {
      for (const name of fs.readdirSync(dir)) if (!filter || filter(name)) roots.push(path.join(dir, name));
    } catch {
      // No existe en esta compu.
    }
  };
  if (process.platform === 'darwin') {
    addChildren(path.join(home, 'Library', 'CloudStorage'));
    roots.push(path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs'));
    roots.push(path.join(home, 'Dropbox'), path.join(home, 'Google Drive'));
  } else if (process.platform === 'win32') {
    for (const letter of 'DEFGHIJKLMNOPQRSTUVWXYZ') roots.push(`${letter}:\\`);
    roots.push(path.join(home, 'Dropbox'), path.join(home, 'iCloudDrive'), path.join(home, 'Google Drive'));
    if (process.env.OneDrive) roots.push(process.env.OneDrive);
    addChildren(home, (name) => /^OneDrive/i.test(name));
  } else {
    roots.push(path.join(home, 'Dropbox'));
  }
  return [...new Set(roots)].filter((r) => {
    try {
      return fs.statSync(r).isDirectory();
    } catch {
      return false;
    }
  });
}

// ¿La carpeta está adentro de algo que se sincroniza? En Mac, Documentos y
// Escritorio pueden estar en iCloud sin que se note en la ruta.
function inCloud(folder) {
  const inside = (root) => folder === root || folder.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
  if (cloudRoots().some(inside)) return true;
  if (process.platform === 'darwin') {
    const home = os.homedir();
    const icloud = path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
    for (const name of ['Documents', 'Desktop']) if (inside(path.join(home, name)) && fs.existsSync(path.join(icloud, name))) return true;
  }
  return /google ?drive|dropbox|onedrive|icloud|mi unidad|my drive|mega|nextcloud/i.test(folder);
}

// Ajustes de dos versiones que se separaron (una compu guardó con una copia
// vieja). Gana el mundo de una, pero los ajustes se juntan: de cada ajuste
// vale el que alguien cambió desde la última vez que se sincronizaron (base).
// Si los cambiaron los dos, el de la versión que ganó. Sin esto, la compu con
// la copia vieja volvía a cerrar el Nether que otro había abierto.
const sameValue = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);

// Estos van con los archivos del server (versión, mods, cambios al mundo):
// siempre los de la versión que ganó.
const FOLLOW_FILES = new Set(['addons', 'loaderVersion', 'launch', 'mcVersion', 'releaseTime', 'javaMajor', 'healthApplied', 'pendingWorld', 'modProfiles', 'activeModProfile', 'achievementsGranted']);

function mergeSettings(base, winner, loser) {
  if (!base || !loser) return { ...winner };
  const out = { ...winner };
  for (const key of SHARED_KEYS) {
    if (FOLLOW_FILES.has(key) || !(key in loser)) continue;
    if (sameValue(winner[key], base[key]) && !sameValue(loser[key], base[key])) out[key] = loser[key];
  }
  return out;
}

// ¿Esta compu tiene justo la versión que dice la carpeta?
function sameVersion(state, mine) {
  return state.version === mine.version && (!state.rev || !mine.rev || state.rev === mine.rev);
}

// ---------- Cuál versión es la buena ----------
//
// Cada versión guarda de qué versiones viene (su "linaje") y cuánto se jugó el
// mundo (el reloj del juego, que solo avanza con el server prendido). Así, si
// dos compus guardaron sin verse (una estaba dormida o sin internet), no gana
// la que escribió último sino la que sigue a la otra; y si se separaron, la
// que tiene más tiempo de juego. La otra queda en el Historial.

const LINEAGE = 60;
const STATE_CONFLICT_RE = /^estado\.sync-conflict-[\w-]+\.json$/;
const LEVEL_RE = /^[^/\\]+\/level\.dat$/;
const lineageOf = (s) => (s && Array.isArray(s.lineage) ? s.lineage : []);

// ¿a viene de b?
function descends(a, b) {
  return Boolean(b && b.rev) && lineageOf(a).includes(b.rev);
}

// ¿a le gana a b?
function beats(a, b) {
  if (!b) return Boolean(a);
  if (!a) return false;
  if (a.rev && a.rev === b.rev) return false;
  // Lo de esta compu con juego sin guardar no es igual a la versión de la que salió.
  if (descends(a, b) && !b.dirty) return true;
  if (descends(b, a) && !a.dirty) return false;
  const va = a.version || 0;
  const vb = b.version || 0;
  // Dos versiones viejas (sin linaje) con distinto número: la de número más alto, como antes.
  const legacy = !lineageOf(a).length && !lineageOf(b).length && va !== vb;
  if (!legacy && a.ticks != null && b.ticks != null && a.ticks !== b.ticks) return a.ticks > b.ticks;
  if (va !== vb) return va > vb;
  return String(a.savedAt || '') > String(b.savedAt || '');
}

// Suma el reloj del juego (Data.Time) de cada level.dat. null si no hay ninguno.
function ticksOf(buffers) {
  let total = 0;
  let any = false;
  for (const buf of buffers) {
    try {
      const time = nbt.parseAny(buf).Data.Time;
      if (time === undefined) continue;
      total += Number(nbt.toNumber(time));
      any = true;
    } catch {
      // Un level.dat roto no cuenta.
    }
  }
  return any ? total : null;
}

// Tiempo de juego del server de esta compu.
async function localTicks(dir) {
  let entries = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const buffers = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const buf = await fs.promises.readFile(path.join(dir, entry.name, 'level.dat')).catch(() => null);
    if (buf) buffers.push(buf);
  }
  return ticksOf(buffers);
}

class Shared {
  constructor(store, dataDir) {
    this.store = store;
    this.dataDir = dataDir;
    this.heartbeats = new Map();
    this.turns = new Map();
    // ¿Esta compu tiene prendido ese server? (lo completa main.js)
    this.hosting = () => false;
    this.machine = null;
    this.sync = new SyncStore(dataDir);
    this.tickCache = new Map();
    // Cuánto faltaba bajar de cada versión la primera vez que se vio (para la barra).
    this.incomingBase = new Map();
  }

  // Lo que dicen estado.json y las copias que deja Syncthing si dos compus lo
  // escribieron sin verse.
  async candidates(folder) {
    const names = (await fs.promises.readdir(folder).catch(() => [])).filter((n) => n === STATE_FILE || STATE_CONFLICT_RE.test(n));
    const list = [];
    for (const name of names) {
      const state = await readJson(path.join(folder, name));
      if (state && Number.isInteger(state.version)) list.push({ ...state, file: name });
    }
    return list;
  }

  // La versión vigente del grupo (null si todavía no hay ninguna).
  async current(folder, list) {
    list = list || (await this.candidates(folder));
    if (!list.length) return null;
    if (list.length > 1) for (const s of list) await this.withTicks(folder, s);
    return list.reduce((best, s) => (beats(s, best) ? s : best));
  }

  // Completa el tiempo de juego de una versión guardada (null si no se sabe).
  async withTicks(folder, state) {
    if (state.ticks != null) return state;
    const key = `${state.version}:${state.rev || ''}`;
    if (this.tickCache.has(key)) {
      state.ticks = this.tickCache.get(key);
      return state;
    }
    const manifest = await this.sync.manifest(folder, state.manifest || manifestName(state.version), state.rev).catch(() => null);
    let ticks = manifest && manifest.ticks != null ? manifest.ticks : null;
    if (ticks == null && manifest && manifest.files) {
      const buffers = [];
      let missing = false;
      for (const [rel, { h }] of Object.entries(manifest.files)) {
        if (!LEVEL_RE.test(rel)) continue;
        const buf = await readObject(folder, h);
        if (buf) buffers.push(buf);
        else missing = true;
      }
      ticks = missing ? null : ticksOf(buffers);
    }
    if (ticks != null) this.tickCache.set(key, ticks);
    state.ticks = ticks;
    return state;
  }

  // La versión que tiene esta compu. dirty: se jugó desde que se bajó o se subió.
  async localState(meta) {
    const ticks = await localTicks(this.store.dir(meta.id));
    const base = meta.shared.ticks;
    return {
      version: meta.shared.version || 0,
      rev: meta.shared.rev || null,
      lineage: lineageOf(meta.shared),
      ticks,
      dirty: base != null && ticks != null && ticks !== base,
    };
  }

  // Identifica a esta compu, para saber quién tiene el server prendido.
  async me() {
    if (this.machine) return this.machine;
    const file = path.join(this.dataDir, 'compu.json');
    let info = await readJson(file);
    if (!info || !info.id) {
      info = { id: crypto.randomUUID() };
      await fs.promises.mkdir(this.dataDir, { recursive: true });
      await writeJson(file, info);
    }
    // Primero el nombre con el que lo invitaron (acceso.json, se guarda al poner
    // el código): así cada uno aparece como ALAN o TOMAS, y no como el usuario de
    // Windows, que casi siempre es "Usuario".
    const access = await readJson(path.join(this.dataDir, 'acceso.json'));
    const invited = cleanPersonName(access && access.name);
    this.machine = { id: info.id, name: cleanPersonName(info.name) || invited || defaultMachineName() };
    return this.machine;
  }

  // Al entrar con el código (o si el dueño le cambia el nombre) se usa enseguida.
  setInvitedName(name) {
    const clean = cleanPersonName(name);
    if (!clean || !this.machine) return;
    this.machine = { ...this.machine, name: clean };
  }

  // Una cosa por vez con cada server (prenderlo, guardarlo al apagarse, cambiarlo
  // apagado): si se cruzan, una suelta el server o guarda la versión de la otra.
  exclusive(id, action) {
    const next = (this.turns.get(id) || Promise.resolve()).then(action);
    const tail = next.catch(() => {});
    this.turns.set(id, tail);
    tail.then(() => this.turns.get(id) === tail && this.turns.delete(id));
    return next;
  }

  folderOf(meta) {
    if (!meta.shared || !meta.shared.folder) throw new Error('Este server no es compartido.');
    if (!fs.existsSync(path.join(meta.shared.folder, INFO_FILE))) {
      throw new Error(meta.shared.p2p ? 'Todavía no llegaron los archivos del grupo. Pedile a un amigo que abra Bloque.' : 'No encuentro la carpeta compartida. ¿Está abierto Google Drive (o la app que la sincroniza)?');
    }
    return meta.shared.folder;
  }

  sharedSettings(meta) {
    return Object.fromEntries(SHARED_KEYS.map((k) => [k, meta[k] === undefined ? null : meta[k]]));
  }

  // Cómo estaban los ajustes la última vez que esta compu sincronizó. Las
  // compus que se actualizaron desde antes de guardarlo lo leen de su versión.
  async baseSettings(meta, folder) {
    if (meta.shared.settings) return meta.shared.settings;
    if (!meta.shared.version) return null;
    const manifest = await this.sync.manifest(folder, manifestName(meta.shared.version), meta.shared.rev).catch(() => null);
    return (manifest && manifest.settings) || null;
  }

  // Sube la versión local a la carpeta compartida. Si mientras tanto otra compu
  // guardó una versión que le gana a esta (ver beats), no la pisa: guarda la
  // propia aparte, como conflicto.
  async push(meta, onProgress) {
    const folder = this.folderOf(meta);
    const me = await this.me();
    const list = await this.candidates(folder);
    const state = (await this.current(folder, list)) || { version: 0 };
    const info = { savedAt: new Date().toISOString(), savedBy: me.name, settings: this.sharedSettings(meta) };
    const dir = this.store.dir(meta.id);
    const local = await this.localState(meta);

    if (!sameVersion(state, meta.shared)) {
      // Lo de esta compu sigue a lo de la carpeta, o se separaron y acá se jugó
      // más (la de la carpeta la guardó una compu con una copia vieja): se sube
      // igual y la otra queda en el Historial. Si no, la de acá se guarda aparte.
      await this.withTicks(folder, state);
      if (!(local.version > 0 && beats(local, state))) {
        await this.saveConflict(meta, folder, onProgress);
        throw new Error(
          `${state.savedBy || 'Otra persona'} guardó el server con más tiempo de juego que el tuyo. Para no pisar su mundo, el tuyo quedó guardado aparte: lo podés recuperar desde Historial de versiones.`,
        );
      }
      // Sube su mundo, pero sin deshacer los ajustes que cambiaron los demás.
      const theirs = state.version ? await this.sync.manifest(folder, state.manifest || manifestName(state.version), state.rev).catch(() => null) : null;
      if (theirs && theirs.settings) {
        const merged = mergeSettings(await this.baseSettings(meta, folder), info.settings, theirs.settings);
        const changed = Object.fromEntries(Object.entries(merged).filter(([k, v]) => !sameValue(v, info.settings[k])));
        if (Object.keys(changed).length) {
          info.settings = merged;
          meta = await this.store.setFlags(meta.id, changed);
        }
      }
    }

    // Nunca reusa el número de una versión que ya subió esta compu.
    const version = Math.max(state.version || 0, local.version) + 1;
    const rev = crypto.randomUUID();
    const name = manifestName(version);
    // Todas las versiones que había quedan como anteriores a esta.
    const lineage = [...new Set([local.rev, ...list.map((s) => s.rev), ...local.lineage, ...lineageOf(state)].filter(Boolean))].slice(0, LINEAGE);
    const ticks = local.ticks;
    const manifest = await this.sync.upload(folder, dir, meta.id, excluded(meta), { ...info, version, rev, lineage, ticks }, name, onProgress);
    await writeJson(path.join(folder, STATE_FILE), {
      format: FORMAT,
      version,
      rev,
      manifest: name,
      size: manifest.size,
      savedAt: info.savedAt,
      savedBy: me.name,
      ticks,
      lineage,
    });
    // Las copias en conflicto de estado.json ya quedaron atrás (sus mundos siguen en el Historial).
    for (const s of list) if (s.file !== STATE_FILE) await fs.promises.rm(path.join(folder, s.file), { force: true }).catch(() => {});
    // El .zip del formato viejo ya no hace falta.
    await fs.promises.rm(path.join(folder, ARCHIVE), { force: true });
    await this.setInfo(meta, { format: FORMAT, mcVersion: meta.mcVersion, releaseTime: meta.releaseTime, javaMajor: meta.javaMajor });
    await this.sync.prune(folder).catch(() => {});
    this.hurry(meta);
    return this.store.setFlags(meta.id, { shared: { ...meta.shared, version, rev, lineage, ticks, settings: info.settings } });
  }

  // Trae la última versión de la carpeta compartida, si le gana a la local.
  //
  // opts.offline: la compu que tiene la versión más nueva no está conectada (y
  // nadie la está mandando). En vez de no dejar prender, se usa la de esta
  // compu y se avisa en opts.usedLocal; al apagar, la que tenga más tiempo de
  // juego queda como la del grupo y la otra en el Historial.
  async pull(meta, onProgress, opts = {}) {
    const folder = this.folderOf(meta);
    const state = await this.current(folder);
    if (!state) throw new Error('La carpeta compartida todavía no terminó de sincronizarse. Esperá un poco.');
    if (sameVersion(state, meta.shared)) return meta;
    const local = await this.localState(meta);
    const has = local.version > 0;
    await this.withTicks(folder, state);
    // Lo de esta compu es lo más nuevo (la otra versión la guardó una compu con
    // una copia vieja, o acá todavía no se subió lo último): no se pisa.
    if (has && beats(local, state)) return meta;
    if ((state.format || 1) > FORMAT) throw new Error('Este server se guardó con una versión más nueva de Bloque. Actualizá la app.');

    let manifest = null;
    if ((state.format || 1) >= 2) {
      manifest = await this.sync.manifest(folder, state.manifest || manifestName(state.version), state.rev);
      if (!manifest || !manifestComplete(folder, manifest)) {
        if (opts.offline && has) {
          opts.usedLocal = { savedBy: state.savedBy || null, savedAt: state.savedAt || null };
          return meta;
        }
        throw new Error(
          opts.offline
            ? `La última versión del server (guardada por ${state.savedBy || 'otra persona'}) todavía no llegó a esta compu, y la compu que la tiene no está conectada. Pedile que abra Bloque un momento.`
            : `No tenés la última copia del server (la guardó ${state.savedBy || 'otra persona'}). Esperá a que se descargue y después prendelo.`,
        );
      }
    }
    // Dos compus guardaron sin verse (una estaba sin internet): antes de traer
    // la del grupo, la de esta compu se guarda en el historial.
    const forked = local.rev && state.rev && local.rev !== state.rev && (local.dirty || (!descends(state, local) && (lineageOf(state).length > 0 || state.version <= local.version)));
    if (forked) await this.saveConflict(meta, folder, onProgress);
    if ((state.format || 1) < 2) return this.pullZip(meta, folder, state);

    await fs.promises.mkdir(this.store.dir(meta.id), { recursive: true });
    await this.sync.download(folder, this.store.dir(meta.id), meta.id, excluded(meta), manifest, onProgress);
    return this.applySettings(meta, manifest.settings, state.version, state.rev, lineageOf(state), state.ticks);
  }

  // ¿Llegó a esta compu la última copia del grupo? null si no hay nada que
  // bajar (ya la tiene, o la de esta compu es más nueva). Si no, quién la
  // guardó y cuánto va llegando: { ready, percent, have, total }. percent es
  // null mientras todavía no llegó ni la lista de archivos.
  async incoming(meta, folder, state) {
    if (!state || sameVersion(state, meta.shared)) return null;
    const local = await this.localState(meta);
    if (local.version > 0) {
      await this.withTicks(folder, state);
      if (beats(local, state)) return null;
    }
    const base = { savedBy: state.savedBy || null, savedAt: state.savedAt || null };
    // Formato 1 (un .zip): no se puede saber cuánto va.
    if ((state.format || 1) < 2) return { ...base, ready: true, percent: 100, have: 0, total: 0 };
    const manifest = await this.sync.manifest(folder, state.manifest || manifestName(state.version), state.rev).catch(() => null);
    if (!manifest || !manifest.files) return { ...base, ready: false, percent: null, have: 0, total: 0 };
    const { missing } = manifestMissing(folder, manifest);
    const key = `${meta.id}:${state.rev || state.version}`;
    // Lo que faltaba al principio es el 0%: así la barra muestra lo que se baja
    // ahora, y no lo que ya estaba de versiones anteriores.
    const start = Math.max(this.incomingBase.get(key) || 0, missing);
    this.incomingBase.set(key, start);
    if (!missing) return { ...base, ready: true, percent: 100, have: start, total: start };
    return { ...base, ready: false, percent: Math.min(99, Math.floor((100 * (start - missing)) / start)), have: start - missing, total: start };
  }

  async saveConflict(meta, folder, onProgress) {
    const me = await this.me();
    const name = `conflicto-${me.name.replace(/[^\w-]+/g, '_')}-${Date.now()}.json`;
    const info = { savedAt: new Date().toISOString(), savedBy: me.name, settings: this.sharedSettings(meta) };
    await this.sync.upload(folder, this.store.dir(meta.id), meta.id, excluded(meta), { ...info, version: null, conflict: true }, name, onProgress);
  }

  // En el modo directo, avisa a las otras compus sin esperar.
  hurry(meta, sub) {
    if (meta.shared && meta.shared.p2p && this.p2p) this.p2p.scan(meta.shared.sharedId, sub).catch(() => {});
  }

  // Trae los ajustes de la versión que ganó. Lo que esta compu cambió y todavía
  // no subió (y la otra no tocó) se queda, y se sube la próxima vez.
  async applySettings(meta, settings, version, rev, lineage = [], ticks = null) {
    const theirs = Object.fromEntries(Object.entries(settings || {}).filter(([k]) => SHARED_KEYS.includes(k)));
    const base = await this.baseSettings(meta, meta.shared.folder).catch(() => null);
    const merged = mergeSettings(base, theirs, this.sharedSettings(meta));
    return this.store.setFlags(meta.id, { ...merged, shared: { ...meta.shared, version, rev: rev || null, lineage, ticks: ticks == null ? null : ticks, settings: theirs } });
  }

  // Formato 1: un .zip con todo el server.
  async pullZip(meta, folder, state) {
    const archive = path.join(folder, ARCHIVE);
    const ready = fs.existsSync(archive) && (await fs.promises.stat(archive)).size === state.size && (await sha256(archive)) === state.sha256;
    if (!ready) {
      throw new Error(
        `Hay una versión más nueva del server (guardada por ${state.savedBy}), pero tu Google Drive o Dropbox todavía la está bajando. Esperá un poco y probá de nuevo.`,
      );
    }

    const dir = this.store.dir(meta.id);
    const staging = path.join(this.store.root, `.${meta.id}-bajando`);
    await fs.promises.rm(staging, { recursive: true, force: true });
    await fs.promises.mkdir(staging, { recursive: true });
    try {
      await execFileAsync('tar', ['-x', '-f', archive, '-C', staging]);
      const settings = (await readJson(path.join(staging, SETTINGS_IN_ARCHIVE))) || {};
      await fs.promises.rm(path.join(staging, SETTINGS_IN_ARCHIVE), { force: true });

      // Reemplaza todo menos lo que esta compu regenera sola (así no vuelve a
      // descargar librerías cada vez) y su propio bloque.json.
      const keep = excluded(meta);
      await fs.promises.mkdir(dir, { recursive: true });
      for (const name of await fs.promises.readdir(dir)) {
        if (!keep.has(name)) await fs.promises.rm(path.join(dir, name), { recursive: true, force: true });
      }
      for (const name of await fs.promises.readdir(staging)) {
        await fs.promises.rm(path.join(dir, name), { recursive: true, force: true });
        await fs.promises.rename(path.join(staging, name), path.join(dir, name));
      }
      return this.applySettings(meta, settings, state.version);
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true });
    }
  }

  // Versiones guardadas en la carpeta compartida (las últimas 15 y los conflictos).
  async versions(meta) {
    const folder = this.folderOf(meta);
    const state = await this.current(folder);
    const list = await this.sync.listVersions(folder);
    // Syncthing puede dejar varias copias de la misma versión: se muestra una.
    const seen = new Set();
    const unique = list.filter((v) => {
      if (!v.rev) return true;
      const key = `${v.rev}:${v.conflict}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return unique.map((v) => ({ ...v, current: Boolean(state && v.version === state.version && (!state.rev || !v.rev || v.rev === state.rev)) }));
  }

  // Vuelve el server a una versión guardada: la baja y la sube como la más nueva
  // (así la versión de ahora también queda en el historial).
  async restoreVersion(id, name) {
    if (!/^(\d+(\.sync-conflict-[\w-]+)?|conflicto-[\w-]+)\.json$/.test(name)) throw new Error('Versión inválida.');
    return this.withSession(id, async () => {
      const meta = await this.store.get(id);
      const folder = this.folderOf(meta);
      const manifest = await this.sync.manifest(folder, name);
      if (!manifest) throw new Error('Esa versión ya no está en la carpeta compartida.');
      await this.sync.download(folder, this.store.dir(id), id, excluded(meta), manifest);
      const settings = Object.fromEntries(Object.entries(manifest.settings || {}).filter(([k]) => SHARED_KEYS.includes(k)));
      await this.store.setFlags(id, settings);
    });
  }

  async lockInfo(meta) {
    const folder = this.folderOf(meta);
    const lock = await readJson(path.join(folder, LOCK_FILE));
    if (!lock) return null;
    const stale = Date.now() - Date.parse(lock.heartbeatAt) > LOCK_STALE_MS;
    return stale ? null : lock;
  }

  // Marca que esta compu tiene el server. Si lo tiene otra, no deja.
  async acquire(meta) {
    const folder = this.folderOf(meta);
    const me = await this.me();
    const lock = await this.lockInfo(meta);
    if (lock && lock.machineId !== me.id) {
      throw new Error(
        lock.saving
          ? `${lock.host} lo acaba de apagar y está subiendo el mundo. En un rato vas a poder prenderlo vos.`
          : `Lo tiene prendido ${lock.host}. Cuando lo apague, vas a poder prenderlo vos.`,
      );
    }
    const now = new Date().toISOString();
    await writeJson(path.join(folder, LOCK_FILE), { host: me.name, machineId: me.id, startedAt: now, heartbeatAt: now, players: [] });
    this.hurry(meta, LOCK_FILE);
  }

  // Cada 30 segundos avisa que sigue prendido, y quién está jugando: así los
  // demás lo ven en su app aunque no estén en el server.
  startHeartbeat(meta, extra = () => ({})) {
    this.stopHeartbeat(meta.id);
    const folder = meta.shared.folder;
    // De a uno: dos avisos juntos (entra alguien justo en el de cada 30 s) no se pisan.
    let last = Promise.resolve();
    const beat = () => {
      last = last.then(write, write);
      return last;
    };
    const write = async () => {
      if (!entry.on) return;
      const me = await this.me();
      const file = path.join(folder, LOCK_FILE);
      const lock = await readJson(file);
      if (!lock || lock.machineId !== me.id) return;
      // Ya apagado: sigue avisando (para que nadie lo prenda con una versión
      // vieja mientras se sube), pero sin jugadores y marcado como apagado.
      const now = entry.saving ? { players: [], saving: true, stoppedAt: lock.stoppedAt || new Date().toISOString() } : extra();
      await writeJson(file, { ...lock, ...now, heartbeatAt: new Date().toISOString() }).catch(() => {});
      if (entry.saving && !lock.saving) this.hurry(meta, LOCK_FILE);
    };
    const timer = setInterval(() => beat().catch(() => {}), HEARTBEAT_MS);
    const entry = { timer, beat, on: true, idle: () => last.catch(() => {}) };
    this.heartbeats.set(meta.id, entry);
  }

  // El server se apagó, pero falta el backup y subir el mundo (puede tardar
  // minutos). Los demás lo ven apagado enseguida en vez de recién al final.
  markStopped(id) {
    const entry = this.heartbeats.get(id);
    if (!entry || entry.saving) return;
    entry.saving = true;
    entry.beat().catch(() => {});
  }

  // Manda un aviso en el momento (por ejemplo, cuando entra alguien).
  beatNow(id) {
    const entry = this.heartbeats.get(id);
    if (entry) entry.beat().catch(() => {});
  }

  stopHeartbeat(id) {
    const entry = this.heartbeats.get(id);
    if (entry) {
      clearInterval(entry.timer);
      entry.on = false;
    }
    this.heartbeats.delete(id);
    return entry ? entry.idle() : Promise.resolve();
  }

  async release(meta) {
    // Un aviso a medio escribir volvería a marcarlo como prendido.
    await this.stopHeartbeat(meta.id);
    const me = await this.me();
    const file = path.join(meta.shared.folder, LOCK_FILE);
    const lock = await readJson(file);
    if (lock && lock.machineId === me.id) await fs.promises.rm(file, { force: true });
    this.hurry(meta);
  }

  // Para cambios con el server apagado (lista de jugadores, mods, ajustes,
  // restaurar un backup): toma el server, trae lo último, cambia y sube.
  withSession(id, change) {
    return this.exclusive(id, () => (this.hosting(id) ? change() : this.session(id, change)));
  }

  async session(id, change) {
    let meta = await this.store.get(id);
    // Que lleguen primero los cambios de los demás (por ejemplo, si la compu recién se despierta).
    if (meta.shared && meta.shared.p2p && this.p2p) await this.p2p.prepare(meta.shared.sharedId).catch(() => null);
    await this.acquire(meta);
    try {
      meta = await this.pull(meta);
      const result = await change();
      await this.push(await this.store.get(id));
      return result;
    } finally {
      await this.release(meta);
    }
  }

  // Convierte un server de esta compu en compartido, copiándolo a la carpeta.
  async share(id, folder, { tunnelSecret, address, sharedId, p2p } = {}) {
    const meta = await this.store.get(id);
    if (meta.shared) throw new Error('Este server ya es compartido.');
    if (!folder || !fs.existsSync(folder)) throw new Error('Elegí una carpeta.');
    const existing = await readJson(path.join(folder, INFO_FILE));
    if (existing) throw new Error('Esa carpeta ya tiene otro server compartido. Elegí una carpeta vacía.');

    const info = {
      format: FORMAT,
      sharedId: sharedId || crypto.randomUUID(),
      name: meta.name,
      type: meta.type,
      mcVersion: meta.mcVersion,
      releaseTime: meta.releaseTime,
      javaMajor: meta.javaMajor,
      port: meta.port,
      createdBy: (await this.me()).name,
      createdAt: new Date().toISOString(),
      address: address || null,
    };
    await writeJson(path.join(folder, INFO_FILE), info);
    if (tunnelSecret) await writeJson(path.join(folder, TUNNEL_FILE), { secret: tunnelSecret });
    const updated = await this.store.setFlags(id, { shared: { folder, sharedId: info.sharedId, version: 0, ...(p2p ? { p2p: true } : {}) } });
    try {
      return await this.push(updated);
    } catch (err) {
      // No se pudo copiar (sin espacio, se cerró la nube): queda como antes, para
      // poder probar de nuevo. Si no, el server no se podría prender más.
      await this.store.setFlags(id, { shared: null });
      for (const name of [INFO_FILE, TUNNEL_FILE, STATE_FILE]) await fs.promises.rm(path.join(folder, name), { force: true }).catch(() => {});
      throw err;
    }
  }

  // Suma a esta compu un server que compartió otro.
  async join(folder, { p2p } = {}) {
    const info = await readJson(path.join(folder, INFO_FILE));
    if (!info) {
      throw new Error('Esa carpeta no tiene un server compartido de Bloque. Elegí la carpeta que te compartieron (puede tardar en aparecer).');
    }
    const already = (await this.store.list()).find((s) => s.shared && s.shared.sharedId === info.sharedId);
    if (already) throw new Error(`Ya tenés este server: "${already.name}".`);

    const id = `compartido-${crypto.randomBytes(3).toString('hex')}`;
    const meta = {
      id,
      name: info.name || 'Server compartido',
      type: info.type,
      mcVersion: info.mcVersion,
      releaseTime: info.releaseTime,
      javaMajor: info.javaMajor,
      ramMb: 4096,
      port: info.port || 25565,
      onlineMode: true,
      eulaAccepted: false,
      createdAt: new Date().toISOString(),
      shared: { folder, sharedId: info.sharedId, version: 0, ...(p2p ? { p2p: true } : {}) },
    };
    await fs.promises.mkdir(this.store.dir(id), { recursive: true });
    await this.store.writeMeta(meta);
    try {
      return await this.pull(meta);
    } catch (err) {
      await fs.promises.rm(this.store.dir(id), { recursive: true, force: true });
      throw err;
    }
  }

  // Busca en Google Drive, Dropbox, OneDrive e iCloud de esta compu la carpeta
  // compartida que corresponde a un código de invitación.
  async findByCode(code) {
    const deadline = Date.now() + 20000;
    const queue = cloudRoots().map((dir) => ({ dir, depth: 0 }));
    while (queue.length && Date.now() < deadline) {
      const { dir, depth } = queue.shift();
      const info = await readJson(path.join(dir, INFO_FILE));
      if (info && codeMatches(info.sharedId, code)) return dir;
      if (depth >= 4) continue;
      let entries = [];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || /^(node_modules|Library|AppData|\$RECYCLE\.BIN|System Volume Information|Windows|Program Files.*)$/i.test(entry.name)) continue;
        queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
      }
    }
    return null;
  }

  async joinByCode(code) {
    if (String(code || '').replace(/[^0-9a-f]/gi, '').length < 8) throw new Error('El código tiene 10 letras y números, por ejemplo 7F3A9-1C2B4.');
    const folder = await this.findByCode(code);
    if (!folder) {
      throw new Error(
        'No encontré esa carpeta en tu compu. Primero aceptá la carpeta compartida en Google Drive (si es de Drive, agregala a "Mi unidad" con "Agregar acceso directo") y esperá a que se sincronice.',
      );
    }
    return this.join(folder);
  }

  async status(meta) {
    if (!meta.shared) return null;
    const folder = meta.shared.folder;
    if (!fs.existsSync(path.join(folder, INFO_FILE))) return { available: false };
    const [info, state, lock, tunnel, me] = await Promise.all([
      readJson(path.join(folder, INFO_FILE)),
      this.current(folder).catch(() => null),
      this.lockInfo(meta).catch(() => null),
      readJson(path.join(folder, TUNNEL_FILE)),
      this.me(),
    ]);
    const hasTunnel = Boolean(tunnel && tunnel.secret);
    // Hasta la 0.5.4 se podía guardar acá la IP de Tailscale de quien lo había
    // prendido (100.64.0.0/10): con túnel del grupo, esa no es la dirección.
    const stale = hasTunnel && info && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(info.address || '');
    return {
      available: true,
      p2p: Boolean(meta.shared.p2p),
      inCloud: meta.shared.p2p || inCloud(folder),
      host: lock && !lock.saving ? lock.host : null,
      hostIsMe: Boolean(lock && lock.machineId === me.id),
      // Lo apagó y todavía está subiendo el mundo: todavía no se puede prender.
      savingBy: lock && lock.saving && lock.machineId !== me.id ? lock.host : null,
      startedAt: lock ? lock.startedAt : null,
      players: lock && Array.isArray(lock.players) ? lock.players : [],
      savedAt: state ? state.savedAt : null,
      savedBy: state ? state.savedBy : null,
      upToDate: Boolean(state && sameVersion(state, meta.shared)),
      incoming: await this.incoming(meta, folder, state).catch(() => null),
      hasTunnel,
      address: info && !stale ? info.address : null,
      bedrockAddress: info ? info.bedrockAddress || null : null,
      code: info ? inviteCode(info.sharedId) : null,
      format: state ? state.format || 1 : null,
    };
  }

  async tunnelSecret(meta) {
    if (!meta.shared) return null;
    const tunnel = await readJson(path.join(meta.shared.folder, TUNNEL_FILE));
    return tunnel && /^[0-9a-f]+$/i.test(tunnel.secret || '') ? tunnel.secret : null;
  }

  async setInfo(meta, patch) {
    const file = path.join(meta.shared.folder, INFO_FILE);
    const info = await readJson(file);
    if (!info) return;
    const changed = Object.entries(patch).some(([k, v]) => info[k] !== v);
    if (changed) await writeJson(file, { ...info, ...patch });
  }

  // ---------- Mudanza a otra compu ----------

  async requestHandoff(meta, to) {
    const me = await this.me();
    await writeJson(path.join(this.folderOf(meta), HANDOFF_FILE), { from: me.id, fromName: me.name, to: to.id, toName: to.name, at: new Date().toISOString() });
  }

  // El pedido de mudanza dirigido a esta compu (si hay uno reciente).
  async pendingHandoff(meta) {
    if (!meta.shared || !fs.existsSync(path.join(meta.shared.folder, HANDOFF_FILE))) return null;
    const data = await readJson(path.join(meta.shared.folder, HANDOFF_FILE));
    if (!data || Date.now() - Date.parse(data.at) > 15 * 60 * 1000) return null;
    const me = await this.me();
    return data.to === me.id ? data : null;
  }

  async clearHandoff(meta) {
    if (meta.shared) await fs.promises.rm(path.join(meta.shared.folder, HANDOFF_FILE), { force: true });
  }

  // Lugar nuevo de la carpeta compartida en esta compu (por ejemplo, después de
  // pasar Bloque a otra compu): se busca por el identificador del server.
  async relocate(id) {
    const meta = await this.store.get(id);
    if (!meta.shared) throw new Error('Este server no es compartido.');
    const folder = await this.findByCode(String(meta.shared.sharedId).replace(/-/g, '').slice(0, 10));
    if (!folder) throw new Error('No encontré la carpeta compartida en esta compu. Revisá que Google Drive (o la app que la sincroniza) esté abierta.');
    return this.store.setFlags(id, { shared: { ...meta.shared, folder } });
  }

  async setTunnel(meta, secret) {
    await writeJson(path.join(meta.shared.folder, TUNNEL_FILE), { secret });
    // La dirección vieja (de Tailscale o de otro túnel) ya no sirve.
    await this.setInfo(meta, { address: null, bedrockAddress: null });
  }

  // Saca el túnel del grupo: cada compu vuelve a usar su propia conexión
  // (Tailscale, directo…). Se escribe vacío en vez de borrarlo para que el
  // cambio llegue a todos por la misma sincronización que el resto.
  async clearTunnel(meta) {
    await writeJson(path.join(meta.shared.folder, TUNNEL_FILE), { secret: null });
    await this.setInfo(meta, { address: null, bedrockAddress: null });
  }

  async setAddress(meta, address, bedrockAddress) {
    const patch = { address };
    if (bedrockAddress !== undefined) patch.bedrockAddress = bedrockAddress;
    await this.setInfo(meta, patch);
  }
}

module.exports = { Shared, inviteCode, cloudRoots, INFO_FILE, excluded, beats, mergeSettings };
