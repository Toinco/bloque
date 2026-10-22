const fs = require('fs');
const os = require('os');
const path = require('path');
const { downloadFile, fetchJson } = require('./download');
const { installProject, installDatapack, supportsAddons, latestVersion, primaryFile, TARGETS } = require('./addons');
const { isPaperLike } = require('./versions');

// ---------- Plugins y mods "de la casa" ----------

// Instala un proyecto de Modrinth y lo anota en el server, igual que desde la
// pestaña de mods.
async function ensureAddon(store, id, project, title) {
  const meta = await store.get(id);
  const info = meta.addons && meta.addons[project];
  const file = info && (typeof info === 'string' ? info : info.file);
  if (file && fs.existsSync(path.join(store.dir(id), TARGETS[meta.type].dir, file))) return { meta, installed: false };
  return { meta: await store.installAddon(id, project, title), installed: true };
}

// ---------- Pregenerar el mundo (Chunky) ----------

function chunkySupported(meta) {
  return supportsAddons(meta);
}

// Progreso que escribe Chunky en la consola.
function parseChunky(text) {
  const running = /\[Chunky\] Task running for ([^.]+)\. Processed: ([\d,.]+) chunks \(([\d.,]+)%\)(?:, ETA: ([\d:]+))?/i.exec(text);
  if (running) return { status: 'running', world: running[1], percent: Number(running[3].replace(',', '.')), eta: running[4] || null };
  const finished = /\[Chunky\] Task finished for ([^.]+)\./i.exec(text);
  if (finished) return { status: 'done', world: finished[1], percent: 100 };
  const paused = /\[Chunky\] Task (paused|stopped|cancelled)/i.exec(text);
  if (paused) return { status: paused[1] === 'paused' ? 'paused' : 'stopped' };
  return null;
}

function pregenCommands(radius) {
  const r = Math.max(100, Math.min(20000, Math.round(Number(radius) || 2000)));
  return ['chunky spawn', 'chunky shape square', `chunky radius ${r}`, 'chunky start'];
}

// ---------- Mapa del mundo (BlueMap) ----------

function bluemapConfigDir(meta, dir) {
  return isPaperLike(meta) ? path.join(dir, 'plugins', 'BlueMap') : path.join(dir, 'config', 'bluemap');
}

// BlueMap necesita que se acepte la descarga de las texturas del juego (lo
// pide Mojang). La primera vez que arranca crea su configuración con eso en
// "false": la app lo cambia y le pide que recargue.
async function bluemapAccept(meta, dir) {
  const file = path.join(bluemapConfigDir(meta, dir), 'core.conf');
  let text;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch {
    return false;
  }
  if (!/accept-download:\s*false/.test(text)) return false;
  await fs.promises.writeFile(file, text.replace(/accept-download:\s*false/, 'accept-download: true'));
  return true;
}

async function bluemapPort(meta, dir) {
  try {
    const text = await fs.promises.readFile(path.join(bluemapConfigDir(meta, dir), 'webserver.conf'), 'utf8');
    const match = /^\s*port:\s*(\d+)/m.exec(text);
    return match ? Number(match[1]) : 8100;
  } catch {
    return 8100;
  }
}

// ---------- Jugadores de Bedrock (Geyser + Floodgate) ----------

const GEYSER_API = 'https://download.geysermc.org/v2/projects';
const BEDROCK_PORT = 19132;

function bedrockSupported(meta) {
  return isPaperLike(meta) || ['fabric', 'neoforge'].includes(meta.type);
}

// Geyser traduce el juego de celular y consola al de compu. Floodgate deja
// entrar a esos jugadores sin una cuenta de Java.
async function installBedrock(store, id) {
  const meta = await store.get(id);
  if (!bedrockSupported(meta)) throw new Error('Bedrock funciona con servers Paper, Fabric o NeoForge.');
  const dir = store.dir(id);
  let current = meta;
  current = (await ensureAddon(store, id, 'geyser', 'Geyser')).meta;
  if (isPaperLike(meta)) {
    // Floodgate para Paper no está en Modrinth: se baja de la página oficial de GeyserMC.
    const build = await fetchJson(`${GEYSER_API}/floodgate/versions/latest/builds/latest`);
    const download = build.downloads && build.downloads.spigot;
    if (!download) throw new Error('No encontré Floodgate para Paper en la página de GeyserMC.');
    const url = `${GEYSER_API}/floodgate/versions/${build.version}/builds/${build.build}/downloads/spigot`;
    await downloadFile(url, path.join(dir, 'plugins', 'floodgate-spigot.jar'), { sha256: download.sha256 });
    current = await store.setFlags(id, { addons: { ...current.addons, floodgate: { file: 'floodgate-spigot.jar', title: 'Floodgate' } } });
  } else {
    current = (await ensureAddon(store, id, 'floodgate', 'Floodgate')).meta;
  }
  return store.setFlags(id, { bedrock: true });
}

// ---------- Optimización según la compu ----------

// Ajusta memoria, distancia de visión y parámetros de Java a la compu donde
// corre el server. Devuelve los cambios para mostrarlos.
async function optimize(store, id) {
  const meta = await store.get(id);
  const totalMb = Math.floor(os.totalmem() / 1024 / 1024);
  const cores = os.cpus().length;
  const modCount = Object.keys(meta.addons || {}).length + (meta.modpack ? 100 : 0);
  const heavy = meta.type !== 'vanilla' && !isPaperLike(meta) && modCount > 20;
  // Memoria: lo justo para el tipo de server, sin pasar de un tercio de la compu.
  const wanted = heavy ? 8192 : isPaperLike(meta) || meta.type === 'vanilla' ? 4096 : 6144;
  const cap = Math.max(2048, Math.floor(totalMb / 3 / 512) * 512);
  const ramMb = Math.min(wanted, cap);
  const view = cores >= 10 && totalMb >= 16384 ? 12 : cores >= 6 ? 10 : 8;
  const simulation = Math.max(5, view - 4);
  const props = {
    'view-distance': view,
    'simulation-distance': simulation,
    'network-compression-threshold': 256,
    'sync-chunk-writes': false,
  };
  const javaArgs = [];
  if (totalMb >= 12288) javaArgs.push('-XX:+AlwaysPreTouch');
  if (cores >= 8) javaArgs.push(`-XX:ParallelGCThreads=${Math.min(8, cores - 2)}`);
  await store.setProps(id, props);
  await store.setFlags(id, { ramMb, javaArgs });
  return {
    changes: [
      `Memoria: ${(ramMb / 1024).toFixed(1)} GB (antes ${(meta.ramMb / 1024).toFixed(1)} GB)`,
      `Distancia de visión: ${view} chunks`,
      `Distancia de simulación: ${simulation} chunks`,
      'Guardado de chunks sin esperar al disco (más fluido)',
      ...(javaArgs.length ? [`Java: ${javaArgs.join(' ')}`] : []),
    ],
  };
}

// ---------- Plantillas ----------

const TEMPLATES = {
  survival: {
    label: 'Survival con amigos',
    text: 'Paper, dificultad normal, lista de jugadores, vida a la vista y backups.',
    type: 'paper',
    props: { difficulty: 'normal', pvp: true, 'white-list': true },
    flags: { showHealth: true, autoRestart: true },
  },
  creativo: {
    label: 'Creativo',
    text: 'Mundo plano, modo creativo, siempre de día y sin bichos.',
    type: 'paper',
    props: { gamemode: 'creative', difficulty: 'peaceful', 'level-type': 'minecraft:flat', 'allow-flight': true, 'spawn-protection': 0 },
    flags: { gamerules: { doDaylightCycle: false, doWeatherCycle: false, mobGriefing: false } },
  },
  tecnico: {
    label: 'Modpack técnico',
    text: 'Fabric con Lithium, FerriteCore y Carpet: granjas y redstone sin lag.',
    type: 'fabric',
    addons: [
      ['lithium', 'Lithium'],
      ['ferrite-core', 'FerriteCore'],
      ['carpet', 'Carpet'],
    ],
    props: { 'view-distance': 10, 'simulation-distance': 10 },
    flags: {},
  },
  skyblock: {
    label: 'Skyblock',
    text: 'Una isla flotante en el vacío. Paper con el datapack Standard Skyblock.',
    type: 'paper',
    datapacks: ['standard-skyblock'],
    props: { difficulty: 'normal' },
    flags: {},
  },
};

// Aplica una plantilla a un server recién creado (antes de que tenga mundo).
async function applyTemplate(store, id, key) {
  const template = TEMPLATES[key];
  if (!template) return { warnings: [] };
  const meta = await store.get(id);
  const warnings = [];
  const props = { ...template.props };
  // Antes de la 1.19 el tipo de mundo plano se escribía distinto.
  if (props['level-type'] && meta.releaseTime && Date.parse(meta.releaseTime) < Date.parse('2022-06-07')) props['level-type'] = 'flat';
  await store.setProps(id, props);
  if (template.flags && Object.keys(template.flags).length) await store.setFlags(id, template.flags);
  for (const [project, title] of template.addons || []) {
    try {
      await store.installAddon(id, project, title);
    } catch (err) {
      warnings.push(`${title}: ${err.message}`);
    }
  }
  for (const project of template.datapacks || []) {
    try {
      await installDatapack(await store.worldDir(id), meta, project);
    } catch (err) {
      warnings.push(err.message);
    }
  }
  return { warnings };
}

module.exports = {
  ensureAddon,
  chunkySupported,
  parseChunky,
  pregenCommands,
  bluemapAccept,
  bluemapPort,
  bedrockSupported,
  installBedrock,
  BEDROCK_PORT,
  optimize,
  TEMPLATES,
  applyTemplate,
  latestVersion,
  primaryFile,
  installProject,
};
