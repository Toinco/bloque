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
    const list = (await this.readAll(meta, 'compu-')).map(({ data }) => ({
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
        this.photoSeen.add(seenKey);
        if (stat.mtimeMs < from) continue;
        const dest = path.join(target, `${me.id.slice(0, 8)}-${name}`);
        if (fs.existsSync(dest)) continue;
        await fs.promises.mkdir(target, { recursive: true });
        await fs.promises.copyFile(file, dest);
        await fs.promises.utimes(dest, stat.atime, stat.mtime).catch(() => {});
        added.push(dest);
      }
    }
    return added;
  }

  // Fotos elegidas a mano (no hace falta que sean capturas del juego).
  async addPhotos(meta, files) {
    const me = await this.machine();
    const target = this.photosDir(meta);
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
    const stem = header.name.replace(/\.[^.]+$/, '');
    const dir = this.instantDir(meta);
    const file = path.join(dir, `${stem}.jpg`);
    if (fs.existsSync(file) || (await this.photoNames(this.photosDir(meta))).some((n) => n.replace(/\.[^.]+$/, '') === stem)) return null;
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(file, jpeg);
    return file;
  }

  async photoNames(dir) {
    try {
      return (await fs.promises.readdir(dir)).filter((n) => PHOTO_RE.test(n) && !n.startsWith('.'));
    } catch {
      return [];
    }
  }

  async photos(meta, { thumb } = {}) {
    const main = this.photosDir(meta);
    const instant = this.instantDir(meta);
    const names = await this.photoNames(main);
    const stems = new Set(names.map((n) => n.replace(/\.[^.]+$/, '')));
    const files = names.map((name) => [main, name]);
    for (const name of await this.photoNames(instant)) if (!stems.has(name.replace(/\.[^.]+$/, ''))) files.push([instant, name]);
    const computers = await this.computers(meta);
    const list = [];
    for (const [dir, name] of files) {
      const stat = await fs.promises.stat(path.join(dir, name)).catch(() => null);
      if (!stat) continue;
      const owner = computers.find((c) => name.startsWith(c.id.slice(0, 8)));
      list.push({ name, at: stat.mtime.toISOString(), size: stat.size, by: owner ? owner.name : null, path: path.join(dir, name) });
    }
    list.sort((a, b) => b.at.localeCompare(a.at));
    if (thumb) for (const item of list.slice(0, 60)) item.thumb = await thumb(item.path).catch(() => null);
    return list;
  }

  photoPath(meta, name) {
    if (!/^[\w. ()-]+$/.test(name) || !PHOTO_RE.test(name)) throw new Error('Foto inválida.');
    const main = path.join(this.photosDir(meta), name);
    return fs.existsSync(main) ? main : path.join(this.instantDir(meta), name);
  }
}

module.exports = { Community, cleanTime, today, macAddress };
