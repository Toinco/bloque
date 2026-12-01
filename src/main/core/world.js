const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { worldFolders } = require('./backups');
const nbt = require('./nbt');
const region = require('./region');
const { readSpawn } = require('./warmup');
const datapack = require('./datapack');

const execFileAsync = promisify(execFile);

// Antes de la 1.14, server.properties guardaba dificultad y modo de juego como números.
const NAMED_SINCE = Date.parse('2019-04-23T00:00:00Z');
// simulation-distance existe desde la 1.18.
const SIMULATION_SINCE = Date.parse('2021-11-30T00:00:00Z');
// Desde la 1.19 los tipos de mundo se escriben como "minecraft:flat".
const NAMESPACED_TYPES_SINCE = Date.parse('2022-06-07T00:00:00Z');

const DIFFICULTIES = ['peaceful', 'easy', 'normal', 'hard'];
const GAMEMODES = ['survival', 'creative', 'adventure', 'spectator'];
// La barra de ubicación existe desde la 1.21.6.
const LOCATOR_SINCE = Date.parse('2025-06-17T00:00:00Z');
const LEVEL_TYPES = ['normal', 'flat', 'large_biomes', 'amplified'];
const OLD_LEVEL_TYPES = { normal: 'default', flat: 'flat', large_biomes: 'largeBiomes', amplified: 'amplified' };

// Reglas del juego que se pueden prender y apagar con un botón. Desde la
// 1.21.11 los nombres pasaron a minúsculas con guion bajo; se mandan las dos
// formas y el server ignora la que no conoce.
const GAMERULES = {
  keepInventory: 'keep_inventory',
  doDaylightCycle: 'advance_time',
  doWeatherCycle: 'advance_weather',
  mobGriefing: 'mob_griefing',
  doFireTick: 'fire_spread_radius_around_player',
  playersSleepingPercentage: 'players_sleeping_percentage',
  showDeathMessages: 'show_death_messages',
  doInsomnia: 'spawn_phantoms',
  // La barra que muestra dónde está cada jugador, arriba de la experiencia (1.21.6+).
  locatorBar: 'locator_bar',
};

const released = (meta) => (meta.releaseTime ? Date.parse(meta.releaseTime) : Infinity);

function minecraftDir() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), '.minecraft');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'minecraft');
  return path.join(os.homedir(), '.minecraft');
}

function checkWorldName(name) {
  const clean = String(name || '').trim();
  if (!/^[\w][\w -]{0,31}$/.test(clean)) throw new Error('El nombre del mundo puede tener letras, números, espacios y guiones (hasta 32).');
  return clean;
}

// "Mundo de José (2)" → "Mundo de Jose 2": un mundo que viene de afuera puede
// tener cualquier nombre.
function tidyWorldName(name) {
  const clean = String(name)
    .normalize('NFD')
    .replace(/[^\w -]+/g, '')
    .replace(/^[\s-]+/, '')
    .slice(0, 32)
    .trim();
  return clean || 'importado';
}

async function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) total += (await fs.promises.stat(full).catch(() => ({ size: 0 }))).size;
    }
  }
  return total;
}

// Busca dentro de una carpeta (por ejemplo, un .zip descomprimido) la que tiene el level.dat.
async function findLevel(dir, depth = 3) {
  if (fs.existsSync(path.join(dir, 'level.dat'))) return dir;
  if (depth <= 0) return null;
  let entries = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === '__MACOSX') continue;
    const found = await findLevel(path.join(dir, entry.name), depth - 1);
    if (found) return found;
  }
  return null;
}

class Worlds {
  constructor(store, runner) {
    this.store = store;
    this.runner = runner;
  }

  isRunning(id) {
    return this.runner.state().serverId === id && Boolean(this.runner.proc);
  }

  requireStopped(id, what) {
    if (this.isRunning(id)) throw new Error(`Apagá el server para ${what}.`);
  }

  // ---------- Ajustes del mundo ----------

  async getSettings(id) {
    const meta = await this.store.get(id);
    const props = await this.store.properties(id);
    const named = released(meta) >= NAMED_SINCE;
    const fromNumber = (list, value, fallback) => (/^\d+$/.test(value || '') ? list[Number(value)] || fallback : value || fallback);
    const levelType = String(props['level-type'] || 'normal').replace(/^minecraft:/, '').toLowerCase();
    return {
      difficulty: named ? props.difficulty || 'easy' : fromNumber(DIFFICULTIES, props.difficulty, 'easy'),
      gamemode: named ? props.gamemode || 'survival' : fromNumber(GAMEMODES, props.gamemode, 'survival'),
      pvp: props.pvp !== 'false',
      hardcore: props.hardcore === 'true',
      allowFlight: props['allow-flight'] === 'true',
      maxPlayers: Number(props['max-players'] || 20),
      seed: props['level-seed'] || '',
      viewDistance: Number(props['view-distance'] || 10),
      simulationDistance: Number(props['simulation-distance'] || 10),
      spawnProtection: Number(props['spawn-protection'] || 16),
      levelType: levelType === 'default' ? 'normal' : levelType === 'largebiomes' ? 'large_biomes' : levelType,
      hasSimulation: released(meta) >= SIMULATION_SINCE,
      hasLocatorBar: released(meta) >= LOCATOR_SINCE,
      closedDims: { nether: false, end: false, ...(meta.closedDims || {}) },
      canCloseDims: datapack.supported(meta),
      gamerules: { ...(meta.gamerules || {}) },
      worldExists: (await worldFolders(this.store.dir(id)).catch(() => [])).includes(await this.store.worldName(id)),
    };
  }

  // Guarda los ajustes. Si el server está prendido, aplica en el momento lo que
  // se puede cambiar con comandos y devuelve qué falta reiniciar.
  async setSettings(id, patch) {
    const meta = await this.store.get(id);
    const named = released(meta) >= NAMED_SINCE;
    const props = {};
    const live = [];
    const clamp = (value, min, max) => Math.max(min, Math.min(max, Math.round(Number(value)) || 0));

    if (patch.difficulty !== undefined) {
      if (!DIFFICULTIES.includes(patch.difficulty)) throw new Error('Dificultad inválida.');
      props.difficulty = named ? patch.difficulty : DIFFICULTIES.indexOf(patch.difficulty);
      live.push(`difficulty ${patch.difficulty}`);
    }
    if (patch.gamemode !== undefined) {
      if (!GAMEMODES.includes(patch.gamemode)) throw new Error('Modo de juego inválido.');
      props.gamemode = named ? patch.gamemode : GAMEMODES.indexOf(patch.gamemode);
      live.push(`defaultgamemode ${patch.gamemode}`);
    }
    if (patch.pvp !== undefined) props.pvp = Boolean(patch.pvp);
    if (patch.hardcore !== undefined) props.hardcore = Boolean(patch.hardcore);
    if (patch.allowFlight !== undefined) props['allow-flight'] = Boolean(patch.allowFlight);
    if (patch.maxPlayers !== undefined) props['max-players'] = clamp(patch.maxPlayers, 1, 500);
    if (patch.seed !== undefined) props['level-seed'] = String(patch.seed).replace(/[\r\n]/g, '').trim().slice(0, 64);
    if (patch.viewDistance !== undefined) props['view-distance'] = clamp(patch.viewDistance, 2, 32);
    if (patch.simulationDistance !== undefined && released(meta) >= SIMULATION_SINCE) {
      props['simulation-distance'] = clamp(patch.simulationDistance, 2, 32);
    }
    if (patch.spawnProtection !== undefined) props['spawn-protection'] = clamp(patch.spawnProtection, 0, 64);
    if (patch.levelType !== undefined) {
      if (!LEVEL_TYPES.includes(patch.levelType)) throw new Error('Tipo de mundo inválido.');
      props['level-type'] = released(meta) >= NAMESPACED_TYPES_SINCE ? `minecraft:${patch.levelType}` : OLD_LEVEL_TYPES[patch.levelType];
    }
    if (Object.keys(props).length) await this.store.setProps(id, props);

    if (patch.gamerules) {
      const rules = { ...(meta.gamerules || {}) };
      for (const [rule, value] of Object.entries(patch.gamerules)) {
        if (!(rule in GAMERULES)) continue;
        rules[rule] = typeof value === 'number' ? clamp(value, 0, 100) : Boolean(value);
        live.push(...this.gameruleCommands(rule, rules[rule]));
      }
      await this.store.setFlags(id, { gamerules: rules });
    }

    if (patch.closedDims) {
      const before = { nether: false, end: false, ...(meta.closedDims || {}) };
      const closed = { nether: Boolean(patch.closedDims.nether), end: Boolean(patch.closedDims.end) };
      if ((closed.nether || closed.end) && !datapack.supported(meta)) throw new Error('Cerrar el Nether o el End necesita Minecraft 1.13 o más nuevo (y que el datapack de Bloque ande en esta versión).');
      if (closed.nether !== before.nether || closed.end !== before.end) {
        await this.store.setFlags(id, { closedDims: closed });
        live.push(...datapack.dimensionCommands(closed));
      }
    }

    const running = this.isRunning(id) && this.runner.state().status === 'running';
    if (running) for (const command of live) this.runner.sendCommand(command, { echo: false });
    const needsRestart = running && Object.keys(props).some((k) => !['difficulty', 'gamemode'].includes(k));
    return { settings: await this.getSettings(id), needsRestart };
  }

  gameruleCommands(rule, value) {
    // Desde la 1.21.11 el fuego es un número: hasta qué distancia de un jugador se propaga.
    const modern = rule === 'doFireTick' ? (value ? 128 : 0) : value;
    return [`gamerule ${rule} ${value}`, `gamerule ${GAMERULES[rule]} ${modern}`];
  }

  // Al prender el server se vuelven a mandar las reglas guardadas (por si se
  // cambió de mundo o se restauró un backup).
  async applyGamerules(id) {
    const meta = await this.store.get(id);
    for (const [rule, value] of Object.entries(meta.gamerules || {})) {
      for (const command of this.gameruleCommands(rule, value)) this.runner.sendCommand(command, { echo: false });
    }
    if (meta.closedDims && datapack.supported(meta)) for (const command of datapack.dimensionCommands(meta.closedDims)) this.runner.sendCommand(command, { echo: false });
  }

  // ---------- Varios mundos ----------

  // Paper guarda el Nether y el End en carpetas propias (mundo_nether,
  // mundo_the_end): se muestran juntas como un solo mundo.
  async list(id) {
    const dir = this.store.dir(id);
    const active = await this.store.worldName(id);
    const folders = await worldFolders(dir).catch(() => []);
    const bases = [...new Set(folders.map((f) => f.replace(/_(nether|the_end)$/, '')).filter((f) => folders.includes(f)))];
    if (!bases.includes(active)) bases.push(active);
    return Promise.all(
      bases.sort().map(async (name) => {
        const exists = folders.includes(name);
        const level = path.join(dir, name, 'level.dat');
        const parts = folders.filter((f) => f === name || f === `${name}_nether` || f === `${name}_the_end`);
        let size = 0;
        for (const part of parts) size += await dirSize(path.join(dir, part));
        return {
          name,
          active: name === active,
          exists,
          size,
          lastPlayed: exists ? (await fs.promises.stat(level)).mtime.toISOString() : null,
        };
      }),
    );
  }

  async create(id, { name, seed, levelType }) {
    this.requireStopped(id, 'crear otro mundo');
    const clean = checkWorldName(name);
    if (fs.existsSync(path.join(this.store.dir(id), clean))) throw new Error('Ya hay un mundo con ese nombre.');
    await this.store.setProps(id, { 'level-name': clean });
    await this.setSettings(id, { seed: seed || '', ...(levelType ? { levelType } : {}) });
    return this.list(id);
  }

  async switchTo(id, name) {
    this.requireStopped(id, 'cambiar de mundo');
    const clean = checkWorldName(name);
    if (!fs.existsSync(path.join(this.store.dir(id), clean, 'level.dat'))) throw new Error('Ese mundo no existe.');
    await this.store.setProps(id, { 'level-name': clean });
    return this.list(id);
  }

  // Carpetas que forman un mundo (para borrarlo o copiarlo).
  async parts(id, name) {
    const folders = await worldFolders(this.store.dir(id)).catch(() => []);
    return folders.filter((f) => f === name || f === `${name}_nether` || f === `${name}_the_end`);
  }

  // ---------- Importar y exportar ----------

  // Mundos de un jugador que hay en esta compu (los del launcher oficial).
  async listSaves() {
    const saves = path.join(minecraftDir(), 'saves');
    let names = [];
    try {
      names = await fs.promises.readdir(saves, { withFileTypes: true });
    } catch {
      return [];
    }
    const list = await Promise.all(
      names
        .filter((e) => e.isDirectory() && fs.existsSync(path.join(saves, e.name, 'level.dat')))
        .map(async (e) => {
          const dir = path.join(saves, e.name);
          const stat = await fs.promises.stat(path.join(dir, 'level.dat'));
          let icon = null;
          try {
            const png = await fs.promises.readFile(path.join(dir, 'icon.png'));
            if (png.length < 200 * 1024) icon = `data:image/png;base64,${png.toString('base64')}`;
          } catch {
            icon = null;
          }
          return { name: e.name, path: dir, lastPlayed: stat.mtime.toISOString(), icon };
        }),
    );
    return list.sort((a, b) => b.lastPlayed.localeCompare(a.lastPlayed));
  }

  // Trae un mundo de un jugador (carpeta o .zip). Con asNew queda como un mundo
  // más del server; si no, reemplaza al actual (main.js hace un backup antes).
  async import(id, source, { asNew = false, name } = {}) {
    this.requireStopped(id, 'importar un mundo');
    const dir = this.store.dir(id);
    const staging = path.join(dir, '.importando');
    await fs.promises.rm(staging, { recursive: true, force: true });
    await fs.promises.mkdir(staging, { recursive: true });
    try {
      let from = source;
      if (/\.zip$/i.test(source)) {
        await execFileAsync('tar', ['-x', '-f', source, '-C', staging]);
        from = await findLevel(staging);
      } else {
        from = await findLevel(source, 1);
      }
      if (!from) throw new Error('No encontré un mundo de Minecraft ahí (falta el archivo level.dat).');

      const active = await this.store.worldName(id);
      const target = asNew ? checkWorldName(tidyWorldName(name || path.basename(from))) : active;
      if (asNew && fs.existsSync(path.join(dir, target))) throw new Error('Ya hay un mundo con ese nombre en el server.');
      if (!asNew) {
        for (const part of await this.parts(id, active)) await fs.promises.rm(path.join(dir, part), { recursive: true, force: true });
      }
      const dest = path.join(dir, target);
      if (from.startsWith(staging)) await fs.promises.rename(from, dest);
      else await fs.promises.cp(from, dest, { recursive: true });
      // El candado del juego de un jugador no sirve en el server.
      await fs.promises.rm(path.join(dest, 'session.lock'), { force: true });
      // Paper separa solo el Nether y el End la primera vez que lo prende.
      if (asNew) await this.store.setProps(id, { 'level-name': target });
      return { name: target };
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true });
    }
  }

  // Arma una copia del mundo como la usa el juego de un jugador: con Paper, el
  // Nether y el End vuelven adentro de la carpeta principal (DIM-1 y DIM1).
  async stageExport(id, staging) {
    const dir = this.store.dir(id);
    const name = await this.store.worldName(id);
    if (!fs.existsSync(path.join(dir, name, 'level.dat'))) throw new Error('Este server todavía no tiene mundo. Prendelo una vez para crearlo.');
    const dest = path.join(staging, name);
    await fs.promises.cp(path.join(dir, name), dest, { recursive: true });
    for (const [suffix, dim] of [['_nether', 'DIM-1'], ['_the_end', 'DIM1']]) {
      const split = path.join(dir, `${name}${suffix}`, dim);
      if (fs.existsSync(split)) {
        await fs.promises.rm(path.join(dest, dim), { recursive: true, force: true });
        await fs.promises.cp(split, path.join(dest, dim), { recursive: true });
      }
    }
    await fs.promises.rm(path.join(dest, 'session.lock'), { force: true });
    return dest;
  }

  // Exporta el mundo para jugarlo solo: directo a los mundos del launcher, o a un .zip.
  async export(id, { toSaves = true, zipPath } = {}, pause) {
    const meta = await this.store.get(id);
    const staging = path.join(os.tmpdir(), `bloque-exportar-${Date.now()}`);
    await fs.promises.mkdir(staging, { recursive: true });
    try {
      if (this.isRunning(id) && pause) await pause.before();
      let folder;
      try {
        folder = await this.stageExport(id, staging);
      } finally {
        if (this.isRunning(id) && pause) await pause.after();
      }
      if (toSaves) {
        const saves = path.join(minecraftDir(), 'saves');
        await fs.promises.mkdir(saves, { recursive: true });
        const base = `${meta.name} (server)`.replace(/[\\/:*?"<>|]/g, '');
        let name = base;
        for (let n = 2; fs.existsSync(path.join(saves, name)); n++) name = `${base} ${n}`;
        await fs.promises.cp(folder, path.join(saves, name), { recursive: true });
        return { where: 'saves', name };
      }
      if (!zipPath) throw new Error('Elegí dónde guardar el .zip.');
      await execFileAsync('tar', ['-c', '-f', zipPath, '--format', 'zip', '-C', staging, path.basename(folder)], { maxBuffer: 16 * 1024 * 1024 });
      return { where: 'zip', path: zipPath };
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true });
    }
  }
}

// ---------- Nether, End y chunks sin visitar ----------

Worlds.prototype.resetDimension = async function resetDimension(id, dim) {
  this.requireStopped(id, 'reiniciar esa dimensión');
  if (!['nether', 'end'].includes(dim)) throw new Error('Solo se pueden reiniciar el Nether o el End.');
  const serverDir = this.store.dir(id);
  const world = await this.store.worldName(id);
  let removed = 0;
  for (const dir of region.dimensionDirs(serverDir, world, dim)) {
    if (!fs.existsSync(dir)) continue;
    for (const sub of ['region', 'entities', 'poi']) {
      const target = path.join(dir, sub);
      if (!fs.existsSync(target)) continue;
      removed += await dirSize(target);
      await fs.promises.rm(target, { recursive: true, force: true });
    }
    // Minecraft 26: la pelea con el dragón se guarda aparte.
    if (dim === 'end') await fs.promises.rm(path.join(dir, 'data', 'minecraft', 'ender_dragon_fight.dat'), { force: true });
  }
  // Versiones anteriores: la pelea con el dragón está en level.dat. Sin borrarla,
  // el End nuevo quedaría sin dragón.
  if (dim === 'end') {
    for (const folder of [world, `${world}_the_end`]) {
      const file = path.join(serverDir, folder, 'level.dat');
      if (!fs.existsSync(file)) continue;
      try {
        const level = await nbt.readFile(file);
        const data = level.Data || {};
        let changed = nbt.removeKey(data, 'DragonFight');
        if (data.DimensionData && data.DimensionData['1']) changed = nbt.removeKey(data.DimensionData['1'], 'DragonFight') || changed;
        if (changed) await nbt.writeGzipFile(file, level);
      } catch {
        // level.dat ilegible: se deja como está.
      }
    }
  }
  return { removed };
};

// Chunks que nadie visitó (menos de minSeconds con algún jugador cerca). Nunca
// toca los que están cerca del spawn ni en las zonas protegidas.
Worlds.prototype.pruneWalk = async function pruneWalk(id, { minSeconds = 30, keepRadius = 256, apply = false } = {}) {
  this.requireStopped(id, 'borrar chunks');
  const serverDir = this.store.dir(id);
  const world = await this.store.worldName(id);
  const meta = await this.store.get(id);
  const spawn = await readSpawn(path.join(serverDir, world));
  const zones = meta.zones || [];
  const minTicks = Math.max(1, minSeconds) * 20;
  const result = { chunks: 0, bytes: 0, total: 0, freed: 0 };
  for (const dim of region.DIMENSIONS) {
    const dir = region.dimensionDir(serverDir, world, dim);
    if (!dir) continue;
    const center = dim === 'overworld' ? spawn : dim === 'nether' ? { x: spawn.x / 8, z: spawn.z / 8 } : { x: 0, z: 0 };
    const keep = (cx, cz) => {
      const bx = cx * 16 + 8;
      const bz = cz * 16 + 8;
      if (Math.abs(bx - center.x) <= keepRadius && Math.abs(bz - center.z) <= keepRadius) return true;
      if (dim !== 'overworld') return false;
      return zones.some((zn) => bx >= Math.min(zn.x1, zn.x2) - 32 && bx <= Math.max(zn.x1, zn.x2) + 32 && bz >= Math.min(zn.z1, zn.z2) - 32 && bz <= Math.max(zn.z1, zn.z2) + 32);
    };
    for (const reg of await region.listRegions(path.join(dir, 'region'))) {
      const scan = await region.scanUnvisited(reg.file, minTicks, keep);
      result.chunks += scan.remove.length;
      result.bytes += scan.bytes;
      result.total += scan.total;
      if (apply && scan.remove.length) {
        result.freed += await region.rewriteWithout(reg.file, scan.remove);
        // Los bichos y los puntos de interés de esos chunks van en archivos aparte.
        for (const sub of ['entities', 'poi']) result.freed += await region.rewriteWithout(path.join(dir, sub, path.basename(reg.file)), scan.remove);
      }
    }
  }
  return result;
};

module.exports = { Worlds, minecraftDir, dirSize, DIFFICULTIES, GAMEMODES, LEVEL_TYPES, GAMERULES };
