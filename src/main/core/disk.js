const fs = require('fs');
const path = require('path');
const { dirSize } = require('./world');
const { freeDiskMb } = require('./diagnose');
const { candidates } = require('./javatune');

// Pantalla de espacio en disco: cuánto ocupa cada server, sus backups y lo que
// la app guarda aparte (Java, túnel, cachés), con limpieza en un clic.

// Versiones de Java que usa algún server: la que pide y, si la prueba automática
// eligió (o está midiendo) otra, también esa.
function usedJavas(servers) {
  const used = new Set();
  for (const s of servers) {
    used.add(s.javaMajor === 16 ? 17 : s.javaMajor);
    if (s.javaOverride && s.javaOverride.major) used.add(s.javaOverride.major);
    if (s.javaTune && s.javaTune.on) for (const c of candidates(s)) used.add(c.major);
  }
  return used;
}

async function exists(dir) {
  try {
    await fs.promises.access(dir);
    return true;
  } catch {
    return false;
  }
}

async function usage(store, backups) {
  const servers = await store.list();
  const items = [];
  for (const meta of servers) {
    const backupList = await backups.list(meta.id).catch(() => []);
    items.push({
      id: meta.id,
      name: meta.name,
      server: await dirSize(store.dir(meta.id)),
      logs: (await dirSize(path.join(store.dir(meta.id), 'logs'))) + (await dirSize(path.join(store.dir(meta.id), 'crash-reports'))),
      backups: await backups.diskSize(meta.id).catch(() => 0),
      backupCount: backupList.length,
      autoBackups: backupList.filter((b) => b.auto).length,
    });
  }
  const javaDir = path.join(store.dataDir, 'java');
  const needed = usedJavas(servers);
  const javas = [];
  try {
    for (const name of await fs.promises.readdir(javaDir)) {
      const major = Number(name.split('-')[0]);
      javas.push({ name, major, size: await dirSize(path.join(javaDir, name)), used: needed.has(major) });
    }
  } catch {
    // Todavía no se bajó ninguna.
  }
  const caches = [];
  for (const [key, label] of [
    ['sync-cache', 'Índice de sincronización'],
    ['mapas', 'Mapas dibujados'],
    ['cache', 'Descargas guardadas'],
    ['clientes', 'Instaladores para amigos'],
    ['actualizaciones', 'Actualizaciones de Bloque'],
  ]) {
    const dir = path.join(store.dataDir, key);
    if (await exists(dir)) caches.push({ key, label, size: await dirSize(dir) });
  }
  return { servers: items, javas, caches, freeMb: await freeDiskMb(store.dataDir) };
}

// Limpia lo que se pidió. Nunca toca mundos ni backups hechos a mano.
async function clean(store, backups, what) {
  let freed = 0;
  if (what.oldBackups) {
    for (const meta of await store.list()) {
      const before = await backups.diskSize(meta.id).catch(() => 0);
      const autos = (await backups.list(meta.id).catch(() => [])).filter((b) => b.auto);
      for (const old of autos.slice(3)) await backups.remove(meta.id, old.file, { gc: false }).catch(() => {});
      await backups.sync.gc(backups.incDir(meta.id)).catch(() => {});
      freed += Math.max(0, before - (await backups.diskSize(meta.id).catch(() => 0)));
    }
  }
  if (what.logs) {
    for (const meta of await store.list()) {
      for (const sub of ['logs', 'crash-reports']) {
        const dir = path.join(store.dir(meta.id), sub);
        freed += await dirSize(dir);
        // En Windows, el registro del server prendido no se puede borrar.
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  if (what.unusedJava) {
    const servers = await store.list();
    const needed = usedJavas(servers);
    const javaDir = path.join(store.dataDir, 'java');
    try {
      for (const name of await fs.promises.readdir(javaDir)) {
        if (needed.has(Number(name.split('-')[0]))) continue;
        freed += await dirSize(path.join(javaDir, name));
        await fs.promises.rm(path.join(javaDir, name), { recursive: true, force: true });
      }
    } catch {
      // Nada para borrar.
    }
  }
  if (what.caches) {
    for (const key of ['sync-cache', 'clientes', 'actualizaciones', 'mapas', 'cache']) {
      const dir = path.join(store.dataDir, key);
      freed += await dirSize(dir);
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  }
  return { freed };
}

module.exports = { usage, clean };
