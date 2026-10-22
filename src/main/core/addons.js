const fs = require('fs');
const path = require('path');
const { fetchJson, downloadFile } = require('./download');

const MODRINTH = 'https://api.modrinth.com/v2';

// Dónde va cada complemento según el tipo de server. Vanilla no acepta ninguno.
const TARGETS = {
  paper: { loaders: ['paper', 'spigot', 'bukkit'], dir: 'plugins' },
  purpur: { loaders: ['purpur', 'paper', 'spigot', 'bukkit'], dir: 'plugins' },
  // Folia reparte el mundo en hilos: solo andan los plugins marcados para Folia.
  folia: { loaders: ['folia'], dir: 'plugins' },
  velocity: { loaders: ['velocity'], dir: 'plugins' },
  fabric: { loaders: ['fabric'], dir: 'mods' },
  forge: { loaders: ['forge'], dir: 'mods' },
  neoforge: { loaders: ['neoforge'], dir: 'mods' },
};

// Hace que las skins se vean en modo no premium, buscándolas por el nombre.
const SKINS_PROJECT = 'skinsrestorer';

function target(meta) {
  const t = TARGETS[meta.type];
  if (!t) throw new Error('Los servers Vanilla no aceptan plugins ni mods. Usá Paper, Fabric, Forge o NeoForge.');
  return t;
}

function supportsAddons(meta) {
  return Boolean(TARGETS[meta.type]);
}

async function latestVersion(project, meta, mcVersion = meta.mcVersion, loaders = target(meta).loaders) {
  // Los plugins de Velocity no dependen de la versión de Minecraft.
  const versionFilter = meta.type === 'velocity' && loaders.includes('velocity') ? '' : `&game_versions=${encodeURIComponent(JSON.stringify([mcVersion]))}`;
  const query = `loaders=${encodeURIComponent(JSON.stringify(loaders))}${versionFilter}`;
  const versions = await fetchJson(`${MODRINTH}/project/${encodeURIComponent(project)}/version?${query}`);
  return versions.find((v) => v.version_type === 'release') || versions[0] || null;
}

function primaryFile(version) {
  return version.files.find((f) => f.primary) || version.files[0];
}

// Instala un proyecto de Modrinth y las dependencias que exige. Devuelve los
// nombres de los archivos que quedaron en la carpeta del server.
async function installProject(serverDir, meta, project, seen = new Set()) {
  if (seen.has(project)) return [];
  seen.add(project);

  const version = await latestVersion(project, meta);
  if (!version) {
    throw new Error(`Todavía no hay una versión de ${project} para ${meta.type} ${meta.mcVersion}.`);
  }
  const file = primaryFile(version);
  const dir = path.join(serverDir, target(meta).dir);
  await downloadFile(file.url, path.join(dir, file.filename), { sha1: file.hashes.sha1 });

  const installed = [file.filename];
  for (const dep of version.dependencies || []) {
    if (dep.dependency_type === 'required' && dep.project_id) {
      installed.push(...(await installProject(serverDir, meta, dep.project_id, seen)));
    }
  }
  return installed;
}

// Qué se busca en cada sección: complementos del server, datapacks (sirven
// también en Vanilla), packs de texturas y modpacks enteros.
function facetsFor(meta, kind) {
  if (kind === 'datapack') return [['categories:datapack'], [`versions:${meta.mcVersion}`]];
  if (kind === 'resourcepack') return [['project_type:resourcepack'], [`versions:${meta.mcVersion}`]];
  if (kind === 'modpack') return [['project_type:modpack'], ['categories:fabric', 'categories:forge', 'categories:neoforge']];
  const t = target(meta);
  return [
    t.loaders.map((l) => `categories:${l}`),
    [`versions:${meta.mcVersion}`],
    [t.dir === 'plugins' ? 'project_type:plugin' : 'project_type:mod'],
    ...(meta.type === 'velocity' ? [] : [['server_side:required', 'server_side:optional']]),
  ].filter((facet) => !(meta.type === 'velocity' && facet[0].startsWith('versions:')));
}

// Busca en Modrinth lo que sea compatible con la versión del server.
async function search(meta, query, kind = 'addon') {
  const params = new URLSearchParams({
    query: String(query || '').slice(0, 100),
    limit: '20',
    index: query ? 'relevance' : 'downloads',
    facets: JSON.stringify(facetsFor(meta, kind)),
  });
  const data = await fetchJson(`${MODRINTH}/search?${params}`);
  return data.hits.map((h) => ({
    id: h.project_id,
    slug: h.slug,
    title: h.title,
    description: h.description,
    icon: h.icon_url || null,
    downloads: h.downloads,
    // Los mods que también corren en el juego tienen que estar instalados en
    // el Minecraft de cada jugador.
    clientRequired: kind === 'addon' && target(meta).dir === 'mods' && h.client_side === 'required',
    versions: h.versions || [],
  }));
}

// Archivos .jar que hay en la carpeta de plugins o mods, instalados desde la
// app o copiados a mano.
async function listInstalled(serverDir, meta) {
  const t = TARGETS[meta.type];
  if (!t) return [];
  let names = [];
  try {
    names = await fs.promises.readdir(path.join(serverDir, t.dir));
  } catch {
    return [];
  }
  const byFile = new Map(Object.entries(meta.addons || {}).map(([project, info]) => [addonFile(info), { project, info }]));
  return names
    .filter((n) => n.toLowerCase().endsWith('.jar'))
    .sort((a, b) => a.localeCompare(b))
    .map((file) => {
      const known = byFile.get(file);
      return { file, project: known ? known.project : null, title: known && known.info.title ? known.info.title : file.replace(/\.jar$/i, '') };
    });
}

// ---------- Activar y desactivar (perfiles de mods) ----------
//
// Los desactivados se mueven a "mods-desactivados" (o "plugins-desactivados"):
// el server no los carga, pero no se borran.

function disabledDir(serverDir, meta) {
  return path.join(serverDir, `${target(meta).dir}-desactivados`);
}

async function listDisabled(serverDir, meta) {
  try {
    return (await fs.promises.readdir(disabledDir(serverDir, meta))).filter((n) => n.toLowerCase().endsWith('.jar')).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

async function setEnabled(serverDir, meta, file, on) {
  if (!/^[^/\\]+\.jar$/i.test(file)) throw new Error('Archivo inválido.');
  const active = path.join(serverDir, target(meta).dir);
  const off = disabledDir(serverDir, meta);
  const [from, to] = on ? [off, active] : [active, off];
  if (!fs.existsSync(path.join(from, file))) return false;
  await fs.promises.mkdir(to, { recursive: true });
  await fs.promises.rename(path.join(from, file), path.join(to, file));
  return true;
}

// Deja activos exactamente los archivos de la lista.
async function applyEnabledSet(serverDir, meta, files) {
  const want = new Set(files);
  const active = (await listInstalled(serverDir, meta)).map((m) => m.file);
  for (const file of active) if (!want.has(file)) await setEnabled(serverDir, meta, file, false);
  for (const file of await listDisabled(serverDir, meta)) if (want.has(file)) await setEnabled(serverDir, meta, file, true);
}

async function removeFile(serverDir, meta, file) {
  if (!/^[^/\\]+\.jar$/i.test(file)) throw new Error('Archivo inválido.');
  await fs.promises.rm(path.join(serverDir, target(meta).dir, file), { force: true });
  await fs.promises.rm(path.join(disabledDir(serverDir, meta), file), { force: true });
}

// meta.addons guarda, por proyecto, el archivo instalado (versiones viejas de
// la app guardaban solo el nombre del archivo).
function addonFile(info) {
  return typeof info === 'string' ? info : info && info.file;
}

function addonTitle(project, info) {
  return (info && typeof info === 'object' && info.title) || project;
}

function hasFile(serverDir, meta, filename) {
  const t = TARGETS[meta.type];
  return Boolean(t && filename && fs.existsSync(path.join(serverDir, t.dir, filename)));
}

// Para cada complemento instalado desde la app, dice si existe una versión para
// otra versión de Minecraft. Sirve antes de cambiar la versión del server.
async function checkCompat(meta, mcVersion) {
  if (!supportsAddons(meta)) return [];
  const entries = Object.entries(meta.addons || {});
  return Promise.all(
    entries.map(async ([project, info]) => {
      const version = await latestVersion(project, meta, mcVersion).catch(() => null);
      return { project, title: addonTitle(project, info), compatible: Boolean(version) };
    }),
  );
}

// Busca versiones nuevas de todo lo instalado desde la app y las instala,
// sacando el archivo viejo. Devuelve qué se actualizó y qué no se pudo.
async function updateAll(serverDir, meta, mcVersion = meta.mcVersion) {
  const t = target(meta);
  const addons = { ...(meta.addons || {}) };
  const updated = [];
  const current = [];
  const missing = [];
  for (const [project, info] of Object.entries(addons)) {
    const oldFile = addonFile(info);
    const version = await latestVersion(project, meta, mcVersion).catch(() => null);
    if (!version) {
      missing.push(addonTitle(project, info));
      continue;
    }
    const file = primaryFile(version);
    if (file.filename === oldFile && fs.existsSync(path.join(serverDir, t.dir, oldFile))) {
      current.push(addonTitle(project, info));
      continue;
    }
    await downloadFile(file.url, path.join(serverDir, t.dir, file.filename), { sha1: file.hashes.sha1 });
    if (oldFile && oldFile !== file.filename) await fs.promises.rm(path.join(serverDir, t.dir, oldFile), { force: true });
    addons[project] = { file: file.filename, title: addonTitle(project, info) };
    updated.push(addonTitle(project, info));
  }
  return { addons, updated, current, missing };
}

// Datapacks: van dentro del mundo, en la carpeta datapacks. Funcionan en
// cualquier tipo de server (también Vanilla).
async function installDatapack(worldDir, meta, project) {
  const version = await latestVersion(project, meta, meta.mcVersion, ['datapack']);
  if (!version) throw new Error(`Ese datapack todavía no tiene versión para Minecraft ${meta.mcVersion}.`);
  const file = primaryFile(version);
  await downloadFile(file.url, path.join(worldDir, 'datapacks', file.filename), { sha1: file.hashes.sha1 });
  return file.filename;
}

async function listDatapacks(worldDir) {
  try {
    const names = await fs.promises.readdir(path.join(worldDir, 'datapacks'));
    return names.filter((n) => !n.startsWith('.')).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

async function removeDatapack(worldDir, name) {
  if (!/^[^/\\]+$/.test(name) || name.startsWith('.')) throw new Error('Datapack inválido.');
  await fs.promises.rm(path.join(worldDir, 'datapacks', name), { recursive: true, force: true });
}

// Pack de texturas del server: el juego de cada jugador lo baja solo al entrar,
// desde la dirección pública de Modrinth, y lo verifica con su hash.
async function resourcePackInfo(meta, project) {
  const version = await latestVersion(project, meta, meta.mcVersion, ['minecraft']);
  if (!version) throw new Error(`Ese pack de texturas no tiene versión para Minecraft ${meta.mcVersion}.`);
  const file = primaryFile(version);
  return { url: file.url, sha1: file.hashes.sha1, filename: file.filename };
}

// Proyectos de Modrinth a los que pertenece cada archivo, por su hash.
async function identifyFiles(sha1List) {
  if (!sha1List.length) return {};
  const res = await fetch(`${MODRINTH}/version_files`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': require('./download').USER_AGENT },
    body: JSON.stringify({ hashes: sha1List, algorithm: 'sha1' }),
  });
  if (!res.ok) throw new Error(`Modrinth respondió HTTP ${res.status}`);
  return res.json();
}

async function projectsInfo(ids) {
  if (!ids.length) return [];
  return fetchJson(`${MODRINTH}/projects?ids=${encodeURIComponent(JSON.stringify(ids))}`);
}

module.exports = {
  MODRINTH,
  TARGETS,
  installProject,
  hasFile,
  search,
  listInstalled,
  removeFile,
  addonFile,
  supportsAddons,
  latestVersion,
  primaryFile,
  checkCompat,
  updateAll,
  installDatapack,
  listDatapacks,
  removeDatapack,
  resourcePackInfo,
  identifyFiles,
  projectsInfo,
  SKINS_PROJECT,
  listDisabled,
  setEnabled,
  applyEnabledSet,
};
