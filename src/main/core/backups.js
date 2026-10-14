const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

// Backups automáticos que se guardan por server. Los que hace la persona a mano
// no se borran solos.
const KEEP_AUTO = 10;
const SAVE_TIMEOUT_MS = 60000;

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

class Backups {
  constructor(store, runner) {
    this.store = store;
    this.runner = runner;
    this.root = path.join(store.dataDir, 'backups');
    this.busy = new Set();
  }

  dir(id) {
    this.store.dir(id); // valida el identificador
    return path.join(this.root, id);
  }

  async list(id) {
    const dir = this.dir(id);
    let names = [];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return [];
    }
    const items = await Promise.all(
      names
        .filter((n) => n.endsWith('.zip'))
        .map(async (file) => {
          const stat = await fs.promises.stat(path.join(dir, file));
          return { file, size: stat.size, createdAt: stat.mtime.toISOString(), auto: file.includes('-auto') };
        }),
    );
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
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
    await saved;
  }

  async create(id, { auto = false, label = '' } = {}) {
    if (this.busy.has(id)) throw new Error('Ya se está haciendo un backup de este server.');
    this.busy.add(id);
    const running = this.isRunning(id);
    try {
      if (running && this.runner.state().status !== 'running') {
        throw new Error('Esperá a que el server termine de prender o de apagarse.');
      }
      const serverDir = this.store.dir(id);
      const worlds = await worldFolders(serverDir);
      if (!worlds.length) throw new Error('Este server todavía no tiene un mundo. Prendelo una vez para crearlo.');

      const dir = this.dir(id);
      await fs.promises.mkdir(dir, { recursive: true });
      // Nunca pisa un backup existente, aunque se hagan dos en el mismo segundo.
      const base = `${stamp()}${auto ? '-auto' : ''}${label ? `-${label}` : ''}`;
      let file = `${base}.zip`;
      for (let n = 2; fs.existsSync(path.join(dir, file)); n++) file = `${base}-${n}.zip`;
      const tmp = path.join(dir, `${file}.part`);

      if (running) await this.pauseSaving();
      try {
        // El tar del sistema arma el .zip tanto en Mac como en Windows 10 o más nuevo.
        await execFileAsync('tar', ['-c', '-f', tmp, '--format', 'zip', '-C', serverDir, ...worlds], {
          maxBuffer: 16 * 1024 * 1024,
        });
      } finally {
        if (running && this.runner.proc) this.runner.sendCommand('save-on');
      }
      await fs.promises.rename(tmp, path.join(dir, file));
      if (auto) await this.prune(id);
      return (await this.list(id)).find((b) => b.file === file);
    } finally {
      this.busy.delete(id);
    }
  }

  async prune(id) {
    const autos = (await this.list(id)).filter((b) => b.auto);
    for (const old of autos.slice(KEEP_AUTO)) {
      await fs.promises.rm(path.join(this.dir(id), old.file), { force: true });
    }
  }

  // Vuelve el mundo al estado del backup. Antes guarda el mundo actual, así
  // restaurar nunca hace perder nada.
  async restore(id, file) {
    if (this.isRunning(id)) throw new Error('Apagá el server antes de restaurar un backup.');
    if (!/^[\w-]+\.zip$/.test(file)) throw new Error('Backup inválido.');
    const zip = path.join(this.dir(id), file);
    if (!fs.existsSync(zip)) throw new Error('Ese backup ya no existe.');

    const serverDir = this.store.dir(id);
    const worlds = await worldFolders(serverDir);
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
}

module.exports = { Backups, worldFolders };
