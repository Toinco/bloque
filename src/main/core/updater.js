const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');

// Para borrar la descarga anterior hay que usar el fs sin el truco de Electron:
// con el normal, app.asar parece una carpeta, Electron la deja abierta y en
// Windows el borrado falla con EBUSY. Fuera de Electron (pruebas) es el mismo fs.
const rawFs = (() => {
  try {
    return require('original-fs');
  } catch {
    return fs;
  }
})();

const execFileAsync = promisify(execFile);

// Actualizaciones de Bloque entre amigos, sin servidor propio: cada compu con
// una versión más nueva deja una copia de la app en la carpeta compartida
// (bloque-app/), y las demás la encuentran ahí y se actualizan.
//
// Cada plataforma tiene su propio archivo de descripción (bloque-app/darwin-arm64.json),
// así nunca escriben dos compus el mismo archivo.

const DIR = 'bloque-app';
// Versiones de prueba ("0.4.0-beta.1"): solo las ven los amigos que eligieron
// el canal beta en los ajustes, para probarlas antes que todos.
const DIR_BETA = 'bloque-app-beta';

// Textos adentro de los scripts que instalan, tal cual (con espacios, $ o comillas).
const shText = (text) => `'${String(text).replace(/'/g, "'\\''")}'`;
const psText = (text) => `'${String(text).replace(/'/g, "''")}'`;

const isBeta = (version) => /-/.test(String(version));
const dirFor = (version) => (isBeta(version) ? DIR_BETA : DIR);

function platformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

// "0.4.0" > "0.4.0-beta.2" > "0.4.0-beta.1" > "0.3.0".
function compareVersions(a, b) {
  const [mainA, preA] = String(a).split('-');
  const [mainB, preB] = String(b).split('-');
  const pa = mainA.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = mainB.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  if (!preA && preB) return 1;
  if (preA && !preB) return -1;
  if (!preA && !preB) return 0;
  const na = parseInt((/(\d+)$/.exec(preA) || [])[1], 10) || 0;
  const nb = parseInt((/(\d+)$/.exec(preB) || [])[1], 10) || 0;
  return na - nb;
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (c) => hash.update(c))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

// Empaqueta una app ya armada (Bloque.app en Mac, la carpeta de Bloque.exe en
// Windows) y la deja en la carpeta compartida.
async function publishBuild(folder, { version, key, appPath, by }) {
  const dir = path.join(folder, dirFor(version));
  await fs.promises.mkdir(dir, { recursive: true });
  const current = await readJson(path.join(dir, `${key}.json`));
  if (current && compareVersions(current.version, version) >= 0) return false;

  const file = `Bloque-${version}-${key}.zip`;
  const tmp = path.join(dir, `${file}.subiendo`);
  await fs.promises.rm(tmp, { force: true });
  if (key.startsWith('darwin')) {
    await execFileAsync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, tmp], { maxBuffer: 16 * 1024 * 1024 });
  } else {
    await execFileAsync('tar', ['-c', '-f', tmp, '--format', 'zip', '-C', appPath, '.'], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  }
  await fs.promises.rename(tmp, path.join(dir, file));
  const info = { version, file, sha256: await sha256(path.join(dir, file)), size: (await fs.promises.stat(path.join(dir, file))).size, by, at: new Date().toISOString() };
  const jsonTmp = path.join(dir, `${key}.json.tmp`);
  await fs.promises.writeFile(jsonTmp, JSON.stringify(info, null, 2));
  await fs.promises.rename(jsonTmp, path.join(dir, `${key}.json`));
  // Las copias viejas de esta plataforma ya no hacen falta.
  for (const name of await fs.promises.readdir(dir)) {
    if (name !== file && name.endsWith(`-${key}.zip`)) await fs.promises.rm(path.join(dir, name), { force: true });
  }
  return true;
}

// La app instalada: la carpeta Bloque.app (Mac) o la de Bloque.exe (Windows).
function installedAppPath() {
  if (process.platform === 'darwin') return path.resolve(process.execPath, '..', '..', '..');
  return path.dirname(process.execPath);
}

class Updater {
  constructor({ app, dataDir, settings, machine, github }) {
    this.app = app;
    this.github = github;
    this.dataDir = dataDir;
    this.settings = settings;
    this.machine = machine;
    this.available = null;
    this.publishing = new Set();
  }

  version() {
    return this.app.getVersion();
  }

  // Si esta compu tiene una versión más nueva que la de la carpeta, la comparte.
  async publishSelf(folder) {
    if (!this.app.isPackaged || !this.settings.get().shareAppUpdates || this.publishing.has(folder)) return false;
    this.publishing.add(folder);
    try {
      const me = await this.machine();
      return await publishBuild(folder, { version: this.version(), key: platformKey(), appPath: installedAppPath(), by: me.name });
    } catch {
      return false;
    } finally {
      this.publishing.delete(folder);
    }
  }

  // Busca en las carpetas compartidas una versión más nueva para esta compu.
  async check(folders) {
    let best = null;
    const dirs = this.settings.get().updateChannel === 'beta' ? [DIR, DIR_BETA] : [DIR];
    for (const folder of folders) {
      for (const dir of dirs) {
        const info = await readJson(path.join(folder, dir, `${platformKey()}.json`));
        if (!info || compareVersions(info.version, this.version()) <= 0) continue;
        if (!fs.existsSync(path.join(folder, dir, info.file))) continue;
        if (!best || compareVersions(info.version, best.version) > 0) best = { ...info, folder, dir, beta: isBeta(info.version) };
      }
    }
    // Las versiones publicadas en el repo de GitHub.
    if (this.github) {
      const info = await this.github.latest(platformKey(), { beta: this.settings.get().updateChannel === 'beta' }).catch(() => null);
      if (info && compareVersions(info.version, this.version()) > 0 && (!best || compareVersions(info.version, best.version) > 0)) best = { ...info, beta: isBeta(info.version) };
    }
    this.available = best;
    return best;
  }

  // Copia la versión nueva, la verifica y deja preparado un script que la
  // instala apenas se cierra la app, y la vuelve a abrir.
  async install() {
    const info = this.available;
    if (!info) throw new Error('No hay ninguna actualización disponible.');
    if (!this.app.isPackaged) throw new Error('Las actualizaciones se instalan solo en la app armada (no en modo desarrollo).');
    const work = path.join(this.dataDir, 'actualizaciones');
    await rawFs.promises.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    await fs.promises.mkdir(work, { recursive: true });
    const zip = path.join(work, info.file);
    if (info.github) {
      await this.github.download(info, zip);
      if (info.sha256 && (await sha256(zip)) !== info.sha256) throw new Error('La actualización se bajó mal. Probá de nuevo.');
    } else {
      await fs.promises.copyFile(path.join(info.folder, info.dir || DIR, info.file), zip);
      if ((await sha256(zip)) !== info.sha256) throw new Error('La actualización todavía se está sincronizando. Probá en un rato.');
    }
    const extracted = path.join(work, 'nueva');
    await fs.promises.mkdir(extracted);
    const target = installedAppPath();

    if (process.platform === 'darwin') {
      await execFileAsync('ditto', ['-x', '-k', zip, extracted]);
      const appName = (await fs.promises.readdir(extracted)).find((n) => n.endsWith('.app'));
      if (!appName) throw new Error('La actualización no trae la app adentro.');
      const script = path.join(work, 'instalar.sh');
      await fs.promises.writeFile(
        script,
        [
          '#!/bin/sh',
          `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.5; done`,
          `TARGET=${shText(target)}`,
          `NEW=${shText(path.join(extracted, appName))}`,
          'rm -rf "$TARGET.viejo"',
          'if mv "$TARGET" "$TARGET.viejo" && mv "$NEW" "$TARGET"; then rm -rf "$TARGET.viejo"; else mv "$TARGET.viejo" "$TARGET" 2>/dev/null; open "$(dirname "$NEW")"; exit 1; fi',
          'xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null',
          'open "$TARGET"',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      spawn('/bin/sh', [script], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'win32') {
      await execFileAsync('tar', ['-x', '-f', zip, '-C', extracted], { windowsHide: true });
      const script = path.join(work, 'instalar.ps1');
      await fs.promises.writeFile(
        script,
        // Con la marca de UTF-8 al principio: si no, PowerShell lee mal los acentos de
        // la carpeta del usuario (C:\\Users\\José) y no instala nada.
        `\ufeff${[
          `Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue`,
          'Start-Sleep -Seconds 1',
          `Copy-Item -Path ${psText(path.join(extracted, '*'))} -Destination ${psText(target)} -Recurse -Force`,
          `Start-Process ${psText(path.join(target, 'Bloque.exe'))}`,
          '',
        ].join('\r\n')}`,
      );
      spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    } else {
      throw new Error('Las actualizaciones automáticas funcionan en Mac y Windows.');
    }
    return info;
  }
}

module.exports = { Updater, publishBuild, platformKey, compareVersions, DIR, DIR_BETA, isBeta };
