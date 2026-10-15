const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { fetchJson, downloadFile } = require('./download');
const { FABRIC_META, FORGE_MAVEN, NEOFORGE_MAVEN, forgeArtifact } = require('./versions');
const { ensureJava } = require('./java');
const { identifyFiles, projectsInfo, TARGETS } = require('./addons');
const { minecraftDir } = require('./world');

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

function serversDat(entries) {
  const compounds = entries.map((s) =>
    Buffer.concat([
      nbtNamed(8, 'name', nbtString(s.name)),
      nbtNamed(8, 'ip', nbtString(s.ip)),
      nbtNamed(1, 'acceptTextures', Buffer.from([1])),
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
  if (meta.type === 'vanilla' || meta.type === 'paper') return meta.mcVersion;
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
  return created;
}

// Mods del server que también tienen que estar en el juego de cada jugador
// (según Modrinth). Los que no están en Modrinth no se pueden saber: se avisan.
async function clientMods(serverDir, meta) {
  const t = TARGETS[meta.type];
  if (!t || meta.type === 'paper') return { copy: [], unknown: [] };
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

async function prepareClient({ meta, serverDir, dataDir, address, onProgress = () => {} }) {
  const mcDir = minecraftDir();
  onProgress({ step: 'client-profile' });
  await fs.promises.mkdir(mcDir, { recursive: true });
  const profilesFile = path.join(mcDir, 'launcher_profiles.json');
  if (!fs.existsSync(profilesFile)) {
    // Sin este archivo, los instaladores de Forge no arrancan.
    await fs.promises.writeFile(profilesFile, JSON.stringify({ profiles: {}, settings: {}, version: 3 }, null, 2));
  }

  const versionId = await installLoader(meta, mcDir, dataDir, onProgress);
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
  if (mods.copy.length || fs.existsSync(modsDir)) {
    await fs.promises.rm(modsDir, { recursive: true, force: true });
    await fs.promises.mkdir(modsDir, { recursive: true });
    for (const file of mods.copy) await fs.promises.copyFile(path.join(serverDir, TARGETS[meta.type].dir, file), path.join(modsDir, file));
  }

  if (address) await fs.promises.writeFile(path.join(gameDir, 'servers.dat'), serversDat([{ name: meta.name, ip: address }]));

  // El perfil en el launcher oficial (y en el de la Microsoft Store, si está).
  const profileId = `bloque-${meta.id}`;
  const now = new Date().toISOString();
  for (const file of [profilesFile, path.join(mcDir, 'launcher_profiles_microsoft_store.json')]) {
    if (!fs.existsSync(file)) continue;
    const data = (await readJson(file)) || { profiles: {}, version: 3 };
    data.profiles = data.profiles || {};
    data.profiles[profileId] = {
      ...(data.profiles[profileId] || {}),
      name: `${meta.name} (Bloque)`,
      type: 'custom',
      created: (data.profiles[profileId] && data.profiles[profileId].created) || now,
      lastUsed: now,
      lastVersionId: versionId,
      gameDir,
      icon: 'Grass',
      javaArgs: `-Xmx${meta.type === 'vanilla' || meta.type === 'paper' ? 4 : 6}G`,
    };
    await fs.promises.writeFile(file, JSON.stringify(data, null, 2));
  }
  return { versionId, gameDir, mods: mods.copy.length, unknown: mods.unknown };
}

module.exports = { prepareClient, serversDat };
