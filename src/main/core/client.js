const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { fetchJson, downloadFile } = require('./download');
const { FABRIC_META, FORGE_MAVEN, NEOFORGE_MAVEN, forgeArtifact, isPaperLike } = require('./versions');
const { ensureJava } = require('./java');
const { MODRINTH, identifyFiles, projectsInfo, TARGETS, latestVersion, primaryFile } = require('./addons');
const { minecraftDir } = require('./world');
const nbt = require('./nbt');
const personalMod = require('./personal');
const waypoints = require('./waypoints');

const execFileAsync = promisify(execFile);

// "Preparar mi Minecraft": deja el juego de un amigo listo para entrar al
// server, con su propia cuenta y el launcher oficial. Crea un perfil en el
// launcher con la misma versión (y el mismo cargador de mods), en una carpeta
// propia para no mezclar con sus otros mundos, le copia los mods que hacen
// falta del lado del jugador y agrega el server a la lista de servers.

// ---------- NBT mínimo, para servers.dat ----------

function nbtString(text) {
  const bytes = nbt.writeJavaText(String(text));
  const len = Buffer.alloc(2);
  len.writeUInt16BE(bytes.length);
  return Buffer.concat([len, bytes]);
}

function nbtNamed(type, name, payload) {
  return Buffer.concat([Buffer.from([type]), nbtString(name), payload]);
}

// acceptTextures decide qué hace el juego con el pack de texturas del server:
// sin la clave, pregunta al entrar (cada uno elige si lo usa); 1 lo acepta
// siempre y 0 nunca. Bloque no lo fija: respeta lo que eligió cada jugador.
function serversDat(entries) {
  const compounds = entries.map((s) =>
    Buffer.concat([
      nbtNamed(8, 'name', nbtString(s.name)),
      nbtNamed(8, 'ip', nbtString(s.ip)),
      ...(s.acceptTextures === undefined ? [] : [nbtNamed(1, 'acceptTextures', Buffer.from([s.acceptTextures ? 1 : 0]))]),
      Buffer.from([0]),
    ]),
  );
  const count = Buffer.alloc(4);
  count.writeInt32BE(compounds.length);
  const list = Buffer.concat([Buffer.from([10]), count, ...compounds]);
  return Buffer.concat([nbtNamed(10, '', Buffer.concat([nbtNamed(9, 'servers', list), Buffer.from([0])]))]);
}

// ---------- Launcher ----------

async function readJson(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

function sha1(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha1');
    fs.createReadStream(file)
      .on('data', (c) => hash.update(c))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function listVersionIds(mcDir) {
  try {
    return await fs.promises.readdir(path.join(mcDir, 'versions'));
  } catch {
    return [];
  }
}

// Instala el cargador de mods en el juego y devuelve el id de versión que
// tiene que usar el perfil.
async function installLoader(meta, mcDir, dataDir, onProgress) {
  if (meta.type === 'vanilla' || isPaperLike(meta)) return meta.mcVersion;
  if (meta.type === 'fabric') {
    const loader = meta.loaderVersion || (await fetchJson(`${FABRIC_META}/loader`)).find((l) => l.stable).version;
    const profile = await fetchJson(`${FABRIC_META}/loader/${encodeURIComponent(meta.mcVersion)}/${encodeURIComponent(loader)}/profile/json`);
    const dir = path.join(mcDir, 'versions', profile.id);
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, `${profile.id}.json`), JSON.stringify(profile, null, 2));
    return profile.id;
  }
  // Forge y NeoForge: se corre su instalador en modo "cliente".
  onProgress({ step: 'client-loader' });
  const loader = meta.loaderVersion;
  if (!loader) throw new Error('No sé qué versión del cargador usa este server. Pedile al que lo creó que lo prenda una vez con esta versión de Bloque.');
  const url =
    meta.type === 'forge'
      ? await forgeArtifact(meta.mcVersion, loader).then((a) => `${FORGE_MAVEN}/${a}/forge-${a}-installer.jar`)
      : `${NEOFORGE_MAVEN}/${loader}/neoforge-${loader}-installer.jar`;
  const installer = path.join(dataDir, 'clientes', `${meta.type}-${loader}-installer.jar`);
  await downloadFile(url, installer);
  const java = await ensureJava(dataDir, Math.max(17, meta.javaMajor || 17));
  const before = new Set(await listVersionIds(mcDir));
  // El instalador agrega su propio perfil ("forge" o "NeoForge") que abre el
  // juego sin los mods del server: es fácil elegirlo por error y no poder
  // entrar. Se anotan los perfiles de antes para sacar solo el que agrega él.
  const profileFiles = [path.join(mcDir, 'launcher_profiles.json'), path.join(mcDir, 'launcher_profiles_microsoft_store.json')];
  const profilesBefore = new Map();
  for (const file of profileFiles) {
    const data = await readJson(file);
    if (data && data.profiles) profilesBefore.set(file, new Set(Object.keys(data.profiles)));
  }
  const flag = meta.type === 'forge' ? '--installClient' : '--install-client';
  try {
    await execFileAsync(java, ['-jar', installer, flag, mcDir], { cwd: path.dirname(installer), maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60 * 1000 });
  } catch (err) {
    const tail = String(err.stdout || err.stderr || err.message).trim().split('\n').slice(-3).join(' ');
    throw new Error(`No se pudo instalar ${meta.type === 'forge' ? 'Forge' : 'NeoForge'} en tu juego: ${tail}`);
  } finally {
    await fs.promises.rm(installer, { force: true });
    await fs.promises.rm(`${installer}.log`, { force: true });
  }
  const after = await listVersionIds(mcDir);
  const created = after.find((v) => !before.has(v)) || after.find((v) => v.includes(loader));
  if (!created) throw new Error('El instalador terminó, pero no encontré la versión nueva en el launcher.');
  for (const file of profileFiles) {
    const data = await readJson(file);
    if (!data || !data.profiles) continue;
    const old = profilesBefore.get(file) || new Set();
    let removed = false;
    for (const [key, profile] of Object.entries(data.profiles)) {
      if (old.has(key) || !profile || profile.gameDir) continue;
      if (profile.lastVersionId === created) {
        delete data.profiles[key];
        removed = true;
      }
    }
    if (removed) await fs.promises.writeFile(file, JSON.stringify(data, null, 2));
  }
  return created;
}

// Mods del server que también tienen que estar en el juego de cada jugador
// (según Modrinth). Los que no están en Modrinth no se pueden saber: se avisan.
async function clientMods(serverDir, meta) {
  const t = TARGETS[meta.type];
  if (!t || t.dir !== 'mods') return { copy: [], unknown: [] };
  let files = [];
  try {
    files = (await fs.promises.readdir(path.join(serverDir, t.dir))).filter((f) => f.endsWith('.jar'));
  } catch {
    return { copy: [], unknown: [] };
  }
  const hashes = {};
  for (const file of files) hashes[await sha1(path.join(serverDir, t.dir, file))] = file;
  // Sin Modrinth no se sabe cuáles van en el juego: mejor avisar que tratarlos a
  // todos como desconocidos y borrarles los mods a los amigos.
  let versions;
  let projects;
  try {
    versions = await identifyFiles(Object.keys(hashes));
    projects = await projectsInfo([...new Set(Object.values(versions).map((v) => v.project_id))]);
  } catch {
    throw new Error('No pude consultar Modrinth para saber qué mods van en el juego. Revisá tu conexión y probá de nuevo.');
  }
  const sideOf = Object.fromEntries(projects.map((p) => [p.id, p.client_side]));
  const copy = [];
  const unknown = [];
  const byProject = new Map();
  for (const [hash, file] of Object.entries(hashes)) {
    const version = versions[hash];
    if (!version) unknown.push(file);
    else if (sideOf[version.project_id] !== 'unsupported') {
      copy.push(file);
      byProject.set(version.project_id, file);
    }
  }
  return { copy, unknown, projects: byProject };
}

// ---------- Extras del lado del jugador ----------
//
// Sodium (más FPS) e Iris (shaders) son mods de Fabric (y de NeoForge desde
// la 1.21). Si el server es Vanilla o Paper, el perfil del jugador se arma con
// Fabric igual: los mods del lado del jugador no molestan al server.

const SHADERS = {
  'complementary-reimagined': 'Complementary Reimagined',
  'complementary-unbound': 'Complementary Unbound (más realista)',
  'bsl-shaders': 'BSL',
  'photon-shader': 'Photon (muy lindo, compu potente)',
  'miniature-shader': 'Miniature (liviano)',
  'makeup-ultra-fast-shaders': 'MakeUp Ultra Fast (para compus lentas)',
};

function extrasLoader(meta) {
  if (meta.type === 'fabric' || meta.type === 'vanilla' || isPaperLike(meta)) return 'fabric';
  if (meta.type === 'neoforge') return 'neoforge';
  return null;
}

function extrasSupported(meta) {
  const loader = extrasLoader(meta);
  if (!loader) return false;
  const t = meta.releaseTime ? Date.parse(meta.releaseTime) : Infinity;
  return t >= Date.parse(loader === 'neoforge' ? '2024-06-13T00:00:00Z' : '2021-01-15T00:00:00Z');
}

// ---------- Mods del juego que acompañan a los plugins ----------
//
// Algunos plugins no hacen nada solos: el chat de voz, los mapas y otros
// necesitan su mod en el juego de cada jugador. Se buscan en Modrinth: es el
// mismo proyecto, en su versión para Fabric.

// Los que sin el mod en el juego no sirven: van marcados de entrada.
const NEEDS_CLIENT = new Set(['simple-voice-chat', 'velorise-simple-map', 'journeymap', 'xaeros-minimap', 'xaeros-world-map', 'plasmo-voice', 'emotecraft', 'distanthorizons', 'jade', 'axiom', 'customizable-player-models', 'voxy', 'mapfrontiers']);
// Tienen versión de Fabric, pero es para servers: en el juego no hacen falta.
const SERVER_ONLY = new Set(['chunky', 'skinsrestorer', 'spark', 'luckperms', 'geyser', 'floodgate', 'viaversion', 'viabackwards', 'bluemap', 'sleep', 'essentialsx', 'worldguard', 'coreprotect', 'lithium', 'ferrite-core', 'grimac', 'squaremap', 'dynmap', 'pl3xmap', 'discordsrv', 'tab-was-taken', 'minimotd', 'multiverse-core']);

async function companionList(serverDir, meta) {
  if (!isPaperLike(meta) || !extrasSupported(meta)) return [];
  const ids = new Map();
  for (const [project, info] of Object.entries(meta.addons || {})) ids.set(project, typeof info === 'string' ? info : info && info.file);
  // Los que se copiaron a mano se reconocen por su contenido.
  const known = new Set(ids.values());
  const dir = path.join(serverDir, TARGETS[meta.type].dir);
  const hashes = {};
  for (const file of (await fs.promises.readdir(dir).catch(() => [])).filter((f) => f.endsWith('.jar') && !known.has(f))) hashes[await sha1(path.join(dir, file))] = file;
  const found = await identifyFiles(Object.keys(hashes)).catch(() => ({}));
  for (const [hash, version] of Object.entries(found)) if (!ids.has(version.project_id)) ids.set(version.project_id, hashes[hash]);
  const list = [...ids.keys()].filter((id) => /^[\w-]+$/.test(id));
  const projects = list.length ? await projectsInfo(list) : [];
  const fileOf = (p) => ids.get(p.id) || ids.get(p.slug) || '';
  return projects
    .filter((p) => (p.loaders || []).includes('fabric') && !SERVER_ONLY.has(p.slug) && p.client_side !== 'unsupported' && (p.client_side !== 'unknown' || NEEDS_CLIENT.has(p.slug)))
    .map((p) => ({ id: p.id, slug: p.slug, title: p.title, needed: NEEDS_CLIENT.has(p.slug) || p.client_side === 'required', file: fileOf(p) }));
}

// Versión del mod que va con el plugin: la del mismo número (por ejemplo
// voicechat-bukkit-2.6.25.jar → la 2.6.25 de Fabric), o la última.
async function companionVersion(companion, meta, loaders) {
  const number = (/(\d+\.\d+(?:\.\d+)*)/.exec(String(companion.file || '').replace(/\.jar$/i, '')) || [])[1];
  if (number) {
    const url = `${MODRINTH}/project/${encodeURIComponent(companion.id)}/version?loaders=${encodeURIComponent(JSON.stringify(loaders))}&game_versions=${encodeURIComponent(JSON.stringify([meta.mcVersion]))}`;
    const versions = await fetchJson(url).catch(() => []);
    const same = versions.find((v) => v.version_number.split(/[^\d.]+/).includes(number));
    if (same) return same;
  }
  return latestVersion(companion.id, { type: 'fabric', mcVersion: meta.mcVersion }, meta.mcVersion, loaders);
}

// Baja un mod del juego con lo que necesita. Respeta la versión exacta que pide
// cada mod: Iris solo anda con el Sodium que indica, y no siempre es el último.
async function downloadClientMod({ project, versionId, version }, { loaders, mcVersion, dest, state }) {
  let pick = version || null;
  if (!pick && versionId) pick = await fetchJson(`${MODRINTH}/version/${encodeURIComponent(versionId)}`);
  if (!pick) pick = await latestVersion(project, { type: 'fabric', mcVersion }, mcVersion, loaders);
  if (!pick) return null;
  if (state.has(pick.project_id)) return state.get(pick.project_id);
  const file = primaryFile(pick);
  state.set(pick.project_id, file.filename);
  await downloadFile(file.url, path.join(dest, path.basename(file.filename)), { sha1: file.hashes.sha1 });
  for (const dep of pick.dependencies || []) {
    if (dep.dependency_type !== 'required' || (dep.project_id && state.has(dep.project_id))) continue;
    if (!dep.version_id && !dep.project_id) continue;
    const got = await downloadClientMod({ project: dep.project_id, versionId: dep.version_id }, { loaders, mcVersion, dest, state });
    if (!got) throw new Error(`le falta otro mod que todavía no salió para la ${mcVersion}`);
  }
  return file.filename;
}

// Cambia opciones sueltas de options.txt sin tocar el resto.
async function setGameOptions(file, changes) {
  let lines = [];
  try {
    lines = (await fs.promises.readFile(file, 'utf8')).split(/\r?\n/);
  } catch {
    // El juego completa el resto la primera vez.
  }
  const pending = new Map(Object.entries(changes));
  const out = lines.map((line) => {
    const key = line.split(':')[0];
    if (!pending.has(key)) return line;
    const value = pending.get(key);
    pending.delete(key);
    return `${key}:${value}`;
  });
  while (out.length && out[out.length - 1] === '') out.pop();
  for (const [key, value] of pending) out.push(`${key}:${value}`);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, `${out.join('\n')}\n`);
}

// Prende los packs de texturas propios en options.txt (arriba de todo, que es
// el final de la lista) y saca los que se quitaron. Los que prendió cada uno a
// mano se quedan como estaban.
async function setResourcePacks(file, add, removed) {
  let current = ['vanilla'];
  try {
    const line = (await fs.promises.readFile(file, 'utf8')).split(/\r?\n/).find((l) => l.startsWith('resourcePacks:'));
    if (line) {
      const parsed = JSON.parse(line.slice('resourcePacks:'.length));
      if (Array.isArray(parsed)) current = parsed.map(String);
    }
  } catch {
    // Sin opciones todavía: el juego arranca con vanilla.
  }
  const drop = new Set([...removed, ...add].map((n) => `file/${n}`));
  const list = [...current.filter((p) => !drop.has(p)), ...add.map((n) => `file/${n}`)];
  await setGameOptions(file, { resourcePacks: JSON.stringify(list) });
}

// ---------- Extras que recomienda el grupo ----------

const GROUP_EXTRAS = 'extras.json';

async function readGroupExtras(sharedFolder) {
  const data = await readJson(path.join(sharedFolder, 'cliente', GROUP_EXTRAS));
  return data && data.hash && data.extras ? data : null;
}

async function writeGroupExtras(sharedFolder, extras, who) {
  const keep = { sodium: Boolean(extras.sodium), iris: Boolean(extras.iris), shader: extras.shader || '' };
  const parts = [keep.sodium && 'Sodium', keep.iris && 'Iris', SHADERS[keep.shader]].filter(Boolean);
  const data = { hash: crypto.createHash('sha1').update(JSON.stringify(keep)).digest('hex'), extras: keep, text: parts.join(', ') || 'sin extras', by: who.by, machineId: who.machineId, at: new Date().toISOString() };
  await fs.promises.mkdir(path.join(sharedFolder, 'cliente'), { recursive: true });
  await fs.promises.writeFile(path.join(sharedFolder, 'cliente', GROUP_EXTRAS), JSON.stringify(data, null, 2));
}

const MANIFEST = '.bloque-mods.json';

// ¿Está abierto el launcher oficial? Mientras está abierto guarda su propia
// copia de los perfiles y, al tocar Jugar, pisa lo que escribió Bloque (y
// arranca el perfil equivocado).
async function launcherRunning() {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
      return /"(MinecraftLauncher|Minecraft)\.exe"/i.test(stdout);
    }
    const { stdout } = await execFileAsync('ps', ['-axo', 'comm'], { maxBuffer: 8 * 1024 * 1024 });
    return /Minecraft\.app\/Contents\/MacOS\/launcher|minecraft\/launcher\/launcher\.bundle|minecraft-launcher/i.test(stdout);
  } catch {
    return false;
  }
}

// extras.target: 'oficial' (perfil propio en el launcher de Mojang) o 'comun'
// (la carpeta .minecraft de siempre, para los que usan otro launcher).
async function prepareClient({ meta, serverDir, dataDir, address, extras = {}, onProgress = () => {}, mcDir = minecraftDir() }) {
  const common = extras.target === 'comun';
  if (!common && (await launcherRunning())) {
    throw new Error('Cerrá el launcher de Minecraft (y el juego, si está abierto) y tocá de nuevo "Preparar mi Minecraft". Con el launcher abierto, sus perfiles pisan los cambios de Bloque y el juego arranca sin los mods del server.');
  }
  onProgress({ step: 'client-profile' });
  await fs.promises.mkdir(mcDir, { recursive: true });
  const profilesFile = path.join(mcDir, 'launcher_profiles.json');
  if (!fs.existsSync(profilesFile)) {
    // Sin este archivo, los instaladores de Forge no arrancan.
    await fs.promises.writeFile(profilesFile, JSON.stringify({ profiles: {}, settings: {}, version: 3 }, null, 2));
  }

  const supported = extrasSupported(meta);
  const chosen = new Set(Array.isArray(extras.companions) ? extras.companions : []);
  const companions = supported && chosen.size ? (await companionList(serverDir, meta)).filter((c) => chosen.has(c.id)) : [];
  // Lo que eligió cada uno "solo para mí" (ver personal.js).
  const personal = Array.isArray(extras.personal) ? extras.personal.filter((i) => i && /^[\w-]+$/.test(String(i.id || ''))) : [];
  const myLoader = personalMod.modLoader(meta);
  const myMods = myLoader ? personal.filter((i) => i.kind === 'mod') : [];
  const myShaders = supported && personalMod.shadersSupported(meta) ? personal.filter((i) => i.kind === 'shader') : [];
  const myPacks = personal.filter((i) => i.kind === 'resourcepack');
  const wantsExtras = Boolean((supported && (extras.sodium || extras.iris || companions.length)) || myMods.length || myShaders.length);
  // Con extras en un server sin mods, el perfil del jugador va con Fabric.
  const loaderMeta = wantsExtras && myLoader === 'fabric' && meta.type !== 'fabric' ? { ...meta, type: 'fabric', loaderVersion: null } : meta;
  const versionId = await installLoader(loaderMeta, mcDir, dataDir, onProgress);
  const safeName = meta.name.replace(/[\\/:*?"<>|]/g, '').trim() || 'Server';
  const gameDir = common ? mcDir : path.join(mcDir, 'bloque', `${safeName}-${meta.id.slice(-6)}`);
  await fs.promises.mkdir(gameDir, { recursive: true });

  // Copia las opciones del juego (teclas, gráficos) la primera vez.
  const options = path.join(mcDir, 'options.txt');
  if (!common && fs.existsSync(options) && !fs.existsSync(path.join(gameDir, 'options.txt'))) {
    await fs.promises.copyFile(options, path.join(gameDir, 'options.txt'));
  }

  onProgress({ step: 'client-mods' });
  const mods = await clientMods(serverDir, meta);
  const modsDir = path.join(gameDir, 'mods');
  const failed = [];
  const added = [];
  const extraFiles = [];
  const personalFiles = [];
  const previous = (await readJson(path.join(gameDir, MANIFEST))) || { server: [], extras: [], personal: [] };
  try {
    // Saca solo lo que puso Bloque la vez anterior: los mods que agregó cada
    // uno por su cuenta (a mano) se quedan.
    for (const file of [...(previous.server || []), ...(previous.extras || [])]) await fs.promises.rm(path.join(modsDir, path.basename(file)), { force: true });
    for (const rel of previous.personal || []) {
      const [dir, name] = String(rel).split('/');
      if (['resourcepacks', 'shaderpacks'].includes(dir) && name) await fs.promises.rm(path.join(gameDir, dir, path.basename(name)), { force: true });
    }
    if (mods.copy.length || wantsExtras) await fs.promises.mkdir(modsDir, { recursive: true });
    for (const file of mods.copy) await fs.promises.copyFile(path.join(serverDir, TARGETS[meta.type].dir, file), path.join(modsDir, file));
  } catch (err) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw new Error('Cerrá el Minecraft: tiene los mods abiertos y no se pueden cambiar.');
    throw err;
  }
  if (wantsExtras) {
    onProgress({ step: 'client-extras' });
    const loaders = [myLoader];
    // Los mods que ya trae el server no se bajan de nuevo (dos versiones del
    // mismo mod hacen que el juego no arranque).
    const state = new Map(mods.projects || []);
    const fromServer = new Set(state.keys());
    const opts = { loaders, mcVersion: meta.mcVersion, dest: modsDir, state };
    const add = async (what, label) => {
      try {
        const file = await downloadClientMod(what, opts);
        if (file) added.push(label);
        else failed.push(`${label}: todavía no salió para la ${meta.mcVersion}`);
        return Boolean(file);
      } catch (err) {
        failed.push(`${label}: ${err.message}`);
        return false;
      }
    };
    // Iris primero: trae el Sodium exacto que necesita. Los shaders propios
    // también lo necesitan.
    const iris = supported && Boolean(extras.iris || myShaders.length) && (await add({ project: 'iris' }, 'Iris'));
    if (iris) added.push('Sodium');
    if (supported && extras.sodium && !iris) await add({ project: 'sodium' }, 'Sodium');
    for (const c of companions) {
      const version = await companionVersion(c, meta, loaders).catch(() => null);
      await add(version ? { version } : { project: c.id }, c.title);
    }
    for (const m of myMods) await add({ project: m.id }, m.title || m.id);
    // Casi todos los mods de Fabric la usan, aunque no todos lo digan.
    if (loaders[0] === 'fabric') await downloadClientMod({ project: 'P7dR8mSH' }, opts).catch((err) => failed.push(`Fabric API: ${err.message}`));
    for (const [project, file] of state) if (!fromServer.has(project)) extraFiles.push(file);

    if (iris) {
      // Iris dibuja con OpenGL: con Vulkan los shaders no cargan (26.2+).
      const released = meta.releaseTime ? Date.parse(meta.releaseTime) : Infinity;
      if (released >= Date.parse('2026-03-01')) await setGameOptions(path.join(gameDir, 'options.txt'), { preferredGraphicsBackend: '"opengl"' });
      const getShader = async (project) => {
        const version = await latestVersion(project, { type: 'fabric', mcVersion: meta.mcVersion }, meta.mcVersion, ['iris', 'optifine']);
        if (!version) throw new Error(`todavía no salió para la ${meta.mcVersion}`);
        const file = primaryFile(version);
        const pack = path.basename(file.filename);
        await downloadFile(file.url, path.join(gameDir, 'shaderpacks', pack), { sha1: file.hashes.sha1 });
        return pack;
      };
      let active = null;
      if (extras.shader && SHADERS[extras.shader]) {
        const label = SHADERS[extras.shader];
        try {
          active = await getShader(extras.shader);
          added.push(label);
        } catch (err) {
          failed.push(`${label}: ${err.message}`);
        }
      }
      for (const s of myShaders) {
        try {
          const pack = await getShader(s.id);
          personalFiles.push(`shaderpacks/${pack}`);
          if (!active) active = pack;
          added.push(s.title || s.id);
        } catch (err) {
          failed.push(`${s.title || s.id}: ${err.message}`);
        }
      }
      if (active) {
        await fs.promises.mkdir(path.join(gameDir, 'config'), { recursive: true });
        await fs.promises.writeFile(path.join(gameDir, 'config', 'iris.properties'), `shaderPack=${active}\nenableShaders=true\n`);
      }
    }
  }
  // Packs de texturas propios: se bajan y quedan prendidos en el juego.
  const packFiles = [];
  for (const p of myPacks) {
    try {
      const version = await latestVersion(p.id, { type: 'fabric', mcVersion: meta.mcVersion }, meta.mcVersion, ['minecraft']);
      if (!version) throw new Error(`todavía no salió para la ${meta.mcVersion}`);
      const file = primaryFile(version);
      const name = path.basename(file.filename);
      await downloadFile(file.url, path.join(gameDir, 'resourcepacks', name), { sha1: file.hashes.sha1 });
      personalFiles.push(`resourcepacks/${name}`);
      packFiles.push(name);
      added.push(p.title || p.id);
    } catch (err) {
      failed.push(`${p.title || p.id}: ${err.message}`);
    }
  }
  const oldPacks = (previous.personal || []).filter((r) => String(r).startsWith('resourcepacks/')).map((r) => String(r).slice('resourcepacks/'.length));
  if (packFiles.length || oldPacks.length) await setResourcePacks(path.join(gameDir, 'options.txt'), packFiles, oldPacks).catch(() => {});
  await fs.promises.writeFile(path.join(gameDir, MANIFEST), JSON.stringify({ server: mods.copy, extras: extraFiles, personal: personalFiles }, null, 2));
  if (common) return { versionId, gameDir, mods: mods.copy.length, unknown: mods.unknown, extras: added, failed, common };

  if (address) {
    const file = path.join(gameDir, 'servers.dat');
    // Si el jugador ya eligió en el juego qué hacer con el pack de texturas
    // (Editar server → Packs de recursos del server), se mantiene. Las
    // versiones viejas de Bloque lo dejaban en "Activado" sin preguntar: la
    // primera vez se vuelve a "Preguntar" y queda la marca para no pisarlo más.
    const marker = path.join(gameDir, '.bloque-texturas-elige-cada-uno');
    let acceptTextures;
    if (fs.existsSync(marker)) {
      try {
        const old = (nbt.parse(await fs.promises.readFile(file)).servers || []).find((s) => s && s.ip === address);
        if (old && old.acceptTextures !== undefined) acceptTextures = Number(old.acceptTextures) === 1;
      } catch {
        // No había lista o no se pudo leer: el juego va a preguntar.
      }
    }
    // Los otros servers que haya agregado el jugador en ese perfil se quedan.
    let others = [];
    try {
      others = (nbt.parse(await fs.promises.readFile(file)).servers || []).filter((s) => s && s.ip && s.ip !== address && s.name !== meta.name).map((s) => ({ name: s.name || 'Minecraft Server', ip: s.ip, acceptTextures: s.acceptTextures === undefined ? undefined : Number(s.acceptTextures) === 1 }));
    } catch {
      // Todavía no hay lista.
    }
    await fs.promises.writeFile(file, serversDat([{ name: meta.name, ip: address, acceptTextures }, ...others]));
    await fs.promises.writeFile(marker, '');
  }
  // Los waypoints del mapa (Simple Map) que quedaron en otras direcciones del
  // server pasan a esta (ver waypoints.js). Si falla, se reintenta solo.
  await waypoints.sync({ dataDir, meta, gameDir, addresses: address ? [address] : [] }).catch(() => {});

  // El perfil en el launcher oficial (y en el de la Microsoft Store, si está).
  const profileId = `bloque-${meta.id}`;
  const now = new Date().toISOString();
  for (const file of [profilesFile, path.join(mcDir, 'launcher_profiles_microsoft_store.json')]) {
    if (!fs.existsSync(file)) continue;
    const data = await readJson(file);
    // Si no se entiende, no se pisa: ahí están todos los perfiles de la persona.
    if (!data) throw new Error('No pude leer los perfiles del launcher de Minecraft. Abrilo una vez, cerralo y probá de nuevo.');
    data.profiles = data.profiles || {};
    // El perfil que deja el instalador de Forge/NeoForge abre el juego sin los
    // mods del server, y como el launcher ordena por "último usado" termina
    // primero: al tocar Jugar se entra con ese y el server lo rechaza. Se saca
    // si apunta a esta misma versión y no tiene carpeta propia.
    for (const [key, profile] of Object.entries(data.profiles)) {
      if (key === profileId || !profile || profile.gameDir) continue;
      const installerKey = /^(forge|neoforge)$/i.test(key) || /^(forge|neoforge)$/i.test(String(profile.name || ''));
      if (installerKey && profile.lastVersionId === versionId) delete data.profiles[key];
    }
    data.profiles[profileId] = {
      ...(data.profiles[profileId] || {}),
      name: `${meta.name} (Bloque)`,
      type: 'custom',
      created: (data.profiles[profileId] && data.profiles[profileId].created) || now,
      lastUsed: now,
      lastVersionId: versionId,
      gameDir,
      icon: 'Grass',
      javaArgs: `-Xmx${meta.type === 'vanilla' || isPaperLike(meta) ? 4 : 6}G`,
    };
    await fs.promises.writeFile(file, JSON.stringify(data, null, 2));
  }
  return { versionId, gameDir, mods: mods.copy.length, unknown: mods.unknown, extras: added, failed };
}

function gameDirFor(meta) {
  const safeName = meta.name.replace(/[\\/:*?"<>|]/g, '').trim() || 'Server';
  return path.join(minecraftDir(), 'bloque', `${safeName}-${meta.id.slice(-6)}`);
}

// ---------- Mods de los amigos siempre al día ----------
//
// Quien tiene prendido un server compartido deja en la carpeta compartida
// (cliente/) los mods que van del lado del jugador. Las compus de los amigos
// que ya prepararon su Minecraft los copian solas cuando cambian.

async function publishClientMods(sharedFolder, serverDir, meta) {
  const mods = await clientMods(serverDir, meta);
  const t = TARGETS[meta.type];
  const target = path.join(sharedFolder, 'cliente');
  const list = [];
  for (const file of mods.copy) list.push({ file, sha1: await sha1(path.join(serverDir, t.dir, file)) });
  const hash = crypto.createHash('sha1').update(JSON.stringify([meta.mcVersion, meta.type, meta.loaderVersion, list])).digest('hex');
  const current = await readJson(path.join(target, 'mods.json'));
  if (current && current.hash === hash) return false;
  await fs.promises.mkdir(path.join(target, 'mods'), { recursive: true });
  for (const { file, sha1: want } of list) {
    const dest = path.join(target, 'mods', file);
    // Puede ser otro archivo con el mismo nombre (un mod actualizado).
    if (!fs.existsSync(dest) || (await sha1(dest)) !== want) await fs.promises.copyFile(path.join(serverDir, t.dir, file), dest);
  }
  for (const name of await fs.promises.readdir(path.join(target, 'mods'))) {
    if (!list.some((m) => m.file === name)) await fs.promises.rm(path.join(target, 'mods', name), { force: true });
  }
  await fs.promises.writeFile(path.join(target, 'mods.json'), JSON.stringify({ hash, mcVersion: meta.mcVersion, type: meta.type, loaderVersion: meta.loaderVersion, mods: list, at: new Date().toISOString() }, null, 2));
  return true;
}

// Devuelve { changed, needsFullPrepare } y actualiza los mods del perfil si hace falta.
async function syncFromShared(sharedFolder, meta, knownHash) {
  const info = await readJson(path.join(sharedFolder, 'cliente', 'mods.json'));
  if (!info || info.hash === knownHash) return { changed: false, hash: knownHash };
  const gameDir = gameDirFor(meta);
  if (!fs.existsSync(gameDir)) return { changed: false, hash: knownHash };
  if (info.mcVersion !== meta.mcVersion || info.loaderVersion !== meta.loaderVersion) return { changed: false, needsFullPrepare: true, hash: knownHash };
  const modsDir = path.join(gameDir, 'mods');
  const previous = (await readJson(path.join(gameDir, MANIFEST))) || { server: [], extras: [] };
  // La lista la escribe otra compu: solo valen nombres de archivo sueltos.
  if (!Array.isArray(info.mods) || info.mods.some((m) => !/^[^/\\]+\.jar$/i.test((m && m.file) || ''))) return { changed: false, hash: knownHash };
  for (const m of info.mods) {
    const src = path.join(sharedFolder, 'cliente', 'mods', m.file);
    // El programa de la nube puede no haber terminado de bajarlo.
    if (!fs.existsSync(src) || (await sha1(src)) !== m.sha1) return { changed: false, pending: true, hash: knownHash };
  }
  await fs.promises.mkdir(modsDir, { recursive: true });
  for (const old of previous.server || []) if (!info.mods.some((m) => m.file === old)) await fs.promises.rm(path.join(modsDir, path.basename(old)), { force: true });
  for (const m of info.mods) await fs.promises.copyFile(path.join(sharedFolder, 'cliente', 'mods', m.file), path.join(modsDir, m.file));
  await fs.promises.writeFile(path.join(gameDir, MANIFEST), JSON.stringify({ server: info.mods.map((m) => m.file), extras: previous.extras || [], personal: previous.personal || [] }, null, 2));
  return { changed: true, hash: info.hash, count: info.mods.length };
}

module.exports = { companionList, readGroupExtras, writeGroupExtras, setGameOptions, setResourcePacks, launcherRunning, prepareClient, serversDat, extrasSupported, publishClientMods, syncFromShared, gameDirFor, SHADERS };
