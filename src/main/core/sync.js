const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

// Sincronización por partes de un server compartido (formato 2).
//
// En vez de subir un .zip enorme con todo el server cada vez, cada archivo se
// guarda una sola vez en la carpeta compartida, con su hash como nombre
// (objetos/ab/abcdef…). Cada versión del server es una lista que dice qué
// archivo va en cada ruta (versiones/000012.json). Al apagar solo se suben los
// archivos que cambiaron: normalmente unas pocas regiones del mundo. Y como
// las listas viejas se guardan, se puede volver a cualquier versión reciente.

const OBJECTS = 'objetos';
const VERSIONS = 'versiones';
const KEEP_VERSIONS = 15;
const RECENT_MS = 24 * 3600 * 1000;
// Lo que ya viene comprimido no se vuelve a comprimir.
const RAW_EXT = new Set(['.mca', '.mcc', '.jar', '.zip', '.png', '.gz', '.dat', '.ogg', '.jpg']);

function padVersion(n) {
  return String(n).padStart(6, '0');
}

function manifestName(n) {
  return `${padVersion(n)}.json`;
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function writeJson(file, data) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(data));
  await fs.promises.rename(tmp, file);
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

// Qué carpetas de primer nivel entran: un Set con las que se saltean, o
// { only: Set } con las únicas que entran (los backups solo llevan los mundos).
function topFilter(spec) {
  if (spec && spec.only) return (name) => spec.only.has(name);
  const skip = spec || new Set();
  return (name) => !skip.has(name);
}

// Recorre la carpeta del server y devuelve { rutaRelativa: { size, mtimeMs } },
// salteando lo que no se sincroniza.
async function walk(root, skipTop) {
  const included = topFilter(skipTop);
  const files = {};
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    let entries = [];
    try {
      entries = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (!rel && !included(entry.name)) continue;
      if (entry.name === 'session.lock' || entry.name.endsWith('.part') || entry.name === '.DS_Store') continue;
      if (entry.isDirectory()) stack.push(childRel);
      else if (entry.isFile()) {
        // Con el server prendido, un archivo temporal puede desaparecer en el medio.
        const stat = await fs.promises.stat(path.join(root, childRel)).catch(() => null);
        if (stat) files[childRel] = { size: stat.size, mtimeMs: Math.floor(stat.mtimeMs) };
      }
    }
  }
  return files;
}

class SyncCache {
  constructor(dataDir, id) {
    this.file = path.join(dataDir, 'sync-cache', `${String(id).replace(/[^\w.-]/g, '_')}.json`);
    this.data = null;
  }

  async load() {
    this.data = (await readJson(this.file)) || {};
    return this;
  }

  async save() {
    await writeJson(this.file, this.data);
  }

  // Hash de un archivo; solo se recalcula si cambió el tamaño o la fecha.
  async hash(root, rel, info) {
    const cached = this.data[rel];
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.h;
    const h = await hashFile(path.join(root, rel));
    this.data[rel] = { size: info.size, mtimeMs: info.mtimeMs, h };
    return h;
  }

  forget(rel) {
    delete this.data[rel];
  }

  prune(keep) {
    for (const rel of Object.keys(this.data)) if (!keep.has(rel)) delete this.data[rel];
  }
}

function objectPaths(folder, h) {
  const dir = path.join(folder, OBJECTS, h.slice(0, 2));
  return { raw: path.join(dir, h), gz: path.join(dir, `${h}.gz`) };
}

// Contenido de un objeto (ya descomprimido), o null si todavía no llegó.
async function readObject(folder, h) {
  const { raw, gz } = objectPaths(folder, h);
  try {
    if (fs.existsSync(gz)) return zlib.gunzipSync(await fs.promises.readFile(gz));
    if (fs.existsSync(raw)) return await fs.promises.readFile(raw);
  } catch {
    // A medio llegar.
  }
  return null;
}

// ¿Están todos los archivos de esta versión en la carpeta compartida?
function manifestComplete(folder, manifest) {
  return Object.values((manifest && manifest.files) || {}).every(({ h }) => objectExists(folder, h));
}

// Cuánto falta que llegue de una versión: bytes (sin comprimir) de los archivos
// cuyo objeto todavía no está en la carpeta compartida.
function manifestMissing(folder, manifest) {
  let missing = 0;
  let total = 0;
  let files = 0;
  for (const { h, s } of Object.values((manifest && manifest.files) || {})) {
    total += s || 0;
    if (objectExists(folder, h)) continue;
    missing += s || 0;
    files++;
  }
  return { missing, total, files };
}

function objectExists(folder, h) {
  const { raw, gz } = objectPaths(folder, h);
  return fs.existsSync(raw) || fs.existsSync(gz);
}

// Guarda un archivo y devuelve el hash de lo que de verdad se copió: si cambió
// mientras se copiaba (server prendido), no queda guardado con un hash ajeno.
async function uploadObject(folder, file, h) {
  const compress = !RAW_EXT.has(path.extname(file).toLowerCase());
  const tmp = path.join(folder, OBJECTS, h.slice(0, 2), `${h}${compress ? '.gz' : ''}.subiendo`);
  await fs.promises.mkdir(path.dirname(tmp), { recursive: true });
  const hash = crypto.createHash('sha256');
  let size = 0;
  const tap = new Transform({
    transform(chunk, _enc, done) {
      hash.update(chunk);
      size += chunk.length;
      done(null, chunk);
    },
  });
  await pipeline([fs.createReadStream(file), tap, ...(compress ? [zlib.createGzip({ level: 6 })] : []), fs.createWriteStream(tmp)]);
  const real = hash.digest('hex');
  const { raw, gz } = objectPaths(folder, real);
  const dest = compress ? gz : raw;
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  await fs.promises.rename(tmp, dest);
  return { h: real, size };
}

// Copia un objeto de la carpeta compartida a un archivo local, verificando que
// llegó completo (el programa de sincronización puede no haber terminado).
async function downloadObject(folder, h, dest) {
  const { raw, gz } = objectPaths(folder, h);
  const source = fs.existsSync(gz) ? gz : fs.existsSync(raw) ? raw : null;
  if (!source) return false;
  const hash = crypto.createHash('sha256');
  const tap = new Transform({
    transform(chunk, _enc, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  try {
    const streams = [fs.createReadStream(source)];
    if (source === gz) streams.push(zlib.createGunzip());
    await pipeline(...streams, tap, fs.createWriteStream(dest));
  } catch {
    await fs.promises.rm(dest, { force: true });
    return false;
  }
  if (hash.digest('hex') !== h) {
    await fs.promises.rm(dest, { force: true });
    return false;
  }
  return true;
}

class SyncStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
  }

  // Sube la carpeta del server como una versión nueva. Devuelve la lista
  // guardada. `name` es el nombre del archivo de la lista (versión o conflicto).
  async upload(folder, serverDir, id, skipTop, manifestInfo, name, onProgress = () => {}) {
    const cache = await new SyncCache(this.dataDir, id).load();
    const files = await walk(serverDir, skipTop);
    const entries = Object.entries(files);
    const manifest = { ...manifestInfo, files: {} };
    let uploaded = 0;
    let uploadedBytes = 0;
    let done = 0;
    for (const [rel, info] of entries) {
      try {
        let h = await cache.hash(serverDir, rel, info);
        if (!objectExists(folder, h)) {
          const real = await uploadObject(folder, path.join(serverDir, rel), h);
          if (real.h !== h) {
            h = real.h;
            info.size = real.size;
            cache.forget(rel);
          }
          uploaded++;
          uploadedBytes += info.size;
        }
        manifest.files[rel] = { h, s: info.size };
      } catch (err) {
        // Se borró después de listarlo: no forma parte de esta versión.
        if (err.code !== 'ENOENT' || fs.existsSync(path.join(serverDir, rel))) throw err;
        delete files[rel];
        cache.forget(rel);
      }
      done++;
      if (done % 25 === 0) onProgress({ done, total: entries.length });
    }
    cache.prune(new Set(Object.keys(files)));
    await cache.save();
    const saved = Object.values(manifest.files);
    manifest.size = saved.reduce((sum, f) => sum + f.s, 0);
    manifest.count = saved.length;
    manifest.uploaded = uploaded;
    manifest.uploadedBytes = uploadedBytes;
    await writeJson(path.join(folder, VERSIONS, name), manifest);
    return manifest;
  }

  // Con `rev`, la lista de esa versión exacta: si dos compus guardaron la misma
  // versión sin verse, la otra queda con un nombre de conflicto.
  async manifest(folder, name, rev) {
    const manifest = await readJson(path.join(folder, VERSIONS, name));
    if (!rev || (manifest && (!manifest.rev || manifest.rev === rev))) return manifest;
    const stem = name.replace(/\.json$/, '');
    for (const other of await fs.promises.readdir(path.join(folder, VERSIONS)).catch(() => [])) {
      if (!other.startsWith(`${stem}.sync-conflict-`)) continue;
      const m = await readJson(path.join(folder, VERSIONS, other));
      if (m && m.rev === rev) return m;
    }
    return null;
  }

  // Deja la carpeta local igual a la lista: baja lo que cambió y borra lo que
  // ya no está. Primero baja todo a una carpeta aparte; si algo no terminó de
  // sincronizarse, no toca nada.
  async download(folder, serverDir, id, skipTop, manifest, onProgress = () => {}) {
    const cache = await new SyncCache(this.dataDir, id).load();
    const local = await walk(serverDir, skipTop);
    const staging = path.join(path.dirname(serverDir), `.${path.basename(serverDir)}-bajando`);
    await fs.promises.rm(staging, { recursive: true, force: true });
    await fs.promises.mkdir(staging, { recursive: true });
    try {
      const changed = [];
      const entries = Object.entries(manifest.files);
      let done = 0;
      for (const [rel, { h }] of entries) {
        // Una lista mal hecha no puede escribir afuera de la carpeta del server (ni
        // en Windows, donde también separa la barra invertida).
        if (rel.split(/[\\/]/).some((part) => part === '..' || part === '') || path.isAbsolute(rel) || path.win32.isAbsolute(rel) || /^[a-z]:/i.test(rel)) continue;
        const have = local[rel] ? await cache.hash(serverDir, rel, local[rel]) : null;
        if (have !== h) {
          const ok = await downloadObject(folder, h, path.join(staging, rel));
          if (!ok) {
            throw new Error(
              `No tenés la última copia del server (la guardó ${manifest.savedBy || 'otra persona'}). Esperá a que se descargue y después prendelo.`,
            );
          }
          changed.push(rel);
        }
        done++;
        if (done % 50 === 0) onProgress({ done, total: entries.length });
      }
      for (const rel of changed) {
        const dest = path.join(serverDir, rel);
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        await fs.promises.rm(dest, { recursive: true, force: true });
        await fs.promises.rename(path.join(staging, rel), dest);
      }
      for (const rel of Object.keys(local)) {
        if (!manifest.files[rel]) await fs.promises.rm(path.join(serverDir, rel), { force: true });
      }
      await removeEmptyDirs(serverDir, skipTop);
      cache.prune(new Set(Object.keys(manifest.files)));
      await cache.save();
      return { changed: changed.length };
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true });
    }
  }

  async listVersions(folder) {
    let names = [];
    try {
      names = await fs.promises.readdir(path.join(folder, VERSIONS));
    } catch {
      return [];
    }
    const items = await Promise.all(
      names
        .filter((n) => n.endsWith('.json'))
        .map(async (name) => {
          const m = await readJson(path.join(folder, VERSIONS, name));
          if (!m) return null;
          return {
            name,
            version: m.version || null,
            conflict: name.startsWith('conflicto-') || /\.sync-conflict-/.test(name),
            rev: m.rev || null,
            savedAt: m.savedAt,
            savedBy: m.savedBy,
            size: m.size || 0,
            count: m.count || 0,
            uploadedBytes: m.uploadedBytes || 0,
          };
        }),
    );
    return items.filter(Boolean).sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
  }

  // Se queda con las últimas versiones (y los conflictos) y borra los objetos
  // que ya no usa ninguna.
  async prune(folder) {
    const dir = path.join(folder, VERSIONS);
    let names = [];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return;
    }
    const numbered = names.filter((n) => /^\d+\.json$/.test(n)).sort();
    // Los conflictos, del más viejo al más nuevo (el nombre empieza con el de la compu).
    const conflicts = (await this.listVersions(folder)).filter((v) => v.conflict).map((v) => v.name).reverse();
    for (const old of numbered.slice(0, Math.max(0, numbered.length - KEEP_VERSIONS))) await fs.promises.rm(path.join(dir, old), { force: true });
    for (const old of conflicts.slice(0, Math.max(0, conflicts.length - 5))) await fs.promises.rm(path.join(dir, old), { force: true });
    await this.gc(folder);
  }

  async removeManifest(folder, name) {
    await fs.promises.rm(path.join(folder, VERSIONS, path.basename(name)), { force: true });
  }

  // Borra los objetos que ya no usa ninguna lista.
  async gc(folder) {
    const dir = path.join(folder, VERSIONS);
    const used = new Set();
    let listed = [];
    try {
      listed = await fs.promises.readdir(dir);
    } catch {
      return;
    }
    for (const name of listed) {
      const m = await readJson(path.join(dir, name));
      if (!m || !m.files) {
        // Una lista que no se puede leer puede estar a medio sincronizar: no se borra nada.
        if (name.endsWith('.json')) return;
        continue;
      }
      for (const { h } of Object.values(m.files)) used.add(h);
    }
    const objects = path.join(folder, OBJECTS);
    let prefixes = [];
    try {
      prefixes = await fs.promises.readdir(objects);
    } catch {
      return;
    }
    for (const prefix of prefixes) {
      let files = [];
      try {
        files = await fs.promises.readdir(path.join(objects, prefix));
      } catch {
        continue;
      }
      for (const file of files) {
        const h = file.replace(/\.gz$/, '').replace(/\.subiendo$/, '');
        const stale = file.endsWith('.subiendo');
        // Uno recién llegado puede ser de una versión cuya lista todavía no llegó.
        const stat = await fs.promises.stat(path.join(objects, prefix, file)).catch(() => null);
        if (!stat || Date.now() - stat.mtimeMs < RECENT_MS) continue;
        if (stale || !used.has(h)) await fs.promises.rm(path.join(objects, prefix, file), { force: true });
      }
    }
  }
}

async function removeEmptyDirs(root, skipTop, rel = '') {
  const included = topFilter(skipTop);
  let entries = [];
  try {
    entries = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return false;
  }
  let empty = true;
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (!rel && !included(entry.name)) {
      empty = false;
      continue;
    }
    if (entry.isDirectory()) {
      const childEmpty = await removeEmptyDirs(root, skipTop, childRel);
      if (childEmpty) await fs.promises.rmdir(path.join(root, childRel)).catch(() => {});
      else empty = false;
    } else {
      empty = false;
    }
  }
  return empty && rel !== '';
}

// Bytes que ocupan los objetos guardados en una carpeta.
async function objectsSize(folder) {
  let total = 0;
  let prefixes = [];
  try {
    prefixes = await fs.promises.readdir(path.join(folder, OBJECTS));
  } catch {
    return 0;
  }
  for (const prefix of prefixes) {
    let files = [];
    try {
      files = await fs.promises.readdir(path.join(folder, OBJECTS, prefix));
    } catch {
      continue;
    }
    for (const file of files) total += (await fs.promises.stat(path.join(folder, OBJECTS, prefix, file)).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

// Copia de una carpeta a otra los objetos y la lista de una versión (para
// llevar backups a la nube). Solo copia lo que falta.
async function mirrorManifest(from, to, name) {
  const manifest = await readJson(path.join(from, VERSIONS, name));
  if (!manifest) return 0;
  let copied = 0;
  for (const { h } of Object.values(manifest.files || {})) {
    if (objectExists(to, h)) continue;
    const src = objectPaths(from, h);
    const dst = objectPaths(to, h);
    const source = fs.existsSync(src.gz) ? src.gz : src.raw;
    const dest = source === src.gz ? dst.gz : dst.raw;
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.copyFile(source, `${dest}.subiendo`);
    await fs.promises.rename(`${dest}.subiendo`, dest);
    copied++;
  }
  await writeJson(path.join(to, VERSIONS, name), manifest);
  return copied;
}

module.exports = { SyncStore, manifestName, padVersion, hashFile, walk, objectsSize, mirrorManifest, readObject, manifestComplete, manifestMissing, VERSIONS, OBJECTS };
