const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

// Server compartido: el server vive en una carpeta que sincroniza Google Drive,
// Dropbox, OneDrive o iCloud entre los amigos. Cada uno lo prende en su compu:
// la app trae la última versión, avisa que lo tiene prendido para que nadie
// más lo prenda a la vez, y al apagarlo sube el mundo actualizado.
//
// Nunca se juega directo sobre la carpeta sincronizada: los programas de
// sincronización pueden pisar o romper archivos que el server está escribiendo.

const INFO_FILE = 'bloque-compartido.json';
const STATE_FILE = 'estado.json';
const LOCK_FILE = 'prendido.json';
const TUNNEL_FILE = 'tunel.json';
const ARCHIVE = 'servidor.zip';
const SETTINGS_IN_ARCHIVE = 'bloque-ajustes.json';

// Si quien lo prendió deja de avisar por este tiempo, se asume que se le cortó
// la luz o internet y otro puede prenderlo.
const LOCK_STALE_MS = 3 * 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;

// Ajustes que viajan con el server (el resto, como la RAM, es de cada compu).
const SHARED_KEYS = ['name', 'onlineMode', 'showHealth', 'healthApplied', 'addons', 'loaderVersion', 'launch'];

// Lo que cada compu vuelve a descargar sola y no hace falta subir. Forge y
// NeoForge necesitan su carpeta libraries, porque la arma su instalador.
function excluded(meta) {
  const always = ['logs', 'crash-reports', '.restaurando', 'bloque.json', SETTINGS_IN_ARCHIVE];
  const regenerated = ['libraries', 'versions', 'cache', '.fabric'];
  return new Set(meta.type === 'forge' || meta.type === 'neoforge' ? always : [...always, ...regenerated]);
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
  await fs.promises.rename(tmp, file);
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

class Shared {
  constructor(store, dataDir) {
    this.store = store;
    this.dataDir = dataDir;
    this.heartbeats = new Map();
    this.machine = null;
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

  folderOf(meta) {
    if (!meta.shared || !meta.shared.folder) throw new Error('Este server no es compartido.');
    if (!fs.existsSync(path.join(meta.shared.folder, INFO_FILE))) {
      throw new Error('No encuentro la carpeta compartida. ¿Está abierto Google Drive (o la app que la sincroniza)?');
    }
    return meta.shared.folder;
  }

  async pack(meta, dest) {
    const dir = this.store.dir(meta.id);
    const skip = excluded(meta);
    const settings = Object.fromEntries(SHARED_KEYS.map((k) => [k, meta[k] === undefined ? null : meta[k]]));
    await writeJson(path.join(dir, SETTINGS_IN_ARCHIVE), settings);
    const entries = (await fs.promises.readdir(dir)).filter((name) => !skip.has(name) && !name.endsWith('.part'));
    entries.push(SETTINGS_IN_ARCHIVE);
    await execFileAsync('tar', ['-c', '-f', dest, '--format', 'zip', '-C', dir, ...new Set(entries)], {
      maxBuffer: 64 * 1024 * 1024,
    });
    await fs.promises.rm(path.join(dir, SETTINGS_IN_ARCHIVE), { force: true });
  }

  // Sube la versión local a la carpeta compartida. Si mientras tanto otro subió
  // una versión más nueva, no la pisa: guarda la propia aparte.
  async push(meta) {
    const folder = this.folderOf(meta);
    const me = await this.me();
    const state = (await readJson(path.join(folder, STATE_FILE))) || { version: 0 };
    const tmp = path.join(folder, `${ARCHIVE}.subiendo`);
    await fs.promises.rm(tmp, { force: true });
    await this.pack(meta, tmp);

    if (state.version !== meta.shared.version) {
      const safeName = me.name.replace(/[^\w-]+/g, '_');
      const conflict = `servidor-conflicto-${safeName}-${Date.now()}.zip`;
      await fs.promises.rename(tmp, path.join(folder, conflict));
      throw new Error(
        `Otra persona guardó el server mientras lo tenías prendido. Para no pisar su mundo, el tuyo quedó guardado aparte como "${conflict}" en la carpeta compartida.`,
      );
    }

    const hash = await sha256(tmp);
    const size = (await fs.promises.stat(tmp)).size;
    await fs.promises.rename(tmp, path.join(folder, ARCHIVE));
    const next = { version: state.version + 1, sha256: hash, size, savedAt: new Date().toISOString(), savedBy: me.name };
    await writeJson(path.join(folder, STATE_FILE), next);
    return this.store.setFlags(meta.id, { shared: { ...meta.shared, version: next.version } });
  }

  // Trae la última versión de la carpeta compartida, si es más nueva que la local.
  async pull(meta) {
    const folder = this.folderOf(meta);
    const state = await readJson(path.join(folder, STATE_FILE));
    if (!state) throw new Error('La carpeta compartida todavía no terminó de sincronizarse. Esperá un poco.');
    if (state.version === meta.shared.version) return meta;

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
      const merged = Object.fromEntries(Object.entries(settings).filter(([k]) => SHARED_KEYS.includes(k)));
      return this.store.setFlags(meta.id, { ...merged, shared: { ...meta.shared, version: state.version } });
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true });
    }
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
    await writeJson(path.join(folder, LOCK_FILE), { host: me.name, machineId: me.id, startedAt: now, heartbeatAt: now });
  }

  startHeartbeat(meta) {
    this.stopHeartbeat(meta.id);
    const folder = meta.shared.folder;
    const timer = setInterval(async () => {
      const me = await this.me();
      const file = path.join(folder, LOCK_FILE);
      const lock = await readJson(file);
      if (lock && lock.machineId === me.id) await writeJson(file, { ...lock, heartbeatAt: new Date().toISOString() }).catch(() => {});
    }, HEARTBEAT_MS);
    this.heartbeats.set(meta.id, timer);
  }

  stopHeartbeat(id) {
    clearInterval(this.heartbeats.get(id));
    this.heartbeats.delete(id);
  }

  async release(meta) {
    this.stopHeartbeat(meta.id);
    const me = await this.me();
    const file = path.join(meta.shared.folder, LOCK_FILE);
    const lock = await readJson(file);
    if (lock && lock.machineId === me.id) await fs.promises.rm(file, { force: true });
  }

  // Para cambios con el server apagado (lista de jugadores, mods, ajustes,
  // restaurar un backup): toma el server, trae lo último, cambia y sube.
  async withSession(id, change) {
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
  async share(id, folder, { tunnelSecret, address } = {}) {
    const meta = await this.store.get(id);
    if (meta.shared) throw new Error('Este server ya es compartido.');
    if (!folder || !fs.existsSync(folder)) throw new Error('Elegí una carpeta.');
    const existing = await readJson(path.join(folder, INFO_FILE));
    if (existing) throw new Error('Esa carpeta ya tiene otro server compartido. Elegí una carpeta vacía.');

    const info = {
      format: 1,
      sharedId: crypto.randomUUID(),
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
    const updated = await this.store.setFlags(id, { shared: { folder, sharedId: info.sharedId, version: 0 } });
    return this.push(updated);
  }

  // Suma a esta compu un server que compartió otro.
  async join(folder) {
    const info = await readJson(path.join(folder, INFO_FILE));
    if (!info) {
      throw new Error('Esa carpeta no tiene un server compartido de Bloque. Elegí la carpeta que te compartieron (puede tardar en aparecer).');
    }
    const already = (await this.store.list()).find((s) => s.shared && s.shared.sharedId === info.sharedId);
    if (already) throw new Error(`Ya tenés este server: "${already.name}".`);

    const id = `compartido-${crypto.randomBytes(3).toString('hex')}`;
    const meta = {
      id,
      name: 'Server compartido',
      type: info.type,
      mcVersion: info.mcVersion,
      releaseTime: info.releaseTime,
      javaMajor: info.javaMajor,
      ramMb: 4096,
      port: info.port || 25565,
      onlineMode: true,
      eulaAccepted: false,
      createdAt: new Date().toISOString(),
      shared: { folder, sharedId: info.sharedId, version: 0 },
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
    return {
      available: true,
      host: lock ? lock.host : null,
      hostIsMe: Boolean(lock && lock.machineId === me.id),
      savedAt: state ? state.savedAt : null,
      savedBy: state ? state.savedBy : null,
      upToDate: Boolean(state && state.version === meta.shared.version),
      hasTunnel: Boolean(tunnel && tunnel.secret),
      address: info ? info.address : null,
    };
  }

  async tunnelSecret(meta) {
    if (!meta.shared) return null;
    const tunnel = await readJson(path.join(meta.shared.folder, TUNNEL_FILE));
    return tunnel && /^[0-9a-f]+$/i.test(tunnel.secret || '') ? tunnel.secret : null;
  }

  async setAddress(meta, address) {
    const file = path.join(meta.shared.folder, INFO_FILE);
    const info = await readJson(file);
    if (info && info.address !== address) await writeJson(file, { ...info, address });
  }
}

module.exports = { Shared };
