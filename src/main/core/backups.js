const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { SyncStore, objectsSize, mirrorManifest } = require('./sync');

const execFileAsync = promisify(execFile);

// Backups del mundo. Desde Bloque 0.4 son "incrementales": usan las mismas
// piezas que la sincronización de los compartidos (cada archivo se guarda una
// sola vez, con su hash como nombre). Un backup nuevo solo agrega las regiones
// que cambiaron, así entran cientos ocupando poco. Los .zip de antes se siguen
// listando y restaurando.
//
// Los que hace la persona a mano no se borran solos.
const KEEP_AUTO = 200;
const KEEP_AUTO_ZIP = 10;
const SAVE_TIMEOUT_MS = 60000;
const INC = 'incremental';
const INC_PREFIX = 'inc:';

function stamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

// Las carpetas de mundo son las que tienen un level.dat adentro (Paper puede
// separar el Nether y el End en carpetas propias).
async function worldFolders(serverDir) {
  const entries = await fs.promises.readdir(serverDir, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(serverDir, e.name, 'level.dat')))
    .map((e) => e.name)
    .sort();
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

class Backups {
  constructor(store, runner) {
    this.store = store;
    this.runner = runner;
    this.root = path.join(store.dataDir, 'backups');
    this.busy = new Set();
    this.sync = new SyncStore(store.dataDir);
    // Se llama después de cada backup (para la captura del mapa y la nube).
    this.onCreated = null;
  }

  dir(id) {
    this.store.dir(id); // valida el identificador
    return path.join(this.root, id);
  }

  incDir(id) {
    return path.join(this.dir(id), INC);
  }

  thumbsDir(id) {
    return path.join(this.dir(id), 'capturas');
  }

  async list(id) {
    const dir = this.dir(id);
    let names = [];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return [];
    }
    const zips = await Promise.all(
      names
        .filter((n) => n.endsWith('.zip'))
        .map(async (file) => {
          const stat = await fs.promises.stat(path.join(dir, file));
          return { file, size: stat.size, added: stat.size, createdAt: stat.mtime.toISOString(), auto: file.includes('-auto'), incremental: false };
        }),
    );
    const incs = (await this.sync.listVersions(this.incDir(id))).map((v) => ({
      file: `${INC_PREFIX}${v.name}`,
      size: v.size,
      added: v.uploadedBytes,
      createdAt: v.savedAt,
      auto: v.name.includes('-auto'),
      incremental: true,
      thumb: fs.existsSync(path.join(this.thumbsDir(id), v.name.replace(/\.json$/, '.png'))),
    }));
    return [...incs, ...zips].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  // Lo que ocupan de verdad en el disco (los incrementales comparten archivos).
  async diskSize(id) {
    let total = await objectsSize(this.incDir(id));
    const dir = this.dir(id);
    try {
      for (const name of await fs.promises.readdir(dir)) {
        if (name.endsWith('.zip')) total += (await fs.promises.stat(path.join(dir, name))).size;
      }
    } catch {
      // Sin backups.
    }
    return total;
  }

  isRunning(id) {
    return this.runner.state().serverId === id && Boolean(this.runner.proc);
  }

  // Con el server prendido hay que pedirle que guarde todo y que deje de
  // escribir el mundo mientras se copia, o el backup puede quedar dañado.
  async pauseSaving() {
    this.runner.sendCommand('save-off');
    const saved = this.runner.waitForLine(/Saved the (game|world)|All dimensions are saved/i, SAVE_TIMEOUT_MS);
    this.runner.sendCommand('save-all flush');
    try {
      await saved;
    } catch (err) {
      // Si no confirmó, el guardado automático tiene que volver a quedar prendido.
      if (this.runner.proc) this.runner.sendCommand('save-on');
      throw err;
    }
  }

  async create(id, { auto = false, label = '', onProgress } = {}) {
    if (this.busy.has(id)) throw new Error('Ya se está haciendo un backup de este server.');
    this.busy.add(id);
    const running = this.isRunning(id);
    let entry;
    try {
      if (running && this.runner.state().status !== 'running') {
        throw new Error('Esperá a que el server termine de prender o de apagarse.');
      }
      const serverDir = this.store.dir(id);
      const worlds = await worldFolders(serverDir);
      if (!worlds.length) throw new Error('Este server todavía no tiene un mundo. Prendelo una vez para crearlo.');

      const folder = this.incDir(id);
      await fs.promises.mkdir(folder, { recursive: true });
      const base = `${stamp()}${auto ? '-auto' : ''}${label ? `-${label}` : ''}`;
      let name = `${base}.json`;
      for (let n = 2; fs.existsSync(path.join(folder, 'versiones', name)); n++) name = `${base}-${n}.json`;

      if (running) await this.pauseSaving();
      try {
        await this.sync.upload(folder, serverDir, `${id}.backup`, { only: new Set(worlds) }, { savedAt: new Date().toISOString(), savedBy: label || (auto ? 'automático' : 'a mano'), worlds }, name, onProgress);
      } finally {
        if (running && this.runner.proc) this.runner.sendCommand('save-on');
      }
      if (auto) await this.prune(id);
      entry = (await this.list(id)).find((b) => b.file === `${INC_PREFIX}${name}`);
    } finally {
      this.busy.delete(id);
    }
    if (entry && this.onCreated) Promise.resolve(this.onCreated(id, entry)).catch(() => {});
    return entry;
  }

  async prune(id) {
    const list = await this.list(id);
    const autoInc = list.filter((b) => b.auto && b.incremental);
    for (const old of autoInc.slice(KEEP_AUTO)) await this.remove(id, old.file, { gc: false });
    const autoZip = list.filter((b) => b.auto && !b.incremental);
    for (const old of autoZip.slice(KEEP_AUTO_ZIP)) await fs.promises.rm(path.join(this.dir(id), old.file), { force: true });
    await this.sync.gc(this.incDir(id));
  }

  // Borra un backup (y, si es incremental, los archivos que ya nadie usa).
  async remove(id, file, { gc = true } = {}) {
    if (file.startsWith(INC_PREFIX)) {
      const name = path.basename(file.slice(INC_PREFIX.length));
      await this.sync.removeManifest(this.incDir(id), name);
      await fs.promises.rm(path.join(this.thumbsDir(id), name.replace(/\.json$/, '.png')), { force: true });
      // Con un backup en marcha no se limpia: puede estar por usar uno de esos archivos.
      if (gc && !this.busy.has(id)) await this.sync.gc(this.incDir(id));
      return;
    }
    if (!/^[\w-]+\.zip$/.test(file)) throw new Error('Backup inválido.');
    await fs.promises.rm(path.join(this.dir(id), file), { force: true });
  }

  // Vuelve el mundo al estado del backup. Antes guarda el mundo actual, así
  // restaurar nunca hace perder nada.
  async restore(id, file, { from } = {}) {
    if (this.isRunning(id)) throw new Error('Apagá el server antes de restaurar un backup.');
    const serverDir = this.store.dir(id);
    const worlds = await worldFolders(serverDir);

    if (file.startsWith(INC_PREFIX)) {
      const name = path.basename(file.slice(INC_PREFIX.length));
      const folder = from || this.incDir(id);
      const manifest = await this.sync.manifest(folder, name);
      if (!manifest) throw new Error('Ese backup ya no existe.');
      if (worlds.length) await this.create(id, { label: 'antes-de-restaurar' });
      const keep = new Set([...worlds, ...(manifest.worlds || Object.keys(manifest.files).map((rel) => rel.split('/')[0]))]);
      await this.sync.download(folder, serverDir, `${id}.backup`, { only: keep }, manifest);
      return;
    }

    if (!/^[\w-]+\.zip$/.test(file)) throw new Error('Backup inválido.');
    const zip = path.join(this.dir(id), file);
    if (!fs.existsSync(zip)) throw new Error('Ese backup ya no existe.');
    if (worlds.length) await this.create(id, { label: 'antes-de-restaurar' });

    const staging = path.join(serverDir, '.restaurando');
    await fs.promises.rm(staging, { recursive: true, force: true });
    await fs.promises.mkdir(staging);
    try {
      await execFileAsync('tar', ['-x', '-f', zip, '-C', staging]);
      const restored = await worldFolders(staging);
      if (!restored.length) throw new Error('El backup no tiene ningún mundo adentro.');
      for (const name of worlds) await fs.promises.rm(path.join(serverDir, name), { recursive: true, force: true });
      for (const name of restored) await fs.promises.rename(path.join(staging, name), path.join(serverDir, name));
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true });
    }
  }

  // ---------- Backups en la nube ----------
  //
  // La "nube" es una carpeta de Google Drive, Dropbox, OneDrive o iCloud en
  // esta compu: la app copia ahí los backups (solo lo que falta) y el programa
  // de la nube los sube.

  cloudFolder(meta) {
    const folder = meta && meta.cloudBackup && meta.cloudBackup.folder;
    if (!folder) return null;
    return path.join(folder, `${meta.name.replace(/[\\/:*?"<>|]/g, '').trim() || 'server'}-${meta.id.slice(-6)}`);
  }

  // Copia a la nube los backups que falten y saca los que ya no están acá.
  async mirror(meta) {
    const target = this.cloudFolder(meta);
    if (!target) return { copied: 0 };
    if (!fs.existsSync(meta.cloudBackup.folder)) throw new Error('No encuentro la carpeta de la nube. ¿Está abierto Google Drive (o la app que la sincroniza)?');
    const local = this.incDir(meta.id);
    const mine = (await this.sync.listVersions(local)).map((v) => v.name);
    const theirs = new Set((await this.sync.listVersions(target)).map((v) => v.name));
    let copied = 0;
    for (const name of mine) {
      if (theirs.has(name)) continue;
      copied += await mirrorManifest(local, target, name);
    }
    // En la nube se guardan los mismos que acá (más los que se hayan hecho en otra compu).
    const autos = [...theirs].filter((n) => n.includes('-auto') && !mine.includes(n)).sort();
    for (const old of autos.slice(0, Math.max(0, autos.length - 20))) await this.sync.removeManifest(target, old);
    await this.sync.gc(target);
    return { copied, folder: target };
  }

  async listCloud(meta) {
    const target = this.cloudFolder(meta);
    if (!target || !fs.existsSync(target)) return [];
    return (await this.sync.listVersions(target)).map((v) => ({ file: `${INC_PREFIX}${v.name}`, size: v.size, createdAt: v.savedAt, auto: v.name.includes('-auto'), incremental: true, cloud: true }));
  }

  async readManifest(id, file) {
    if (!file.startsWith(INC_PREFIX)) return null;
    return readJson(path.join(this.incDir(id), 'versiones', path.basename(file.slice(INC_PREFIX.length))));
  }
}

module.exports = { Backups, worldFolders, INC_PREFIX };
