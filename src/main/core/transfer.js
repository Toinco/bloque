const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

// Pasar Bloque a otra compu: exporta un archivo .bloque (un zip) con los
// ajustes de la app, el túnel y los servers. Se puede elegir llevar solo la
// configuración (rápido) o también los mundos y los backups.
//
// La identidad de la compu (compu.json) no se lleva: la compu nueva es otra
// compu para los servers compartidos.

const FORMAT = 1;
// Lo que pesa y se puede volver a bajar: no se lleva nunca.
// Lo que no está en ningún otro lado: sin esto se perdían las marcas del mapa y
// las fotos al cambiar de compu.
const DATA_DIRS = ['bots', 'grupo', 'actividad', 'salud', 'mapa-privado', 'fotos', 'fotos-privadas'];
const ALWAYS_SKIP = new Set(['libraries', 'versions', 'cache', '.fabric', 'logs', 'crash-reports', 'bluemap']);

// Forge y NeoForge arrancan desde libraries, que arma su instalador: sin esa
// carpeta, en la otra compu no prenden.
async function copyServer(src, dest, withWorlds, type) {
  const keep = type === 'forge' || type === 'neoforge' ? new Set(['libraries']) : new Set();
  await fs.promises.mkdir(dest, { recursive: true });
  for (const entry of await fs.promises.readdir(src, { withFileTypes: true })) {
    if (ALWAYS_SKIP.has(entry.name) && !keep.has(entry.name)) continue;
    const from = path.join(src, entry.name);
    if (entry.isDirectory()) {
      const isWorld = fs.existsSync(path.join(from, 'level.dat'));
      if (isWorld && !withWorlds) continue;
      await fs.promises.cp(from, path.join(dest, entry.name), { recursive: true });
    } else {
      await fs.promises.copyFile(from, path.join(dest, entry.name));
    }
  }
}

async function exportAll(dataDir, dest, { withWorlds = false, withBackups = false, withTunnel = true } = {}) {
  const work = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bloque-exportar-'));
  try {
    const root = path.join(work, 'bloque');
    await fs.promises.mkdir(root);
    let servers = 0;
    for (const file of ['ajustes.json']) {
      if (fs.existsSync(path.join(dataDir, file))) await fs.promises.copyFile(path.join(dataDir, file), path.join(root, file));
    }
    if (withTunnel && fs.existsSync(path.join(dataDir, 'playit', 'secret.txt'))) {
      await fs.promises.mkdir(path.join(root, 'playit'));
      await fs.promises.copyFile(path.join(dataDir, 'playit', 'secret.txt'), path.join(root, 'playit', 'secret.txt'));
    }
    for (const dir of DATA_DIRS) {
      if (fs.existsSync(path.join(dataDir, dir))) await fs.promises.cp(path.join(dataDir, dir), path.join(root, dir), { recursive: true });
    }
    const serversDir = path.join(dataDir, 'servers');
    for (const name of await fs.promises.readdir(serversDir).catch(() => [])) {
      if (!fs.existsSync(path.join(serversDir, name, 'bloque.json'))) continue;
      const meta = JSON.parse(await fs.promises.readFile(path.join(serversDir, name, 'bloque.json'), 'utf8'));
      // Los compartidos se vuelven a bajar de la carpeta compartida: solo va su ficha.
      if (meta.shared) {
        await fs.promises.mkdir(path.join(root, 'servers', name), { recursive: true });
        await fs.promises.copyFile(path.join(serversDir, name, 'bloque.json'), path.join(root, 'servers', name, 'bloque.json'));
      } else {
        await copyServer(path.join(serversDir, name), path.join(root, 'servers', name), withWorlds, meta.type);
      }
      if (withBackups && fs.existsSync(path.join(dataDir, 'backups', name))) await fs.promises.cp(path.join(dataDir, 'backups', name), path.join(root, 'backups', name), { recursive: true });
      servers++;
    }
    await fs.promises.writeFile(path.join(root, 'exportado.json'), JSON.stringify({ format: FORMAT, at: new Date().toISOString(), from: os.hostname(), withWorlds, withBackups, servers }, null, 2));
    await fs.promises.rm(dest, { force: true });
    await execFileAsync('tar', ['-c', '-f', dest, '--format', 'zip', '-C', work, 'bloque'], { maxBuffer: 16 * 1024 * 1024 });
    return { servers, size: (await fs.promises.stat(dest)).size };
  } finally {
    await fs.promises.rm(work, { recursive: true, force: true });
  }
}

// Trae un .bloque: suma los servers que no están (los que ya están se dejan
// como están) y, si se pide, los ajustes y el túnel.
async function importAll(dataDir, file, { settings = true, tunnel = true } = {}) {
  const work = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bloque-importar-'));
  try {
    await execFileAsync('tar', ['-x', '-f', file, '-C', work], { maxBuffer: 16 * 1024 * 1024 });
    const root = path.join(work, 'bloque');
    const info = JSON.parse(await fs.promises.readFile(path.join(root, 'exportado.json'), 'utf8').catch(() => 'null'));
    if (!info || info.format > FORMAT) throw new Error('Ese archivo no es una exportación de Bloque (o es de una versión más nueva).');
    const added = [];
    const skipped = [];
    const shared = [];
    for (const name of await fs.promises.readdir(path.join(root, 'servers')).catch(() => [])) {
      if (!/^[a-z0-9-]+$/.test(name)) continue;
      const dest = path.join(dataDir, 'servers', name);
      if (fs.existsSync(dest)) {
        skipped.push(name);
        continue;
      }
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.cp(path.join(root, 'servers', name), dest, { recursive: true });
      const meta = JSON.parse(await fs.promises.readFile(path.join(dest, 'bloque.json'), 'utf8'));
      if (meta.shared) {
        // La carpeta compartida puede estar en otro lugar en esta compu: se busca después.
        meta.shared = { ...meta.shared, version: 0, needsRelocate: true };
        await fs.promises.writeFile(path.join(dest, 'bloque.json'), JSON.stringify(meta, null, 2));
        shared.push(meta.name);
      }
      if (fs.existsSync(path.join(root, 'backups', name))) await fs.promises.cp(path.join(root, 'backups', name), path.join(dataDir, 'backups', name), { recursive: true });
      added.push(meta.name);
    }
    if (settings && fs.existsSync(path.join(root, 'ajustes.json'))) await fs.promises.copyFile(path.join(root, 'ajustes.json'), path.join(dataDir, 'ajustes.json'));
    if (tunnel && fs.existsSync(path.join(root, 'playit', 'secret.txt'))) {
      await fs.promises.mkdir(path.join(dataDir, 'playit'), { recursive: true });
      await fs.promises.copyFile(path.join(root, 'playit', 'secret.txt'), path.join(dataDir, 'playit', 'secret.txt'));
    }
    for (const dir of DATA_DIRS) {
      if (fs.existsSync(path.join(root, dir))) await fs.promises.cp(path.join(root, dir), path.join(dataDir, dir), { recursive: true, force: false, errorOnExist: false });
    }
    return { added, skipped, shared, withWorlds: info.withWorlds };
  } finally {
    await fs.promises.rm(work, { recursive: true, force: true });
  }
}

module.exports = { exportAll, importAll };
