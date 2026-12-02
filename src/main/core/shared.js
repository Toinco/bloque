const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const { SyncStore, manifestName } = require('./sync');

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

// ¿Esta compu tiene justo la versión que dice la carpeta?
function sameVersion(state, mine) {
  return state.version === mine.version && (!state.rev || !mine.rev || state.rev === mine.rev);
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
    this.machine = { id: info.id, name: info.name || defaultMachineName() };
    return this.machine;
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

  // Sube la versión local a la carpeta compartida. Si mientras tanto otro subió
  // una versión más nueva, no la pisa: guarda la propia aparte, como conflicto.
  async push(meta, onProgress) {
    const folder = this.folderOf(meta);
    const me = await this.me();
    const state = (await readJson(path.join(folder, STATE_FILE))) || { version: 0 };
    const info = { savedAt: new Date().toISOString(), savedBy: me.name, settings: this.sharedSettings(meta) };
    const dir = this.store.dir(meta.id);

    if (!sameVersion(state, meta.shared)) {
      await this.saveConflict(meta, folder, onProgress);
      throw new Error(
        'Otra persona guardó el server mientras lo tenías prendido. Para no pisar su mundo, el tuyo quedó guardado aparte: lo podés recuperar desde Historial de versiones.',
      );
    }

    const version = state.version + 1;
    const rev = crypto.randomUUID();
    const name = manifestName(version);
    const manifest = await this.sync.upload(folder, dir, meta.id, excluded(meta), { ...info, version, rev }, name, onProgress);
    await writeJson(path.join(folder, STATE_FILE), {
      format: FORMAT,
      version,
      rev,
      manifest: name,
      size: manifest.size,
      savedAt: info.savedAt,
      savedBy: me.name,
    });
    // El .zip del formato viejo ya no hace falta.
    await fs.promises.rm(path.join(folder, ARCHIVE), { force: true });
    await this.setInfo(meta, { format: FORMAT, mcVersion: meta.mcVersion, releaseTime: meta.releaseTime, javaMajor: meta.javaMajor });
    await this.sync.prune(folder).catch(() => {});
    this.hurry(meta);
    return this.store.setFlags(meta.id, { shared: { ...meta.shared, version, rev } });
  }

  // Trae la última versión de la carpeta compartida, si es más nueva que la local.
  async pull(meta, onProgress) {
    const folder = this.folderOf(meta);
    const state = await readJson(path.join(folder, STATE_FILE));
    if (!state) throw new Error('La carpeta compartida todavía no terminó de sincronizarse. Esperá un poco.');
    if (sameVersion(state, meta.shared)) return meta;
    // Dos compus guardaron sin verse (una estaba sin internet): antes de traer
    // la del grupo, la de esta compu se guarda en el historial.
    const forked = meta.shared.rev && state.rev && meta.shared.rev !== state.rev && state.version <= meta.shared.version;
    if (forked) await this.saveConflict(meta, folder, onProgress);
    if ((state.format || 1) < 2) return this.pullZip(meta, folder, state);
    if (state.format > FORMAT) throw new Error('Este server se guardó con una versión más nueva de Bloque. Actualizá la app.');

    const manifest = await this.sync.manifest(folder, state.manifest || manifestName(state.version), state.rev);
    if (!manifest) throw new Error('La carpeta compartida todavía no terminó de sincronizarse. Esperá un poco y probá de nuevo.');
    await fs.promises.mkdir(this.store.dir(meta.id), { recursive: true });
    await this.sync.download(folder, this.store.dir(meta.id), meta.id, excluded(meta), manifest, onProgress);
    return this.applySettings(meta, manifest.settings, state.version, state.rev);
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

  async applySettings(meta, settings, version, rev) {
    const merged = Object.fromEntries(Object.entries(settings || {}).filter(([k]) => SHARED_KEYS.includes(k)));
    return this.store.setFlags(meta.id, { ...merged, shared: { ...meta.shared, version, rev: rev || null } });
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
    const state = await readJson(path.join(folder, STATE_FILE));
    const list = await this.sync.listVersions(folder);
    return list.map((v) => ({ ...v, current: Boolean(state && v.version === state.version && (!state.rev || !v.rev || v.rev === state.rev)) }));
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
      throw new Error(`Lo tiene prendido ${lock.host}. Cuando lo apague, vas a poder prenderlo vos.`);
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
      if (lock && lock.machineId === me.id) await writeJson(file, { ...lock, ...extra(), heartbeatAt: new Date().toISOString() }).catch(() => {});
    };
    const timer = setInterval(() => beat().catch(() => {}), HEARTBEAT_MS);
    const entry = { timer, beat, on: true, idle: () => last.catch(() => {}) };
    this.heartbeats.set(meta.id, entry);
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
      readJson(path.join(folder, STATE_FILE)),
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
      host: lock ? lock.host : null,
      hostIsMe: Boolean(lock && lock.machineId === me.id),
      startedAt: lock ? lock.startedAt : null,
      players: lock && Array.isArray(lock.players) ? lock.players : [],
      savedAt: state ? state.savedAt : null,
      savedBy: state ? state.savedBy : null,
      upToDate: Boolean(state && sameVersion(state, meta.shared)),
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

  async setAddress(meta, address, bedrockAddress) {
    const patch = { address };
    if (bedrockAddress !== undefined) patch.bedrockAddress = bedrockAddress;
    await this.setInfo(meta, patch);
  }
}

module.exports = { Shared, inviteCode, cloudRoots, INFO_FILE, excluded };
