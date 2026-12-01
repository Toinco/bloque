const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fetchJson } = require('./download');
const { minecraftDir } = require('./world');

// Cosas del grupo de amigos: quién tiene Bloque abierto (las "compus del
// grupo"), la votación para prender el server, la agenda de partidas, los
// perfiles de cada amigo y las fotos.
//
// En un server compartido todo esto vive en la carpeta compartida (grupo/),
// con un archivo por compu para que nunca escriban dos el mismo. En un server
// de una sola compu, en la carpeta de datos de la app.

const PHOTO_RE = /\.(png|jpe?g|webp)$/i;
const GROUP_NAME_MAX = 40;
const PRIVATE_GROUP = 'privadas'; // los grupos de verdad tienen un id al azar
const PRESENCE_STALE_MS = 3 * 60 * 1000;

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

function today(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function cleanTime(text) {
  const m = /^\s*(\d{1,2})(?:[:.h](\d{2}))?\s*(hs?)?\s*$/i.exec(String(text || ''));
  if (!m) throw new Error('Escribí la hora así: 21 o 21:30.');
  const h = Number(m[1]);
  const min = Number(m[2] || 0);
  if (h > 23 || min > 59) throw new Error('Esa hora no existe.');
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

// Una foto se reconoce por su nombre sin la extensión: la copia que llega al
// instante es .jpg y la original puede ser .png.
const photoKey = (name) => String(name).replace(/\.[^.]+$/, '');

// Dirección MAC de esta compu (para despertarla por la red).
function macAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (!item.internal && item.mac && item.mac !== '00:00:00:00:00:00' && item.family === 'IPv4') return item.mac;
    }
  }
  return null;
}

class Community {
  constructor({ store, dataDir, machine }) {
    this.store = store;
    this.dataDir = dataDir;
    this.machine = machine; // async () => { id, name }
  }

  folder(meta) {
    if (meta.shared && meta.shared.folder && fs.existsSync(meta.shared.folder)) return path.join(meta.shared.folder, 'grupo');
    return path.join(this.dataDir, 'grupo', meta.id);
  }

  async readAll(meta, prefix) {
    const dir = this.folder(meta);
    let names = [];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
      const data = await readJson(path.join(dir, name));
      if (data) out.push({ file: name, data });
    }
    return out;
  }

  async mine(meta, prefix) {
    const me = await this.machine();
    return path.join(this.folder(meta), `${prefix}${me.id}.json`);
  }

  // ---------- Compus del grupo ----------

  // Cada Bloque abierto avisa que está, con lo que tiene la compu (para elegir
  // a quién pasarle el server) y su MAC (para despertarla).
  async beat(meta, extra = {}) {
    const me = await this.machine();
    await writeJson(await this.mine(meta, 'compu-'), {
      id: me.id,
      name: me.name,
      at: new Date().toISOString(),
      ramMb: Math.round(os.totalmem() / 1024 / 1024),
      cores: os.cpus().length,
      platform: process.platform,
      mac: macAddress(),
      ...extra,
    });
  }

  async computers(meta) {
    const me = await this.machine();
    // Las copias en conflicto que arma la nube ("… (1).json") son de la misma compu.
    const newest = new Map();
    for (const { data } of await this.readAll(meta, 'compu-')) {
      if (typeof data.id !== 'string') continue;
      const same = newest.get(data.id);
      if (!same || Date.parse(data.at) > Date.parse(same.at)) newest.set(data.id, data);
    }
    const list = [...newest.values()].map((data) => ({
      ...data,
      me: data.id === me.id,
      online: Date.now() - Date.parse(data.at) < PRESENCE_STALE_MS,
    }));
    return list.sort((a, b) => Number(b.me) - Number(a.me) || String(a.name).localeCompare(String(b.name)));
  }

  // ---------- Votación ----------

  async vote(meta, { time, name, source = 'app', key }) {
    const clean = cleanTime(time);
    const me = await this.machine();
    // Los votos que llegan de Discord van todos al archivo de esta compu, con su propio nombre.
    const file = await this.mine(meta, 'votos-');
    const data = (await readJson(file)) || { votes: {} };
    const who = key || (source === 'app' ? `app:${me.id}` : `${source}:${name}`);
    data.votes = Object.fromEntries(Object.entries(data.votes || {}).filter(([, v]) => v.date === today()));
    data.votes[who] = { name: name || me.name.replace(/\s*\(.*\)$/, ''), time: clean, date: today(), source, at: new Date().toISOString() };
    await writeJson(file, data);
    return this.votes(meta);
  }

  async unvote(meta) {
    const me = await this.machine();
    const file = await this.mine(meta, 'votos-');
    const data = (await readJson(file)) || { votes: {} };
    delete data.votes[`app:${me.id}`];
    await writeJson(file, data);
    return this.votes(meta);
  }

  // Votos de hoy, agrupados por hora: "3 de 5 quieren jugar a las 21".
  async votes(meta) {
    const me = await this.machine();
    const all = new Map();
    for (const { data } of await this.readAll(meta, 'votos-')) {
      for (const [key, v] of Object.entries(data.votes || {})) if (v.date === today()) all.set(key, { ...v, key });
    }
    const byTime = {};
    for (const v of all.values()) (byTime[v.time] || (byTime[v.time] = [])).push(v.name);
    const group = Math.max((await this.computers(meta)).length, all.size, 1);
    const slots = Object.entries(byTime)
      .map(([time, names]) => ({ time, names, count: names.length }))
      .sort((a, b) => b.count - a.count || a.time.localeCompare(b.time));
    const mine = all.get(`app:${me.id}`);
    return { date: today(), slots, group, total: all.size, myVote: mine ? mine.time : null };
  }

  // ---------- Agenda ----------

  async agenda(meta) {
    const events = [];
    for (const { file, data } of await this.readAll(meta, 'agenda-')) {
      for (const e of data.events || []) events.push({ ...e, file });
    }
    const now = Date.now();
    return events.filter((e) => Date.parse(e.at) > now - 6 * 3600 * 1000).sort((a, b) => a.at.localeCompare(b.at));
  }

  async addEvent(meta, { at, title, autoStart = false }) {
    const when = new Date(at);
    if (Number.isNaN(when.getTime())) throw new Error('Elegí el día y la hora.');
    if (when.getTime() < Date.now() - 60000) throw new Error('Esa fecha ya pasó.');
    const me = await this.machine();
    const file = await this.mine(meta, 'agenda-');
    const data = (await readJson(file)) || { events: [] };
    const event = {
      id: crypto.randomBytes(4).toString('hex'),
      at: when.toISOString(),
      title: String(title || 'Partida').trim().slice(0, 80) || 'Partida',
      by: me.name.replace(/\s*\(.*\)$/, ''),
      byMachine: me.id,
      autoStart: Boolean(autoStart),
    };
    data.events = [...(data.events || []).filter((e) => Date.parse(e.at) > Date.now() - 24 * 3600 * 1000), event];
    await writeJson(file, data);
    return this.agenda(meta);
  }

  async removeEvent(meta, id) {
    const file = await this.mine(meta, 'agenda-');
    const data = (await readJson(file)) || { events: [] };
    const before = (data.events || []).length;
    data.events = (data.events || []).filter((e) => e.id !== id);
    if (data.events.length === before) throw new Error('Solo podés borrar las partidas que agendaste vos.');
    await writeJson(file, data);
    return this.agenda(meta);
  }

  // ---------- Perfiles ----------

  // Skin de una cuenta premium (desde los servidores de Mojang), como imagen.
  async skin(name) {
    const clean = String(name || '').trim();
    if (!/^[A-Za-z0-9_]{1,16}$/.test(clean)) return null;
    const cacheFile = path.join(this.dataDir, 'cache', 'skins', `${clean.toLowerCase()}.png`);
    try {
      const stat = await fs.promises.stat(cacheFile);
      if (Date.now() - stat.mtimeMs < 24 * 3600 * 1000) return `data:image/png;base64,${(await fs.promises.readFile(cacheFile)).toString('base64')}`;
    } catch {
      // Sin caché.
    }
    try {
      const profile = await fetchJson(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(clean)}`);
      const session = await fetchJson(`https://sessionserver.mojang.com/session/minecraft/profile/${profile.id}`);
      const prop = (session.properties || []).find((p) => p.name === 'textures');
      const textures = JSON.parse(Buffer.from(prop.value, 'base64').toString('utf8'));
      const url = textures.textures && textures.textures.SKIN && textures.textures.SKIN.url;
      if (!url || !/^https?:\/\/textures\.minecraft\.net\//.test(url)) return null;
      const res = await fetch(url.replace(/^http:/, 'https:'));
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      await fs.promises.mkdir(path.dirname(cacheFile), { recursive: true });
      await fs.promises.writeFile(cacheFile, buf);
      return `data:image/png;base64,${buf.toString('base64')}`;
    } catch {
      return null;
    }
  }

  // ---------- Fotos ----------

  photosDir(meta) {
    if (meta.shared && meta.shared.folder && fs.existsSync(meta.shared.folder)) return path.join(meta.shared.folder, 'fotos');
    return path.join(this.dataDir, 'fotos', meta.id);
  }

  // Carpetas de capturas del juego de esta compu que corresponden a un server:
  // la del perfil que armó "Preparar mi Minecraft" para ese server.
  screenshotDirs(meta) {
    const mc = minecraftDir();
    const dirs = [];
    try {
      for (const name of fs.readdirSync(path.join(mc, 'bloque'))) {
        if (name.endsWith(`-${meta.id.slice(-6)}`)) dirs.push(path.join(mc, 'bloque', name, 'screenshots'));
      }
    } catch {
      // Todavía no se preparó ningún perfil.
    }
    return dirs;
  }

  // Copia a la galería las capturas nuevas. `alsoDefault`: también las de la
  // carpeta común del juego, tomadas mientras este server estaba prendido.
  // (defaultSince: cuándo se prendió; las de antes son de otros mundos).
  async collectPhotos(meta, { since = 0, defaultSince = null } = {}) {
    const me = await this.machine();
    const target = this.photosDir(meta);
    const dirs = this.screenshotDirs(meta).map((dir) => [dir, since]);
    if (defaultSince) dirs.push([path.join(minecraftDir(), 'screenshots'), Math.max(since, defaultSince)]);
    const added = [];
    if (!this.photoSeen) this.photoSeen = new Set();
    for (const [dir, from] of dirs) {
      let names = [];
      try {
        names = await fs.promises.readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!/\.png$/i.test(name)) continue;
        const file = path.join(dir, name);
        const seenKey = `${meta.id}:${from}:${file}`;
        if (this.photoSeen.has(seenKey)) continue;
        const stat = await fs.promises.stat(file).catch(() => null);
        // Recién sacada: puede no haber terminado de escribirse.
        if (!stat || !stat.size || Date.now() - stat.mtimeMs < 800) continue;
        if (stat.mtimeMs < from) {
          this.photoSeen.add(seenKey);
          continue;
        }
        const dest = path.join(target, `${me.id.slice(0, 8)}-${name}`);
        // Una captura que se hizo privada no vuelve a la galería del grupo.
        if (fs.existsSync(dest) || fs.existsSync(path.join(this.privateDir(meta), path.basename(dest)))) {
          this.photoSeen.add(seenKey);
          continue;
        }
        await fs.promises.mkdir(target, { recursive: true });
        await fs.promises.copyFile(file, dest);
        await fs.promises.utimes(dest, stat.atime, stat.mtime).catch(() => {});
        // Recién copiada cuenta como vista: si falló, se prueba en la próxima vuelta.
        this.photoSeen.add(seenKey);
        added.push(dest);
      }
    }
    return added;
  }

  // Fotos elegidas a mano (no hace falta que sean capturas del juego).
  // `hidden`: quedan privadas desde el principio, sin pasar por la carpeta del grupo.
  async addPhotos(meta, files, { hidden = false } = {}) {
    const me = await this.machine();
    const target = hidden ? this.privateDir(meta) : this.photosDir(meta);
    await fs.promises.mkdir(target, { recursive: true });
    const added = [];
    for (const file of files) {
      const ext = path.extname(file).toLowerCase();
      if (!PHOTO_RE.test(file)) continue;
      const base = path.basename(file, path.extname(file)).normalize('NFD').replace(/[^\w-]+/g, '_').slice(0, 40) || 'foto';
      const dest = path.join(target, `${me.id.slice(0, 8)}-${Date.now()}-${base}${ext}`);
      await fs.promises.copyFile(file, dest);
      added.push(dest);
    }
    if (!added.length) throw new Error('Elegí fotos .png, .jpg o .webp.');
    return added;
  }

  // Copias livianas que llegaron al instante. Cuando la carpeta compartida
  // termina de sincronizar, se muestra la original.
  instantDir(meta) {
    return path.join(this.dataDir, 'fotos-al-instante', meta.id);
  }

  async saveInstant(meta, { header, jpeg }) {
    const stem = photoKey(header.name);
    if ((this.recalled && this.recalled.has(`${meta.id}/${stem}`)) || (await this.hiddenKeys(meta)).has(stem)) return null;
    const dir = this.instantDir(meta);
    const file = path.join(dir, `${stem}.jpg`);
    if (fs.existsSync(file) || (await this.photoNames(this.photosDir(meta))).some((n) => n.replace(/\.[^.]+$/, '') === stem)) return null;
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(file, jpeg);
    return file;
  }

  // ---------- Fotos privadas ----------

  // Las fotos privadas se sacan de la carpeta compartida y quedan solo en esta
  // compu. En la carpeta queda anotado qué fotos se retiraron, para que los demás
  // borren la copia liviana que les haya llegado al instante.

  privateDir(meta) {
    return path.join(this.dataDir, 'fotos-privadas', meta.id);
  }

  // Fotos retiradas por sus dueños. Cada compu solo puede retirar las suyas.
  async hiddenKeys(meta) {
    const keys = new Set();
    for (const { file, data } of await this.readAll(meta, 'privadas-')) {
      const owner = `${file.slice('privadas-'.length).slice(0, 8)}-`;
      for (const [key, on] of Object.entries(data.photos || {})) if (on && key.startsWith(owner)) keys.add(key);
    }
    return keys;
  }

  async isMine(meta, name) {
    const me = await this.machine();
    // Si el server no es compartido, todas las fotos son de esta compu.
    return !meta.shared || name.startsWith(`${me.id.slice(0, 8)}-`);
  }

  // Devuelve los nombres de las que cambiaron. Van de a una tanda por vez.
  setPhotosPrivate(meta, names, on) {
    const next = (this.privateQueue || Promise.resolve()).then(async () => {
      if (meta.shared && !(meta.shared.folder && fs.existsSync(meta.shared.folder))) throw new Error('No se encuentra la carpeta compartida del server.');
      const from = on ? this.photosDir(meta) : this.privateDir(meta);
      const to = on ? this.privateDir(meta) : this.photosDir(meta);
      const available = new Set(await this.photoNames(from));
      const moving = [];
      for (const name of new Set(Array.isArray(names) ? names : [])) {
        if (!available.has(name)) continue;
        if (on && !(await this.isMine(meta, name))) throw new Error('Solo podés hacer privadas las fotos que subiste vos.');
        moving.push(name);
      }
      if (!moving.length) throw new Error(on ? 'Esas fotos ya no están en la galería.' : 'Esas fotos no son privadas.');
      await fs.promises.mkdir(to, { recursive: true });
      for (const name of moving) {
        const stat = await fs.promises.stat(path.join(from, name));
        await fs.promises.copyFile(path.join(from, name), path.join(to, name));
        await fs.promises.utimes(path.join(to, name), stat.atime, stat.mtime).catch(() => {});
      }
      const file = await this.mine(meta, 'privadas-');
      const data = (await readJson(file)) || {};
      if (!data.photos) data.photos = {};
      for (const name of moving) {
        if (on) data.photos[photoKey(name)] = true;
        else delete data.photos[photoKey(name)];
      }
      await writeJson(file, data);
      // Recién con la copia hecha y anotada se saca de donde estaba.
      for (const name of moving) await fs.promises.rm(path.join(from, name), { force: true });
      return moving;
    });
    this.privateQueue = next.catch(() => {});
    return next;
  }

  // Aviso al instante de que un amigo retiró una foto.
  async recallPhoto(meta, { name, machineId }) {
    if (!machineId || !name.startsWith(`${machineId.slice(0, 8)}-`)) return false;
    if (!this.recalled) this.recalled = new Set();
    this.recalled.add(`${meta.id}/${photoKey(name)}`);
    const file = path.join(this.instantDir(meta), `${photoKey(name)}.jpg`);
    if (!fs.existsSync(file)) return false;
    await fs.promises.rm(file, { force: true });
    return true;
  }

  async photoNames(dir) {
    try {
      return (await fs.promises.readdir(dir)).filter((n) => PHOTO_RE.test(n) && !n.startsWith('.'));
    } catch {
      return [];
    }
  }

  async photos(meta) {
    const main = this.photosDir(meta);
    const instant = this.instantDir(meta);
    const own = this.privateDir(meta);
    const hidden = await this.hiddenKeys(meta);
    const ownNames = await this.photoNames(own);
    const ownSet = new Set(ownNames);
    const names = (await this.photoNames(main)).filter((n) => !hidden.has(photoKey(n)) && !ownSet.has(n));
    const stems = new Set(names.map(photoKey));
    const files = [...ownNames.map((name) => [own, name]), ...names.map((name) => [main, name])];
    for (const name of await this.photoNames(instant)) {
      if (hidden.has(photoKey(name))) await fs.promises.rm(path.join(instant, name), { force: true }).catch(() => {});
      else if (!stems.has(photoKey(name))) files.push([instant, name]);
    }
    const computers = await this.computers(meta);
    const list = [];
    for (const [dir, name] of files) {
      const stat = await fs.promises.stat(path.join(dir, name)).catch(() => null);
      if (!stat) continue;
      const owner = computers.find((c) => name.startsWith(c.id.slice(0, 8)));
      list.push({ name, at: stat.mtime.toISOString(), size: stat.size, by: owner ? owner.name : null, private: dir === own, mine: dir === own || (dir === main && (await this.isMine(meta, name))), path: path.join(dir, name) });
    }
    return list.sort((a, b) => b.at.localeCompare(a.at));
  }

  // ---------- Grupos de fotos ----------

  // Cada compu anota en su archivo los cambios que hizo (crear, renombrar,
  // borrar, poner o sacar una foto), y al leer gana el cambio más nuevo. Así
  // cualquiera del grupo puede ordenar las fotos sin pisar a los demás.
  async readPhotoGroups(meta) {
    const groups = new Map(); // id → { name, deleted, at }
    const items = new Map(); // "id/foto" → { on, at }
    const newest = (map, key, value) => {
      if (!value || !Number.isFinite(value.at)) return;
      if (!map.has(key) || value.at > map.get(key).at) map.set(key, value);
    };
    for (const { data } of await this.readAll(meta, 'albumes-')) {
      for (const [id, g] of Object.entries(data.groups || {})) newest(groups, id, g);
      for (const [key, i] of Object.entries(data.items || {})) newest(items, key, i);
    }
    return { groups, items };
  }

  // Los cambios de esta compu van de a uno, para no perder ninguno.
  changePhotoGroups(meta, change) {
    const next = (this.photoGroupsQueue || Promise.resolve()).then(async () => {
      const all = await this.readPhotoGroups(meta);
      const file = await this.mine(meta, 'albumes-');
      const data = (await readJson(file)) || {};
      data.groups = data.groups || {};
      data.items = data.items || {};
      // Siempre más nuevo que lo que había, aunque el reloj de otra compu adelante.
      const put = (kind, key, value) => {
        const prev = all[kind].get(key);
        data[kind][key] = { ...value, at: Math.max(Date.now(), prev ? prev.at + 1 : 0) };
      };
      const result = change(all, put);
      await writeJson(file, data);
      return result;
    });
    this.photoGroupsQueue = next.catch(() => {});
    return next;
  }

  cleanGroupName({ groups }, name, exceptId) {
    const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, GROUP_NAME_MAX);
    if (!clean) throw new Error('Ponele un nombre al grupo.');
    for (const [id, g] of groups) {
      if (id !== exceptId && !g.deleted && String(g.name).toLowerCase() === clean.toLowerCase()) throw new Error(`Ya hay un grupo que se llama "${g.name}".`);
    }
    return clean;
  }

  liveGroup({ groups }, id) {
    const group = groups.get(id);
    if (!group || group.deleted) throw new Error('Ese grupo ya no existe.');
    return group;
  }

  createPhotoGroup(meta, name) {
    return this.changePhotoGroups(meta, (all, put) => {
      const group = { id: crypto.randomBytes(6).toString('hex'), name: this.cleanGroupName(all, name) };
      put('groups', group.id, { name: group.name });
      return group;
    });
  }

  renamePhotoGroup(meta, id, name) {
    return this.changePhotoGroups(meta, (all, put) => {
      this.liveGroup(all, id);
      const clean = this.cleanGroupName(all, name, id);
      put('groups', id, { name: clean });
      return { id, name: clean };
    });
  }

  // Se borra el grupo, no las fotos.
  removePhotoGroup(meta, id) {
    return this.changePhotoGroups(meta, (all, put) => {
      put('groups', id, { name: this.liveGroup(all, id).name, deleted: true });
      return true;
    });
  }

  async setInPhotoGroup(meta, id, names, on) {
    // Los grupos se anotan en la carpeta compartida: las privadas no van ahí.
    if (on) {
      const own = new Set(await this.photoNames(this.privateDir(meta)));
      names = names.filter((n) => !own.has(n));
      if (!names.length) throw new Error('Las fotos privadas no van en los grupos de fotos.');
    }
    return this.changePhotoGroups(meta, (all, put) => {
      this.liveGroup(all, id);
      for (const name of names) put('items', `${id}/${photoKey(name)}`, { on: Boolean(on) });
      return names.length;
    });
  }

  // Lo que muestra la galería: los grupos con cuántas fotos tienen y las fotos
  // (todas, las de un grupo o las privadas). Cada foto dice en qué grupos está.
  // `publicOnly`: sin las privadas de esta compu.
  async gallery(meta, { thumb, group = null, limit = 60, publicOnly = false } = {}) {
    const [found, { groups, items }] = await Promise.all([this.photos(meta), this.readPhotoGroups(meta)]);
    const all = publicOnly ? found.filter((p) => !p.private) : found;
    const hidden = all.filter((p) => p.private);
    const live = [...groups].filter(([, g]) => !g.deleted).map(([id, g]) => ({ id, name: String(g.name), count: 0 }));
    for (const photo of all) {
      const inside = live.filter((g) => (items.get(`${g.id}/${photoKey(photo.name)}`) || {}).on);
      for (const g of inside) g.count++;
      photo.groups = inside.map((g) => g.id);
    }
    live.sort((a, b) => a.name.localeCompare(b.name, 'es'));
    const current = live.some((g) => g.id === group) || (group === PRIVATE_GROUP && hidden.length) ? group : null;
    const shown = current === PRIVATE_GROUP ? hidden : current ? all.filter((p) => p.groups.includes(current)) : all;
    const photos = shown.slice(0, limit);
    if (thumb) for (const item of photos) item.thumb = await thumb(item.path).catch(() => null);
    return { photos, shown: shown.length, total: all.length, privateCount: hidden.length, groups: live, group: current };
  }

  photoPath(meta, name) {
    if (!/^[\w. ()-]+$/.test(name) || !PHOTO_RE.test(name)) throw new Error('Foto inválida.');
    const own = path.join(this.privateDir(meta), name);
    if (fs.existsSync(own)) return own;
    const main = path.join(this.photosDir(meta), name);
    return fs.existsSync(main) ? main : path.join(this.instantDir(meta), name);
  }
}

module.exports = { Community, cleanTime, today, macAddress };
