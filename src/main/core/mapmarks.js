const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Marcas del mapa (una casa, una mina, un tesoro). Hay dos clases:
//
// - Privadas: se guardan solo en esta compu (mapa-privado/), nunca en la carpeta
//   compartida, así que los demás no las pueden ver de ninguna manera.
// - Del grupo: van en la carpeta compartida, con un archivo por compu. Todos
//   las ven; las cambia o borra solo quien las puso.
//
// Las fotos también: se puede adjuntar una de la galería del grupo, o una
// propia. Las propias quedan siempre en esta compu, aunque la marca sea del
// grupo: ahí las sigue viendo solo quien las puso.

const PHOTO_RE = /\.(png|jpe?g|webp)$/i;
const GROUP_FILE_RE = /^marcas-([\w-]{1,64})\.json$/;
const ICONS = ['lugar', 'casa', 'aldea', 'mina', 'tesoro', 'portal', 'granja', 'peligro'];
const MAX_MARKS = 500;
const MAX_PHOTOS = 12;
const WORLD_LIMIT = 30000000;
const ORPHAN_MS = 24 * 3600 * 1000;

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
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2));
  await fs.promises.rename(tmp, file);
}

// Solo se saca la extensión de foto: las capturas tienen puntos en la hora (12.47.00).
const photoKey = (name) => String(name).replace(PHOTO_RE, '');
const text = (value, max) => String(value === undefined || value === null ? '' : value).trim().slice(0, max);
const names = (list, re) => [...new Set((Array.isArray(list) ? list : []).map(String).filter((n) => re.test(n)))].slice(0, MAX_PHOTOS);
const GROUP_PHOTO = /^[\w ()-][\w. ()-]{0,150}$/;
const PRIVATE_PHOTO = /^[\w-]{1,80}\.(png|jpe?g|webp)$/i;

// Solo lo que una marca tiene que tener, venga de la ventana o del archivo de otro.
function clean(raw, id) {
  const x = Number(raw && raw.x);
  const z = Number(raw && raw.z);
  if (!raw || !Number.isFinite(x) || !Number.isFinite(z)) return null;
  const limit = (v) => Math.max(-WORLD_LIMIT, Math.min(WORLD_LIMIT, Math.round(v)));
  return {
    id,
    world: text(raw.world, 80),
    x: limit(x),
    z: limit(z),
    name: text(raw.name, 40) || 'Marca',
    note: text(raw.note, 500),
    icon: ICONS.includes(raw.icon) ? raw.icon : ICONS[0],
    photos: names(raw.photos, GROUP_PHOTO).map(photoKey),
    at: Number.isFinite(Date.parse(raw.at)) ? new Date(raw.at).toISOString() : new Date().toISOString(),
  };
}

class MapMarks {
  constructor({ store, dataDir, machine, community }) {
    this.store = store;
    this.dataDir = dataDir;
    this.machine = machine;
    this.community = community;
    this.queue = Promise.resolve();
  }

  // Los cambios van de a uno, para no perder ninguno.
  inOrder(action) {
    const next = this.queue.then(action);
    this.queue = next.catch(() => {});
    return next;
  }

  privateDir(meta) {
    return path.join(this.dataDir, 'mapa-privado', meta.id);
  }

  privatePhotosDir(meta) {
    return path.join(this.privateDir(meta), 'fotos');
  }

  // { marks: { id: marca }, photos: { idDeMarca: [fotos propias] } }
  async readPrivate(meta) {
    const file = path.join(this.privateDir(meta), 'marcas.json');
    const data = await readJson(file);
    // Si el archivo está pero no se puede leer, mejor avisar que pisarlo.
    if (!data && fs.existsSync(file)) throw new Error('No se pudieron leer tus marcas privadas del mapa.');
    return { marks: (data && data.marks) || {}, photos: (data && data.photos) || {} };
  }

  writePrivate(meta, data) {
    return writeJson(path.join(this.privateDir(meta), 'marcas.json'), data);
  }

  groupDir(meta) {
    return meta.shared && meta.shared.folder && fs.existsSync(meta.shared.folder) ? path.join(meta.shared.folder, 'grupo') : null;
  }

  async groupFiles(meta) {
    const dir = this.groupDir(meta);
    if (!dir) return [];
    const files = await fs.promises.readdir(dir).catch(() => []);
    const out = [];
    for (const name of files) {
      // Las copias en conflicto que arma la nube ("… (1).json") no cuentan.
      const m = GROUP_FILE_RE.exec(name);
      const data = m && (await readJson(path.join(dir, name)));
      if (data) out.push({ owner: m[1], data });
    }
    return out;
  }

  async readMine(meta) {
    const me = await this.machine();
    const file = path.join(this.groupDir(meta), `marcas-${me.id}.json`);
    const data = await readJson(file);
    if (!data && fs.existsSync(file)) throw new Error('La carpeta compartida se está sincronizando. Probá de nuevo en unos segundos.');
    return { file, name: me.name.replace(/\s*\(.*\)$/, ''), marks: (data && data.marks) || {} };
  }

  writeMine({ file, name, marks }) {
    return writeJson(file, { name, marks });
  }

  // Las marcas de este mundo que puede ver esta compu: las propias y las del grupo.
  async list(meta) {
    const me = await this.machine();
    const world = await this.store.worldName(meta.id);
    const mine = await this.readPrivate(meta);
    const marks = [];
    const add = (raw, id, extra) => {
      const mark = clean(raw, id);
      if (!mark || mark.world !== world) return;
      const own = names(mine.photos[id], PRIVATE_PHOTO).map((name) => ({ kind: 'private', name }));
      marks.push({ ...mark, ...extra, photos: [...mark.photos.map((name) => ({ kind: 'group', name })), ...own] });
    };
    for (const [id, raw] of Object.entries(mine.marks)) add(raw, id, { scope: 'private', mine: true, by: null });
    for (const { owner, data } of await this.groupFiles(meta)) {
      for (const [id, raw] of Object.entries(data.marks || {}).slice(0, MAX_MARKS)) {
        if (/^[0-9a-f]{12}$/.test(id) && !mine.marks[id]) add(raw, id, { scope: 'group', mine: owner === me.id, by: text(data.name, 60) });
      }
    }
    marks.sort((a, b) => b.at.localeCompare(a.at));
    return { marks, world, shared: Boolean(meta.shared), groupReady: Boolean(this.groupDir(meta)) };
  }

  // Crea o cambia una marca. Con una que puso otro, solo se guardan las fotos
  // propias que uno le agrega (que ve solo uno).
  save(meta, input) {
    return this.inOrder(async () => {
      const groupPhotos = (input.photos || []).filter((p) => p && p.kind === 'group').map((p) => p.name);
      const ownPhotos = names((input.photos || []).filter((p) => p && p.kind === 'private').map((p) => p.name), PRIVATE_PHOTO);
      const priv = await this.readPrivate(meta);
      const before = input.id ? (await this.list(meta)).marks.find((m) => m.id === input.id) : null;
      if (input.id && !before) throw new Error('Esa marca ya no existe.');
      const id = before ? before.id : crypto.randomBytes(6).toString('hex');
      if (ownPhotos.length) priv.photos[id] = ownPhotos;
      else delete priv.photos[id];
      const dropped = before ? before.photos.filter((p) => p.kind === 'private' && !ownPhotos.includes(p.name)).map((p) => p.name) : [];
      if (before && !before.mine) {
        await this.writePrivate(meta, priv);
        await this.dropPhotos(meta, dropped);
        return id;
      }
      const mark = clean({ ...input, photos: groupPhotos, world: before ? before.world : await this.store.worldName(meta.id), at: before ? before.at : undefined }, id);
      if (!mark) throw new Error('Escribí las coordenadas X y Z.');
      const toGroup = input.scope === 'group';
      const wasGroup = Boolean(before && before.scope === 'group');
      if ((toGroup || wasGroup) && !this.groupDir(meta)) throw new Error(meta.shared ? 'No se encuentra la carpeta compartida del server.' : 'Para compartir marcas, primero compartí el server con tus amigos.');
      const mine = toGroup || wasGroup ? await this.readMine(meta) : null;
      const target = toGroup ? mine.marks : priv.marks;
      if (!target[id] && Object.keys(target).length >= MAX_MARKS) throw new Error(`Llegaste al máximo de ${MAX_MARKS} marcas.`);
      if (toGroup) {
        mine.marks[id] = mark;
        await this.writeMine(mine);
        delete priv.marks[id];
        await this.writePrivate(meta, priv);
      } else {
        priv.marks[id] = mark;
        await this.writePrivate(meta, priv);
        if (wasGroup) {
          delete mine.marks[id];
          await this.writeMine(mine);
        }
      }
      await this.dropPhotos(meta, dropped);
      return id;
    });
  }

  remove(meta, id) {
    return this.inOrder(async () => {
      const mark = (await this.list(meta)).marks.find((m) => m.id === id);
      if (!mark) return true;
      if (!mark.mine) throw new Error('Esta marca la puso otra persona: solo la puede borrar quien la puso.');
      if (mark.scope === 'group') {
        const mine = await this.readMine(meta);
        delete mine.marks[id];
        await this.writeMine(mine);
      }
      const priv = await this.readPrivate(meta);
      delete priv.marks[id];
      delete priv.photos[id];
      await this.writePrivate(meta, priv);
      await this.dropPhotos(meta, mark.photos.filter((p) => p.kind === 'private').map((p) => p.name));
      return true;
    });
  }

  // ---------- Fotos ----------

  // Copia fotos propias a la carpeta privada (no pasan por la galería del grupo).
  importPhotos(meta, files) {
    return this.inOrder(async () => {
      const dir = this.privatePhotosDir(meta);
      await fs.promises.mkdir(dir, { recursive: true });
      await this.cleanOrphans(meta).catch(() => {});
      const added = [];
      for (const file of files.filter((f) => PHOTO_RE.test(f)).slice(0, MAX_PHOTOS)) {
        const name = `${crypto.randomBytes(10).toString('hex')}${path.extname(file).toLowerCase()}`;
        await fs.promises.copyFile(file, path.join(dir, name));
        // La fecha es la de ahora: sirve para saber cuáles quedaron sin usar.
        const now = new Date();
        await fs.promises.utimes(path.join(dir, name), now, now);
        added.push({ kind: 'private', name });
      }
      if (!added.length) throw new Error('Elegí fotos .png, .jpg o .webp.');
      return added;
    });
  }

  async dropPhotos(meta, list) {
    for (const name of list) await fs.promises.rm(path.join(this.privatePhotosDir(meta), name), { force: true });
  }

  // Fotos que ya no están en ninguna marca (se borró, o no se guardó).
  async cleanOrphans(meta) {
    const used = new Set(Object.values((await this.readPrivate(meta)).photos).flat());
    const dir = this.privatePhotosDir(meta);
    for (const name of await fs.promises.readdir(dir).catch(() => [])) {
      if (used.has(name)) continue;
      const file = path.join(dir, name);
      const stat = await fs.promises.stat(file).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > ORPHAN_MS) await fs.promises.rm(file, { force: true });
    }
  }

  // Archivo de una foto adjunta, o null si ya no está.
  async photoPath(meta, { kind, name } = {}) {
    if (kind === 'private') {
      if (!PRIVATE_PHOTO.test(name)) return null;
      const file = path.join(this.privatePhotosDir(meta), name);
      return fs.existsSync(file) ? file : null;
    }
    if (!GROUP_PHOTO.test(name)) return null;
    // Una foto que su dueño hizo privada la sigue viendo solo él.
    const hidden = await this.community.hiddenKeys(meta);
    const dirs = [this.community.privateDir(meta)];
    if (!hidden.has(photoKey(name))) dirs.push(this.community.photosDir(meta), this.community.instantDir(meta));
    for (const dir of dirs) {
      const found = (await this.community.photoNames(dir)).find((n) => photoKey(n) === photoKey(name));
      if (found) return path.join(dir, found);
    }
    return null;
  }
}

module.exports = { MapMarks, ICONS };
