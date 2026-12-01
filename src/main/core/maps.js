const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const nbt = require('./nbt');
const region = require('./region');
const png = require('./png');
const mapworker = require('./mapworker');
const { spawnOf } = require('./warmup');

// Mapa del mundo visto desde arriba, dibujado por la app a partir de las
// regiones. Cada región (512×512 bloques) es una imagen que se guarda en
// caché y se vuelve a dibujar solo si la región cambió.

const WORKERS = Math.max(1, Math.min(2, os.cpus().length - 2));
const IDLE_MS = 30000;

// Hilos que dibujan. Se arman cuando hacen falta y se cierran solos.
class DrawPool {
  constructor() {
    this.workers = [];
    this.queue = [];
    this.next = 1;
    this.broken = false;
  }

  run(task) {
    // Si los hilos no funcionan en esta compu, se dibuja como antes.
    if (this.broken) return mapworker.draw(task);
    return new Promise((resolve, reject) => {
      this.queue.push({ job: this.next++, task, resolve, reject });
      this.pump();
    });
  }

  pump() {
    while (this.queue.length) {
      let slot = this.workers.find((w) => !w.current);
      if (!slot && this.workers.length < WORKERS) {
        try {
          slot = this.spawn();
        } catch {
          this.broken = true;
          for (const t of this.queue.splice(0)) mapworker.draw(t.task).then(t.resolve, t.reject);
          return;
        }
      }
      if (!slot) return;
      clearTimeout(slot.idle);
      slot.current = this.queue.shift();
      slot.worker.postMessage({ job: slot.current.job, task: slot.current.task });
    }
  }

  spawn() {
    const slot = { worker: new Worker(path.join(__dirname, 'mapworker.js')), current: null, idle: null, worked: false };
    slot.worker.unref();
    slot.worker.on('message', ({ error }) => {
      const { resolve, reject } = slot.current;
      slot.current = null;
      slot.worked = true;
      if (error) reject(new Error(error));
      else resolve();
      slot.idle = setTimeout(() => slot.worker.terminate(), IDLE_MS);
      slot.idle.unref();
      this.pump();
    });
    slot.worker.on('error', () => {});
    slot.worker.on('exit', () => {
      clearTimeout(slot.idle);
      this.workers = this.workers.filter((w) => w !== slot);
      if (!slot.worked) this.broken = true;
      const left = slot.current ? [slot.current] : [];
      if (this.broken) left.push(...this.queue.splice(0));
      for (const t of left) mapworker.draw(t.task).then(t.resolve, t.reject);
      this.pump();
    });
    this.workers.push(slot);
    return slot;
  }
}

class Maps {
  constructor(store) {
    this.store = store;
    this.root = path.join(store.dataDir, 'mapas');
    this.inFlight = new Map();
    this.pool = new DrawPool();
  }

  async dimDir(id, dim) {
    const world = await this.store.worldName(id);
    return region.dimensionDir(this.store.dir(id), world, dim);
  }

  // Regiones que existen en una dimensión.
  async regions(id, dim = 'overworld') {
    const dir = await this.dimDir(id, dim);
    if (!dir) return [];
    return (await region.listRegions(path.join(dir, 'region'))).map(({ x, z }) => ({ x, z }));
  }

  cacheFile(id, world, dim, x, z) {
    return path.join(this.root, id, world.replace(/[^\w -]/g, '_'), dim, `r.${x}.${z}.png`);
  }

  // Dibuja una región (una sola vez aunque la pidan varios juntos).
  draw(task) {
    if (!this.inFlight.has(task.cache)) this.inFlight.set(task.cache, this.pool.run(task).finally(() => this.inFlight.delete(task.cache)));
    return this.inFlight.get(task.cache);
  }

  // Imagen PNG de una región: { image, stale }. `small`: la versión chica, para
  // ver de lejos. `quick`: si la región cambió pero hay una imagen anterior,
  // devuelve esa al instante (stale) en vez de esperar a que se dibuje.
  async tileImage(id, dim, x, z, { small = false, quick = false } = {}) {
    const world = await this.store.worldName(id);
    const dir = region.dimensionDir(this.store.dir(id), world, dim);
    if (!dir) return null;
    const file = path.join(dir, 'region', `r.${Number(x)}.${Number(z)}.mca`);
    let stat;
    try {
      stat = await fs.promises.stat(file);
    } catch {
      return null;
    }
    const cache = this.cacheFile(id, world, dim, Number(x), Number(z));
    const task = { file, cache, small: cache.replace(/\.png$/, '.chica.png'), stampFile: `${cache}.txt`, stamp: `${stat.size}:${Math.floor(stat.mtimeMs)}` };
    const wanted = small ? task.small : cache;
    const read = (f) => fs.promises.readFile(f).catch(() => null);
    const [stamp, before] = await Promise.all([fs.promises.readFile(task.stampFile, 'utf8').catch(() => null), read(wanted)]);
    const current = stamp === task.stamp;
    if (before && current) return { image: before, stale: false };
    if (before && quick) return { image: before, stale: true };
    // De una versión anterior de Bloque puede estar la grande y faltar la chica.
    await this.draw(current && small && fs.existsSync(cache) ? { ...task, file: null } : task);
    return { image: await fs.promises.readFile(wanted), stale: false };
  }

  async tile(id, dim, x, z) {
    const tile = await this.tileImage(id, dim, x, z);
    return tile && tile.image;
  }

  async levelDat(id) {
    try {
      return await nbt.readFile(path.join(await this.store.worldDir(id), 'level.dat'));
    } catch {
      return null;
    }
  }

  // Spawn y borde del mundo, como están guardados ahora.
  // raw: lo que dice el mundo guardado, sin los cambios pendientes.
  async worldInfo(id, { raw = false } = {}) {
    const level = await this.levelDat(id);
    const spawn = level ? spawnOf(level) : { x: 0, z: 0 };
    let spawnY = null;
    const data = level && level.Data;
    if (data && data.spawn && data.spawn.pos) spawnY = data.spawn.pos[1];
    else if (data && typeof data.SpawnY === 'number') spawnY = data.SpawnY;
    let border = null;
    if (data && typeof data.BorderCenterX === 'number') {
      border = { x: data.BorderCenterX, z: data.BorderCenterZ, size: data.BorderSizeLerpTarget || data.BorderSize || 60000000 };
    } else {
      const dir = await this.dimDir(id, 'overworld');
      try {
        const wb = await nbt.readFile(path.join(dir, 'data', 'minecraft', 'world_border.dat'));
        border = { x: wb.data.center_x, z: wb.data.center_z, size: wb.data.lerp_target || wb.data.size };
      } catch {
        border = null;
      }
    }
    const meta = await this.store.get(id);
    // Lo que se cambió con el server apagado todavía no está en el mundo: se
    // muestra lo pendiente, que es lo que va a quedar al prender.
    const pending = (!raw && meta.pendingWorld) || {};
    let shownSpawn = { x: Math.round(spawn.x), y: spawnY, z: Math.round(spawn.z) };
    if (pending.spawn) shownSpawn = { x: pending.spawn.x, y: pending.spawn.y, z: pending.spawn.z };
    if (pending.border === 'off') border = null;
    else if (pending.border) border = pending.border;
    return {
      spawn: shownSpawn,
      border: border && border.size < 59000000 ? border : null,
      zones: meta.zones || [],
      pendingWorld: meta.pendingWorld || null,
      canUndoSpawn: Boolean(meta.originalSpawn || (meta.pendingWorld && meta.pendingWorld.spawn)),
      regions: await this.regions(id, 'overworld'),
    };
  }

  // Altura del suelo en un punto (para poner el spawn arriba del terreno).
  async surfaceY(id, x, z) {
    const dir = await this.dimDir(id, 'overworld');
    return dir ? region.surfaceY(dir, x, z) : null;
  }

  // Vista general alrededor del spawn (para la línea de tiempo): hasta 3×3
  // regiones, achicadas. Devuelve un PNG.
  async overview(id, { radius = 1, scale = 4 } = {}) {
    const info = await this.worldInfo(id);
    const cx = Math.floor(info.spawn.x / 512);
    const cz = Math.floor(info.spawn.z / 512);
    const size = (radius * 2 + 1) * 512;
    const big = Buffer.alloc(size * size * 4);
    let any = false;
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const tile = await this.tile(id, 'overworld', cx + dx, cz + dz).catch(() => null);
        if (!tile) continue;
        any = true;
        const { rgba } = png.decode(tile);
        const ox = (dx + radius) * 512;
        const oz = (dz + radius) * 512;
        for (let y = 0; y < 512; y++) rgba.copy(big, ((oz + y) * size + ox) * 4, y * 512 * 4, (y + 1) * 512 * 4);
      }
    }
    if (!any) return null;
    const small = png.downscale(big, size, size, scale);
    return png.encode(small.rgba, small.width, small.height);
  }
}

module.exports = { Maps };
