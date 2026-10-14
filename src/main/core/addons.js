const fs = require('fs');
const path = require('path');
const { fetchJson, downloadFile } = require('./download');

const MODRINTH = 'https://api.modrinth.com/v2';

// Dónde va cada complemento según el tipo de server. Vanilla no acepta ninguno.
const TARGETS = {
  paper: { loaders: ['paper', 'spigot', 'bukkit'], dir: 'plugins' },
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

async function latestVersion(project, meta) {
  const { loaders } = target(meta);
  const query = `loaders=${encodeURIComponent(JSON.stringify(loaders))}&game_versions=${encodeURIComponent(JSON.stringify([meta.mcVersion]))}`;
  const versions = await fetchJson(`${MODRINTH}/project/${encodeURIComponent(project)}/version?${query}`);
  return versions.find((v) => v.version_type === 'release') || versions[0] || null;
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
  const file = version.files.find((f) => f.primary) || version.files[0];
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

// Busca plugins (Paper) o mods (Fabric, Forge, NeoForge) compatibles con la
// versión del server.
async function search(meta, query) {
  const t = target(meta);
  const facets = [
    t.loaders.map((l) => `categories:${l}`),
    [`versions:${meta.mcVersion}`],
    [meta.type === 'paper' ? 'project_type:plugin' : 'project_type:mod'],
    ['server_side:required', 'server_side:optional'],
  ];
  const params = new URLSearchParams({
    query: String(query || '').slice(0, 100),
    limit: '20',
    index: query ? 'relevance' : 'downloads',
    facets: JSON.stringify(facets),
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
    clientRequired: meta.type !== 'paper' && h.client_side === 'required',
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

async function removeFile(serverDir, meta, file) {
  if (!/^[^/\\]+\.jar$/i.test(file)) throw new Error('Archivo inválido.');
  await fs.promises.rm(path.join(serverDir, target(meta).dir, file), { force: true });
}

// meta.addons guarda, por proyecto, el archivo instalado (versiones viejas de
// la app guardaban solo el nombre del archivo).
function addonFile(info) {
  return typeof info === 'string' ? info : info && info.file;
}

function hasFile(serverDir, meta, filename) {
  const t = TARGETS[meta.type];
  return Boolean(t && filename && fs.existsSync(path.join(serverDir, t.dir, filename)));
}

module.exports = { installProject, hasFile, search, listInstalled, removeFile, addonFile, SKINS_PROJECT };
