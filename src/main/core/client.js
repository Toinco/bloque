const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { fetchJson, downloadFile } = require('./download');
const { FABRIC_META, FORGE_MAVEN, NEOFORGE_MAVEN, forgeArtifact, isPaperLike } = require('./versions');
const { ensureJava } = require('./java');
const { identifyFiles, projectsInfo, TARGETS, latestVersion, primaryFile } = require('./addons');
const { minecraftDir } = require('./world');
const nbt = require('./nbt');

const execFileAsync = promisify(execFile);

// "Preparar mi Minecraft": deja el juego de un amigo listo para entrar al
// server, con su propia cuenta y el launcher oficial. Crea un perfil en el
// launcher con la misma versión (y el mismo cargador de mods), en una carpeta
// propia para no mezclar con sus otros mundos, le copia los mods que hacen
// falta del lado del jugador y agrega el server a la lista de servers.

// ---------- NBT mínimo, para servers.dat ----------

function nbtString(text) {
  const bytes = Buffer.from(String(text), 'utf8');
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
  const versions = await identifyFiles(Object.keys(hashes)).catch(() => ({}));
  const projectIds = [...new Set(Object.values(versions).map((v) => v.project_id))];
  const projects = await projectsInfo(projectIds).catch(() => []);
  const sideOf = Object.fromEntries(projects.map((p) => [p.id, p.client_side]));
  const copy = [];
  const unknown = [];
  for (const [hash, file] of Object.entries(hashes)) {
    const version = versions[hash];
    if (!version) unknown.push(file);
    else if (sideOf[version.project_id] !== 'unsupported') copy.push(file);
  }
  return { copy, unknown };
}

// ---------- Extras del lado del jugador ----------
//
// Sodium (más FPS) e Iris (shaders) son mods de Fabric (y de NeoForge desde
// la 1.21). Si el server es Vanilla o Paper, el perfil del jugador se arma con
// Fabric igual: los mods del lado del jugador no molestan al server.

const SHADERS = {
  'complementary-reimagined': 'Complementary Reimagined',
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

async function downloadModrinth(project, loaders, mcVersion, dest) {
  const fake = { type: 'fabric', mcVersion };
  const version = await latestVersion(project, fake, mcVersion, loaders);
  if (!version) return null;
  const file = primaryFile(version);
  await downloadFile(file.url, path.join(dest, file.filename), { sha1: file.hashes.sha1 });
  return file.filename;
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

async function prepareClient({ meta, serverDir, dataDir, address, extras = {}, onProgress = () => {} }) {
  if (await launcherRunning()) {
    throw new Error('Cerrá el launcher de Minecraft (y el juego, si está abierto) y tocá de nuevo "Preparar mi Minecraft". Con el launcher abierto, sus perfiles pisan los cambios de Bloque y el juego arranca sin los mods del server.');
  }
  const mcDir = minecraftDir();
  onProgress({ step: 'client-profile' });
  await fs.promises.mkdir(mcDir, { recursive: true });
  const profilesFile = path.join(mcDir, 'launcher_profiles.json');
  if (!fs.existsSync(profilesFile)) {
    // Sin este archivo, los instaladores de Forge no arrancan.
    await fs.promises.writeFile(profilesFile, JSON.stringify({ profiles: {}, settings: {}, version: 3 }, null, 2));
  }

  const wantsExtras = extrasSupported(meta) && (extras.sodium || extras.iris);
  // Con extras en un server sin mods, el perfil del jugador va con Fabric.
  const loaderMeta = wantsExtras && meta.type !== 'fabric' && meta.type !== 'neoforge' ? { ...meta, type: 'fabric', loaderVersion: null } : meta;
  const versionId = await installLoader(loaderMeta, mcDir, dataDir, onProgress);
  const safeName = meta.name.replace(/[\\/:*?"<>|]/g, '').trim() || 'Server';
  const gameDir = path.join(mcDir, 'bloque', `${safeName}-${meta.id.slice(-6)}`);
  await fs.promises.mkdir(gameDir, { recursive: true });

  // Copia las opciones del juego (teclas, gráficos) la primera vez.
  const options = path.join(mcDir, 'options.txt');
  if (fs.existsSync(options) && !fs.existsSync(path.join(gameDir, 'options.txt'))) {
    await fs.promises.copyFile(options, path.join(gameDir, 'options.txt'));
  }

  onProgress({ step: 'client-mods' });
  const mods = await clientMods(serverDir, meta);
  const modsDir = path.join(gameDir, 'mods');
  if (mods.copy.length || fs.existsSync(modsDir) || wantsExtras) {
    await fs.promises.rm(modsDir, { recursive: true, force: true });
    await fs.promises.mkdir(modsDir, { recursive: true });
    for (const file of mods.copy) await fs.promises.copyFile(path.join(serverDir, TARGETS[meta.type].dir, file), path.join(modsDir, file));
  }
  const added = [];
  const extraFiles = [];
  if (wantsExtras) {
    onProgress({ step: 'client-extras' });
    const loaders = [extrasLoader(meta)];
    const projects = [];
    if (extras.sodium || extras.iris) projects.push(['sodium', 'Sodium']);
    if (extras.iris) projects.push(['iris', 'Iris']);
    // Sodium e Iris en Fabric necesitan la Fabric API solo en algunas versiones: Iris la trae adentro.
    for (const [project, label] of projects) {
      const file = await downloadModrinth(project, loaders, meta.mcVersion, modsDir).catch(() => null);
      if (file) {
        added.push(label);
        extraFiles.push(file);
      }
    }
    if (extras.iris && extras.shader && SHADERS[extras.shader]) {
      const shaderDir = path.join(gameDir, 'shaderpacks');
      await fs.promises.mkdir(shaderDir, { recursive: true });
      const pack = await downloadModrinth(extras.shader, ['iris', 'optifine'], meta.mcVersion, shaderDir).catch(() => null);
      if (pack) {
        added.push(SHADERS[extras.shader]);
        await fs.promises.mkdir(path.join(gameDir, 'config'), { recursive: true });
        await fs.promises.writeFile(path.join(gameDir, 'config', 'iris.properties'), `shaderPack=${pack}\nenableShaders=true\n`);
      }
    }
  }
  await fs.promises.writeFile(path.join(gameDir, MANIFEST), JSON.stringify({ server: mods.copy, extras: extraFiles }, null, 2));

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
    await fs.promises.writeFile(file, serversDat([{ name: meta.name, ip: address, acceptTextures }]));
    await fs.promises.writeFile(marker, '');
  }

  // El perfil en el launcher oficial (y en el de la Microsoft Store, si está).
  const profileId = `bloque-${meta.id}`;
  const now = new Date().toISOString();
  for (const file of [profilesFile, path.join(mcDir, 'launcher_profiles_microsoft_store.json')]) {
    if (!fs.existsSync(file)) continue;
    const data = (await readJson(file)) || { profiles: {}, version: 3 };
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
  return { versionId, gameDir, mods: mods.copy.length, unknown: mods.unknown, extras: added };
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
  for (const { file } of list) {
    const dest = path.join(target, 'mods', file);
    if (!fs.existsSync(dest)) await fs.promises.copyFile(path.join(serverDir, t.dir, file), dest);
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
  for (const m of info.mods) {
    const src = path.join(sharedFolder, 'cliente', 'mods', m.file);
    // El programa de la nube puede no haber terminado de bajarlo.
    if (!fs.existsSync(src) || (await sha1(src)) !== m.sha1) return { changed: false, pending: true, hash: knownHash };
  }
  await fs.promises.mkdir(modsDir, { recursive: true });
  for (const old of previous.server || []) if (!info.mods.some((m) => m.file === old)) await fs.promises.rm(path.join(modsDir, old), { force: true });
  for (const m of info.mods) await fs.promises.copyFile(path.join(sharedFolder, 'cliente', 'mods', m.file), path.join(modsDir, m.file));
  await fs.promises.writeFile(path.join(gameDir, MANIFEST), JSON.stringify({ server: info.mods.map((m) => m.file), extras: previous.extras || [] }, null, 2));
  return { changed: true, hash: info.hash, count: info.mods.length };
}

module.exports = { launcherRunning, prepareClient, serversDat, extrasSupported, publishClientMods, syncFromShared, gameDirFor, SHADERS };
