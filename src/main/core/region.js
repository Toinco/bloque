const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const nbt = require('./nbt');

// Regiones del mundo (archivos r.X.Z.mca, formato "Anvil"). Cada región tiene
// 32×32 chunks; cada chunk es un NBT comprimido. Sirve para dibujar el mapa
// visto desde arriba y para borrar chunks que nadie visitó.

const SECTOR = 4096;
const DIMENSIONS = ['overworld', 'nether', 'end'];

// Dónde guarda cada dimensión sus regiones, según la versión y el tipo de
// server: Minecraft 26 usa dimensions/minecraft/<dim>; antes, region, DIM-1 y
// DIM1 (y Paper separaba el Nether y el End en otras carpetas del server).
function dimensionDirs(serverDir, worldName, dim) {
  const w = path.join(serverDir, worldName);
  if (dim === 'overworld') return [path.join(w, 'dimensions', 'minecraft', 'overworld'), w];
  if (dim === 'nether') return [path.join(w, 'dimensions', 'minecraft', 'the_nether'), path.join(w, 'DIM-1'), path.join(serverDir, `${worldName}_nether`, 'DIM-1')];
  return [path.join(w, 'dimensions', 'minecraft', 'the_end'), path.join(w, 'DIM1'), path.join(serverDir, `${worldName}_the_end`, 'DIM1')];
}

// Carpeta de la dimensión que tiene regiones (o null si todavía no existe).
function dimensionDir(serverDir, worldName, dim) {
  return dimensionDirs(serverDir, worldName, dim).find((d) => fs.existsSync(path.join(d, 'region'))) || null;
}

async function listRegions(dir) {
  let names = [];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return [];
  }
  return names
    .map((name) => {
      const m = /^r\.(-?\d+)\.(-?\d+)\.mca$/.exec(name);
      return m ? { x: Number(m[1]), z: Number(m[2]), file: path.join(dir, name) } : null;
    })
    .filter(Boolean);
}

// Descomprime los datos de un chunk según el tipo que trae al principio.
function inflateChunk(type, data) {
  if (type === 1) return zlib.gunzipSync(data);
  if (type === 2) return zlib.inflateSync(data);
  if (type === 3) return data;
  return null; // LZ4 u otro formato: no se lee
}

// Lee la cabecera de una región: dónde empieza cada chunk y cuántos sectores ocupa.
function locations(buf) {
  const list = [];
  for (let i = 0; i < 1024; i++) {
    const entry = buf.readUInt32BE(i * 4);
    const offset = entry >>> 8;
    const count = entry & 0xff;
    list.push(offset && count ? { index: i, offset, count, timestamp: buf.readUInt32BE(SECTOR + i * 4) } : null);
  }
  return list;
}

// Datos crudos (comprimidos) de un chunk: { type, data }.
function rawChunk(buf, loc, regionFile) {
  const start = loc.offset * SECTOR;
  if (start + 5 > buf.length) return null;
  const length = buf.readUInt32BE(start);
  const type = buf[start + 4];
  if (type & 0x80) {
    // Chunk muy grande: va en un archivo aparte c.X.Z.mcc.
    const m = /r\.(-?\d+)\.(-?\d+)\.mca$/.exec(regionFile || '');
    if (!m) return null;
    const cx = Number(m[1]) * 32 + (loc.index % 32);
    const cz = Number(m[2]) * 32 + Math.floor(loc.index / 32);
    try {
      return { type: type & 0x7f, data: fs.readFileSync(path.join(path.dirname(regionFile), `c.${cx}.${cz}.mcc`)), external: true };
    } catch {
      return null;
    }
  }
  if (length < 1 || start + 4 + length > buf.length) return null;
  return { type, data: buf.subarray(start + 5, start + 4 + length) };
}

function readChunk(buf, loc, regionFile) {
  const raw = rawChunk(buf, loc, regionFile);
  if (!raw) return null;
  try {
    const data = inflateChunk(raw.type, raw.data);
    return data ? nbt.parse(data) : null;
  } catch {
    return null;
  }
}

// ---------- Datos empaquetados en longs ----------

// Saca el valor número `index` de un arreglo de longs empaquetados.
// "spanning": antes de la 1.16 los valores podían quedar partidos entre dos longs.
function unpack(longs, bits, index, spanning) {
  const mask = (1n << BigInt(bits)) - 1n;
  if (!spanning) {
    const perLong = Math.floor(64 / bits);
    const li = Math.floor(index / perLong);
    if (li >= longs.length) return 0;
    const shift = BigInt((index % perLong) * bits);
    return Number((BigInt.asUintN(64, longs[li]) >> shift) & mask);
  }
  const bit = index * bits;
  const li = Math.floor(bit / 64);
  const offset = bit % 64;
  if (li >= longs.length) return 0;
  let value = BigInt.asUintN(64, longs[li]) >> BigInt(offset);
  if (offset + bits > 64 && li + 1 < longs.length) value |= BigInt.asUintN(64, longs[li + 1]) << BigInt(64 - offset);
  return Number(value & mask);
}

// Desde la 20w17a (1.16) los datos ya no se parten entre longs.
const NO_SPANNING_SINCE = 2529;
// Desde la 17w47a (1.13) los bloques tienen nombre en vez de número.
const PALETTE_SINCE = 1451;

function heightmapValue(longs, index, dataVersion) {
  if (!longs || !longs.length) return null;
  const spanning = dataVersion < NO_SPANNING_SINCE;
  // 256 alturas; se deduce cuántos bits usa cada una por el largo del arreglo.
  const bits = spanning ? Math.round((longs.length * 64) / 256) : bitsForLength(longs.length);
  return unpack(longs, bits, index, spanning);
}

// Cuántos bits por altura usa un mapa de alturas sin partir, según cuántos longs tiene.
function bitsForLength(len) {
  for (let bits = 1; bits <= 32; bits++) {
    if (Math.ceil(256 / Math.floor(64 / bits)) === len) return bits;
  }
  return 9;
}

// ---------- Bloques de cada columna ----------

// Ids numéricos de las versiones viejas (antes de la 1.13) → nombre moderno.
const LEGACY_IDS = {
  1: 'stone', 2: 'grass_block', 3: 'dirt', 4: 'cobblestone', 5: 'oak_planks', 7: 'bedrock', 8: 'water', 9: 'water', 10: 'lava', 11: 'lava',
  12: 'sand', 13: 'gravel', 14: 'gold_ore', 15: 'iron_ore', 16: 'coal_ore', 17: 'oak_log', 18: 'oak_leaves', 20: 'glass', 24: 'sandstone',
  31: 'grass', 35: 'white_wool', 37: 'dandelion', 38: 'poppy', 43: 'stone_slab', 44: 'stone_slab', 45: 'bricks', 48: 'mossy_cobblestone',
  49: 'obsidian', 53: 'oak_stairs', 54: 'chest', 60: 'farmland', 78: 'snow', 79: 'ice', 80: 'snow_block', 81: 'cactus', 82: 'clay',
  83: 'sugar_cane', 85: 'oak_fence', 86: 'pumpkin', 87: 'netherrack', 88: 'soul_sand', 89: 'glowstone', 98: 'stone_bricks', 99: 'brown_mushroom_block',
  100: 'red_mushroom_block', 103: 'melon', 106: 'vine', 110: 'mycelium', 111: 'lily_pad', 112: 'nether_bricks', 121: 'end_stone', 159: 'white_terracotta',
  161: 'acacia_leaves', 162: 'acacia_log', 172: 'terracotta', 174: 'packed_ice', 179: 'red_sandstone', 208: 'dirt_path',
};

// Colores para el mapa. Los que no están se deducen por el nombre.
const COLORS = {
  grass_block: [110, 160, 70], dirt: [134, 96, 67], coarse_dirt: [119, 85, 59], rooted_dirt: [144, 103, 76], podzol: [91, 63, 24], mycelium: [111, 99, 105],
  dirt_path: [148, 121, 65], farmland: [110, 75, 45], mud: [60, 57, 61], moss_block: [89, 109, 45], clay: [160, 166, 179],
  sand: [219, 207, 163], red_sand: [190, 102, 33], gravel: [131, 127, 126], suspicious_sand: [219, 207, 163],
  stone: [125, 125, 125], cobblestone: [122, 122, 122], deepslate: [80, 80, 82], andesite: [136, 136, 137], diorite: [188, 188, 188], granite: [149, 103, 85],
  tuff: [108, 109, 102], calcite: [223, 224, 220], dripstone_block: [134, 107, 92], bedrock: [85, 85, 85], obsidian: [20, 18, 30],
  water: [52, 92, 196], bubble_column: [52, 92, 196], lava: [212, 90, 18], ice: [145, 183, 253], packed_ice: [141, 180, 250], blue_ice: [116, 167, 253],
  snow: [248, 254, 254], snow_block: [248, 254, 254], powder_snow: [248, 253, 253],
  sandstone: [216, 203, 155], red_sandstone: [186, 99, 29], terracotta: [152, 94, 67],
  netherrack: [111, 54, 52], soul_sand: [81, 62, 50], soul_soil: [75, 57, 46], basalt: [80, 81, 86], blackstone: [42, 36, 41], crimson_nylium: [130, 31, 31],
  warped_nylium: [43, 114, 101], glowstone: [171, 131, 84], magma_block: [142, 63, 31], nether_wart_block: [114, 2, 2], warped_wart_block: [22, 119, 121],
  end_stone: [219, 222, 158], purpur_block: [169, 125, 169], chorus_plant: [93, 57, 93], chorus_flower: [151, 120, 151],
  cactus: [85, 127, 43], sugar_cane: [148, 192, 101], pumpkin: [198, 118, 24], melon: [111, 145, 30], hay_block: [166, 136, 38], lily_pad: [32, 128, 48],
  bamboo: [93, 144, 19], kelp: [55, 110, 40], seagrass: [52, 92, 196], vine: [56, 95, 31], glass: [175, 213, 219],
  white_wool: [234, 236, 237], bricks: [150, 97, 83], stone_bricks: [122, 121, 122], nether_bricks: [44, 21, 26], prismarine: [99, 156, 151],
  chest: [162, 115, 50], crafting_table: [119, 73, 42], furnace: [110, 110, 110], torch: [255, 200, 90],
  brown_mushroom_block: [149, 111, 81], red_mushroom_block: [200, 46, 45], mushroom_stem: [203, 196, 185], sculk: [12, 29, 36],
  mangrove_roots: [74, 59, 38], muddy_mangrove_roots: [70, 59, 45], amethyst_block: [133, 97, 191], copper_block: [192, 107, 79],
};

const LEAF_COLOR = [56, 118, 29];
const LOG_COLOR = [102, 81, 50];

function colorFor(fullName) {
  const name = String(fullName || '').replace(/^minecraft:/, '');
  if (COLORS[name]) return COLORS[name];
  if (name.endsWith('_leaves')) return name.startsWith('cherry') ? [229, 172, 196] : name.startsWith('azalea') || name.startsWith('flowering') ? [99, 133, 49] : LEAF_COLOR;
  if (/_(log|wood|stem|hyphae)$/.test(name)) return LOG_COLOR;
  if (name.endsWith('_planks') || name.includes('_stairs') || name.includes('_slab') || name.includes('_fence') || name.includes('_door')) {
    if (name.includes('stone') || name.includes('brick') || name.includes('cobble') || name.includes('deepslate')) return [118, 118, 118];
    return [162, 130, 78];
  }
  if (name.endsWith('_terracotta') || name.endsWith('_concrete') || name.endsWith('_wool') || name.endsWith('_carpet')) {
    const dyes = { white: [222, 222, 222], orange: [224, 97, 1], magenta: [169, 48, 159], light_blue: [36, 137, 199], yellow: [241, 175, 21], lime: [94, 169, 24], pink: [214, 101, 143], gray: [55, 58, 62], light_gray: [125, 125, 115], cyan: [21, 119, 136], purple: [100, 32, 156], blue: [45, 47, 143], brown: [96, 60, 32], green: [73, 91, 36], red: [142, 33, 33], black: [8, 10, 15] };
    const dye = Object.keys(dyes).sort((a, b) => b.length - a.length).find((d) => name.startsWith(`${d}_`));
    const c = dye ? dyes[dye] : [152, 94, 67];
    return name.endsWith('_terracotta') ? c.map((v) => Math.round(v * 0.75 + 30)) : c;
  }
  if (name.includes('grass') || name.includes('fern') || name.includes('bush')) return [96, 150, 60];
  if (name.includes('flower') || ['poppy', 'dandelion', 'cornflower', 'allium', 'azure_bluet', 'oxeye_daisy', 'lily_of_the_valley'].includes(name) || name.endsWith('_tulip')) return [124, 168, 64];
  if (name.includes('ore')) return [125, 125, 125];
  if (name.includes('ice')) return [145, 183, 253];
  if (name.includes('snow')) return [248, 254, 254];
  if (name.includes('sand')) return [219, 207, 163];
  if (name.includes('copper')) return [192, 107, 79];
  if (name.includes('glass')) return [175, 213, 219];
  if (name.includes('rail')) return [130, 118, 100];
  if (name === 'air' || name === 'cave_air' || name === 'void_air') return null;
  return [140, 140, 140];
}

// Nombre de una entrada de la paleta. Desde Minecraft 26 los bloques sin
// propiedades se guardan solo con el nombre ({"": nombre}) y el resto como { id, properties }.
function paletteName(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') return entry;
  return entry.Name || entry.id || entry[''] || null;
}

const WATERLOGGED_PLANTS = new Set(['seagrass', 'tall_seagrass', 'kelp', 'kelp_plant', 'bubble_column']);

// Sección (16 bloques de alto) que contiene la altura y.
function sectionsOf(chunk, dataVersion) {
  const level = dataVersion >= 2844 ? chunk : chunk.Level || chunk;
  const list = level.sections || level.Sections || [];
  const byY = new Map();
  for (const s of list) {
    const y = typeof s.Y === 'number' ? s.Y : 0;
    byY.set(y, s);
  }
  return byY;
}

function blockAt(section, x, y, z, dataVersion) {
  if (!section) return null;
  const index = ((y & 15) * 16 + z) * 16 + x;
  if (dataVersion >= 2844 || section.block_states) {
    const states = section.block_states;
    if (!states || !states.palette) return null;
    const palette = states.palette;
    if (palette.length === 1 || !states.data) return paletteName(palette[0]);
    const bits = Math.max(4, Math.ceil(Math.log2(palette.length)));
    return paletteName(palette[unpack(states.data, bits, index, false)]);
  }
  if (dataVersion >= PALETTE_SINCE) {
    const palette = section.Palette;
    if (!palette || !section.BlockStates) return null;
    const bits = Math.max(4, Math.ceil(Math.log2(palette.length)));
    return paletteName(palette[unpack(section.BlockStates, bits, index, dataVersion < NO_SPANNING_SINCE)]);
  }
  // Antes de la 1.13: un byte por bloque.
  if (!section.Blocks) return null;
  const id = section.Blocks[index] & 0xff;
  return LEGACY_IDS[id] || (id === 0 ? 'air' : 'stone');
}

function chunkDataVersion(chunk) {
  return typeof chunk.DataVersion === 'number' ? chunk.DataVersion : 0;
}

function isFull(chunk, dataVersion) {
  const level = dataVersion >= 2844 ? chunk : chunk.Level || chunk;
  const status = String(level.Status || level.status || '');
  if (!status) return Boolean(level.HeightMap || level.Heightmaps);
  return /full|postprocessed|fullchunk/.test(status);
}

// Las 256 columnas de un chunk: { name, y, depth } (depth = agua encima del piso).
function columns(chunk) {
  const dv = chunkDataVersion(chunk);
  if (!isFull(chunk, dv)) return null;
  const level = dv >= 2844 ? chunk : chunk.Level || chunk;
  const sections = sectionsOf(chunk, dv);
  const minSection = typeof level.yPos === 'number' ? level.yPos : dv >= 2844 ? -4 : 0;
  const minY = minSection * 16;
  const out = new Array(256);
  if (dv < PALETTE_SINCE) {
    const hm = level.HeightMap;
    for (let i = 0; i < 256; i++) {
      const x = i & 15;
      const z = i >> 4;
      let y = hm ? hm[i] - 1 : 64;
      let name = null;
      for (; y >= 0; y--) {
        name = blockAt(sections.get(y >> 4), x, y, z, dv);
        if (name && name !== 'air') break;
      }
      let depth = 0;
      if (name === 'water') {
        let yy = y;
        while (yy > 0 && blockAt(sections.get((yy - 1) >> 4), x, yy - 1, z, dv) === 'water') yy--;
        depth = y - yy + 1;
      }
      out[i] = { name, y, depth };
    }
    return out;
  }
  const maps = level.Heightmaps || {};
  const motion = maps.MOTION_BLOCKING || maps.WORLD_SURFACE;
  const floor = maps.OCEAN_FLOOR;
  for (let i = 0; i < 256; i++) {
    const x = i & 15;
    const z = i >> 4;
    const h = heightmapValue(motion, i, dv);
    if (h === null) {
      out[i] = null;
      continue;
    }
    let y = minY + h - 1;
    let name = blockAt(sections.get(Math.floor(y / 16)), x, ((y % 16) + 16) % 16, z, dv);
    // Los bloques "de aire" o vacíos: baja un poco hasta encontrar algo.
    for (let tries = 0; tries < 8 && (!name || /(^|:)(air|cave_air|void_air)$/.test(name)); tries++) {
      y--;
      name = blockAt(sections.get(Math.floor(y / 16)), x, ((y % 16) + 16) % 16, z, dv);
    }
    let depth = 0;
    const short = String(name || '').replace(/^minecraft:/, '');
    if (short === 'water' || WATERLOGGED_PLANTS.has(short)) {
      const f = heightmapValue(floor, i, dv);
      depth = f === null ? 4 : Math.max(1, y - (minY + f - 1));
      name = 'water';
    }
    out[i] = { name, y, depth };
  }
  return out;
}

// Dibuja una región entera: 512×512 píxeles (un píxel por bloque), RGBA.
// Lo que todavía no se generó queda transparente.
async function renderRegion(file) {
  const buf = await fs.promises.readFile(file);
  const rgba = Buffer.alloc(512 * 512 * 4);
  const heights = new Int16Array(512 * 512).fill(-32768);
  if (buf.length < 2 * SECTOR) return { rgba, chunks: 0 };
  let chunks = 0;
  const locs = locations(buf);
  for (const loc of locs) {
    if (!loc) continue;
    const chunk = readChunk(buf, loc, file);
    if (!chunk) continue;
    const cols = columns(chunk);
    if (!cols) continue;
    chunks++;
    const cx = loc.index % 32;
    const cz = Math.floor(loc.index / 32);
    for (let i = 0; i < 256; i++) {
      const col = cols[i];
      if (!col || !col.name) continue;
      const px = cx * 16 + (i & 15);
      const pz = cz * 16 + (i >> 4);
      const base = colorFor(col.name);
      if (!base) continue;
      let [r, g, b] = base;
      if (col.depth) {
        // Agua: más oscura cuanto más profunda.
        const k = Math.max(0.45, 1 - col.depth * 0.04);
        r *= k;
        g *= k;
        b *= k;
      }
      const o = (pz * 512 + px) * 4;
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = 255;
      heights[pz * 512 + px] = col.depth ? -32767 : col.y;
    }
  }
  // Sombra según el desnivel con el bloque de arriba (como los mapas del juego).
  for (let z = 1; z < 512; z++) {
    for (let x = 0; x < 512; x++) {
      const h = heights[z * 512 + x];
      const north = heights[(z - 1) * 512 + x];
      if (h <= -32767 || north <= -32767) continue;
      const k = h > north ? 1.12 : h < north ? 0.84 : 1;
      if (k === 1) continue;
      const o = (z * 512 + x) * 4;
      rgba[o] = Math.min(255, rgba[o] * k);
      rgba[o + 1] = Math.min(255, rgba[o + 1] * k);
      rgba[o + 2] = Math.min(255, rgba[o + 2] * k);
    }
  }
  return { rgba, chunks };
}

// Altura del suelo en un punto (para poner el spawn arriba del terreno).
async function surfaceY(dir, x, z) {
  const rx = Math.floor(x / 512);
  const rz = Math.floor(z / 512);
  let buf;
  try {
    buf = await fs.promises.readFile(path.join(dir, 'region', `r.${rx}.${rz}.mca`));
  } catch {
    return null;
  }
  const cx = Math.floor(x / 16) - rx * 32;
  const cz = Math.floor(z / 16) - rz * 32;
  const loc = locations(buf)[cz * 32 + cx];
  if (!loc) return null;
  const chunk = readChunk(buf, loc, null);
  const cols = chunk && columns(chunk);
  if (!cols) return null;
  const col = cols[(((z % 16) + 16) % 16) * 16 + (((x % 16) + 16) % 16)];
  return col ? col.y + 1 : null;
}

// ---------- Borrar chunks ----------

// Tiempo que pasó algún jugador cerca de cada chunk (en ticks; 20 = un segundo).
function inhabitedTime(chunk) {
  const dv = chunkDataVersion(chunk);
  const level = dv >= 2844 ? chunk : chunk.Level || chunk;
  const v = level.InhabitedTime;
  return v === undefined ? null : Number(v);
}

// Mira qué chunks de una región tienen menos de `minTicks` de visita. Devuelve
// los índices a borrar y cuánto ocupan. `keep(cx, cz)` protege chunks.
async function scanUnvisited(file, minTicks, keep) {
  const buf = await fs.promises.readFile(file);
  if (buf.length < 2 * SECTOR) return { remove: [], bytes: 0, total: 0 };
  const m = /r\.(-?\d+)\.(-?\d+)\.mca$/.exec(file);
  const rx = Number(m[1]);
  const rz = Number(m[2]);
  const remove = [];
  let bytes = 0;
  let total = 0;
  for (const loc of locations(buf)) {
    if (!loc) continue;
    total++;
    const cx = rx * 32 + (loc.index % 32);
    const cz = rz * 32 + Math.floor(loc.index / 32);
    if (keep && keep(cx, cz)) continue;
    const chunk = readChunk(buf, loc, file);
    if (!chunk) continue;
    const t = inhabitedTime(chunk);
    if (t !== null && t < minTicks) {
      remove.push(loc.index);
      bytes += loc.count * SECTOR;
    }
  }
  return { remove, bytes, total };
}

// Reescribe una región sin los chunks indicados, compactando el archivo.
// Si no queda ningún chunk, borra el archivo.
async function rewriteWithout(file, removeIndexes) {
  let buf;
  try {
    buf = await fs.promises.readFile(file);
  } catch {
    return 0;
  }
  if (buf.length < 2 * SECTOR) return 0;
  const remove = new Set(removeIndexes);
  const header = Buffer.alloc(2 * SECTOR);
  const parts = [];
  let next = 2;
  let kept = 0;
  for (const loc of locations(buf)) {
    if (!loc || remove.has(loc.index)) {
      if (loc && remove.has(loc.index)) {
        // Un chunk enorme guardado aparte (.mcc) también se borra.
        const raw = buf[loc.offset * SECTOR + 4];
        if (raw & 0x80) {
          const m = /r\.(-?\d+)\.(-?\d+)\.mca$/.exec(file);
          const cx = Number(m[1]) * 32 + (loc.index % 32);
          const cz = Number(m[2]) * 32 + Math.floor(loc.index / 32);
          await fs.promises.rm(path.join(path.dirname(file), `c.${cx}.${cz}.mcc`), { force: true });
        }
      }
      continue;
    }
    // El último del archivo puede venir sin relleno: sin completarlo, los que
    // siguen quedarían corridos y se perderían.
    const data = Buffer.alloc(loc.count * SECTOR);
    buf.copy(data, 0, loc.offset * SECTOR, (loc.offset + loc.count) * SECTOR);
    header.writeUInt32BE(((next << 8) | loc.count) >>> 0, loc.index * 4);
    header.writeUInt32BE(loc.timestamp, SECTOR + loc.index * 4);
    parts.push(data);
    next += loc.count;
    kept++;
  }
  const before = buf.length;
  if (!kept) {
    await fs.promises.rm(file, { force: true });
    return before;
  }
  const out = Buffer.concat([header, ...parts]);
  const tmp = `${file}.tmp`;
  await fs.promises.writeFile(tmp, out);
  await fs.promises.rename(tmp, file);
  return before - out.length;
}

module.exports = { DIMENSIONS, dimensionDirs, dimensionDir, listRegions, locations, readChunk, columns, renderRegion, surfaceY, scanUnvisited, rewriteWithout, colorFor, unpack };
