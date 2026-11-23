const fs = require('fs');
const path = require('path');
const nbt = require('./nbt');
const region = require('./region');
const png = require('./png');
const { spawnOf } = require('./warmup');

// Mapa del mundo visto desde arriba, dibujado por la app a partir de las
// regiones. Cada región (512×512 bloques) es una imagen que se guarda en
// caché y se vuelve a dibujar solo si la región cambió.

class Maps {
  constructor(store) {
    this.store = store;
    this.root = path.join(store.dataDir, 'mapas');
    this.inFlight = new Map();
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

  // Imagen PNG de una región (de la caché si la región no cambió).
  async tile(id, dim, x, z) {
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
    const stampFile = `${cache}.txt`;
    const stamp = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
    try {
      if ((await fs.promises.readFile(stampFile, 'utf8')) === stamp) return await fs.promises.readFile(cache);
    } catch {
      // Sin caché todavía.
    }
    const key = cache;
    if (!this.inFlight.has(key)) {
      this.inFlight.set(
        key,
        (async () => {
          const { rgba } = await region.renderRegion(file);
          const image = png.encode(rgba, 512, 512);
          await fs.promises.mkdir(path.dirname(cache), { recursive: true });
          await fs.promises.writeFile(cache, image);
          await fs.promises.writeFile(stampFile, stamp);
          return image;
        })().finally(() => this.inFlight.delete(key)),
      );
    }
    return this.inFlight.get(key);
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
