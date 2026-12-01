const fs = require('fs');
const path = require('path');

// Estadísticas por jugador, leídas de los archivos que el propio juego guarda
// en el mundo (stats/<uuid>.json). El server las escribe cada tanto y al apagarse.

async function readJson(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

const sum = (obj) => Object.values(obj || {}).reduce((a, b) => a + (Number(b) || 0), 0);

function parseModern(stats) {
  const custom = stats['minecraft:custom'] || {};
  const ticks = custom['minecraft:play_time'] || custom['minecraft:play_one_minute'] || 0;
  const cm = ['walk_one_cm', 'sprint_one_cm', 'swim_one_cm', 'fly_one_cm', 'boat_one_cm', 'horse_one_cm', 'aviate_one_cm', 'minecart_one_cm']
    .map((k) => custom[`minecraft:${k}`] || 0)
    .reduce((a, b) => a + b, 0);
  return {
    hours: ticks / 20 / 3600,
    deaths: custom['minecraft:deaths'] || 0,
    mobKills: custom['minecraft:mob_kills'] || 0,
    playerKills: custom['minecraft:player_kills'] || 0,
    mined: sum(stats['minecraft:mined']),
    crafted: sum(stats['minecraft:crafted']),
    km: cm / 100000,
    jumps: custom['minecraft:jump'] || 0,
  };
}

// Antes de la 1.13 las estadísticas eran una lista plana ("stat.deaths").
function parseLegacy(data) {
  const pick = (prefix) => Object.entries(data).filter(([k]) => k.startsWith(prefix)).reduce((a, [, v]) => a + (Number(v) || 0), 0);
  const cm = ['stat.walkOneCm', 'stat.sprintOneCm', 'stat.swimOneCm', 'stat.flyOneCm', 'stat.boatOneCm', 'stat.horseOneCm', 'stat.aviateOneCm'].reduce((a, k) => a + (data[k] || 0), 0);
  return {
    hours: (data['stat.playOneMinute'] || 0) / 20 / 3600,
    deaths: data['stat.deaths'] || 0,
    mobKills: data['stat.mobKills'] || 0,
    playerKills: data['stat.playerKills'] || 0,
    mined: pick('stat.mineBlock.'),
    crafted: pick('stat.craftItem.'),
    km: cm / 100000,
    jumps: data['stat.jump'] || 0,
  };
}

// Si el server pasó de premium a no premium (o al revés), el mismo jugador
// tiene dos archivos, uno por cada identificador: se muestran sumados.
function mergeByName(players) {
  const byName = new Map();
  for (const p of players) {
    const key = p.name.toLowerCase();
    const same = byName.get(key);
    if (!same) {
      byName.set(key, { ...p });
      continue;
    }
    if (p.hours > same.hours) Object.assign(same, { uuid: p.uuid, name: p.name });
    for (const [field, value] of Object.entries(p)) if (typeof value === 'number') same[field] += value;
  }
  return [...byName.values()];
}

async function playerStats(store, id) {
  const dir = store.dir(id);
  // Minecraft 26 guarda las estadísticas en players/stats; antes, en stats.
  const worldDir = await store.worldDir(id);
  const statsDir = fs.existsSync(path.join(worldDir, 'players', 'stats')) ? path.join(worldDir, 'players', 'stats') : path.join(worldDir, 'stats');
  const cache = (await readJson(path.join(dir, 'usercache.json'))) || [];
  const names = new Map(cache.map((e) => [String(e.uuid).toLowerCase(), e.name]));
  let files = [];
  try {
    files = (await fs.promises.readdir(statsDir)).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const players = [];
  for (const file of files) {
    const data = await readJson(path.join(statsDir, file));
    if (!data) continue;
    const uuid = file.replace(/\.json$/, '').toLowerCase();
    const values = data.stats ? parseModern(data.stats) : parseLegacy(data);
    players.push({ uuid, name: names.get(uuid) || uuid.slice(0, 8), ...values });
  }
  return mergeByName(players).sort((a, b) => b.hours - a.hours);
}

module.exports = { playerStats, mergeByName };
