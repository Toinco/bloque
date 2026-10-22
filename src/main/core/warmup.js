const fs = require('fs');
const path = require('path');
const nbt = require('./nbt');
const region = require('./region');

// Precarga del mundo: antes de prender el server lee del disco las regiones
// cerca del spawn y de donde quedó cada jugador. Así quedan en la memoria de la
// compu y el primero que entra no sufre tirones mientras se lee todo.

const MAX_BYTES = 768 * 1024 * 1024;

// Spawn del mundo según la versión (Minecraft 26 lo guarda en "spawn.pos").
function spawnOf(level) {
  const data = level && level.Data;
  if (!data) return { x: 0, z: 0 };
  if (data.spawn && data.spawn.pos && data.spawn.pos.length >= 3) return { x: data.spawn.pos[0], z: data.spawn.pos[2] };
  if (typeof data.SpawnX === 'number') return { x: data.SpawnX, z: data.SpawnZ };
  return { x: 0, z: 0 };
}

async function readSpawn(worldDir) {
  try {
    return spawnOf(await nbt.readFile(path.join(worldDir, 'level.dat')));
  } catch {
    return { x: 0, z: 0 };
  }
}

// Dónde quedó cada jugador (solo los que están en el mundo normal).
async function playerPositions(worldDir) {
  const out = [];
  for (const dir of [path.join(worldDir, 'players', 'data'), path.join(worldDir, 'playerdata')]) {
    let names = [];
    try {
      names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith('.dat'));
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const data = await nbt.readFile(path.join(dir, name));
        const pos = data.Pos;
        const dim = data.Dimension;
        const overworld = dim === undefined || dim === 0 || dim === 'minecraft:overworld';
        if (overworld && pos && pos.length >= 3) out.push({ x: pos[0], z: pos[2], uuid: name.replace(/\.dat$/, '') });
      } catch {
        // Archivo a medio escribir: se saltea.
      }
    }
  }
  return out;
}

async function touch(file) {
  // Leer el archivo entero lo deja en la memoria del sistema; los datos no se guardan.
  return new Promise((resolve) => {
    let bytes = 0;
    fs.createReadStream(file)
      .on('data', (chunk) => {
        bytes += chunk.length;
      })
      .on('error', () => resolve(0))
      .on('end', () => resolve(bytes));
  });
}

async function warm(serverDir, worldName) {
  const dimDir = region.dimensionDir(serverDir, worldName, 'overworld');
  if (!dimDir) return { files: 0, bytes: 0, players: 0 };
  const worldDir = path.join(serverDir, worldName);
  const spawn = await readSpawn(worldDir);
  const players = await playerPositions(worldDir);
  const wanted = new Set();
  const add = (x, z, radius) => {
    const rx = Math.floor(x / 512);
    const rz = Math.floor(z / 512);
    for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) wanted.add(`${rx + dx}.${rz + dz}`);
  };
  add(spawn.x, spawn.z, 1);
  for (const p of players) add(p.x, p.z, 0);
  let bytes = 0;
  let files = 0;
  for (const key of wanted) {
    for (const sub of ['region', 'entities', 'poi']) {
      if (bytes > MAX_BYTES) break;
      const file = path.join(dimDir, sub, `r.${key}.mca`);
      if (!fs.existsSync(file)) continue;
      bytes += await touch(file);
      files++;
    }
  }
  return { files, bytes, players: players.length };
}

module.exports = { warm, readSpawn, spawnOf, playerPositions };
