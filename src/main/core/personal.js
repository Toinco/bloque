const fs = require('fs');
const path = require('path');
const { fetchJson } = require('./download');
const { MODRINTH } = require('./addons');
const { isPaperLike } = require('./versions');

// "Solo para mí": mods, packs de texturas y shaders que cada uno elige para su
// propio juego. No tocan el server ni a los demás del grupo: la lista se guarda
// en esta compu (no en la carpeta compartida) y se instala en el perfil propio
// al tocar "Preparar mi Minecraft". Cualquiera los puede elegir, también los
// miembros; lo que es "para todos" (los mods y texturas del server y los extras
// que recomienda el grupo) sigue siendo de admins.

const FILE = 'mis-extras.json';
const KINDS = ['mod', 'resourcepack', 'shader'];
const MAX_ITEMS = 40;

// Con qué cargador van los mods propios. Vanilla y Paper se juegan con Fabric
// (como Sodium e Iris); Forge, con Forge.
function modLoader(meta) {
  const t = meta.releaseTime ? Date.parse(meta.releaseTime) : Infinity;
  if (meta.type === 'fabric' || meta.type === 'vanilla' || isPaperLike(meta)) return t >= Date.parse('2021-01-15T00:00:00Z') || meta.type === 'fabric' ? 'fabric' : null;
  if (meta.type === 'neoforge' || meta.type === 'forge') return meta.type;
  return null;
}

// Los shaders necesitan Iris, que es de Fabric (y de NeoForge desde la 1.21).
function shadersSupported(meta) {
  const loader = modLoader(meta);
  const t = meta.releaseTime ? Date.parse(meta.releaseTime) : Infinity;
  if (loader === 'fabric') return t >= Date.parse('2021-01-15T00:00:00Z');
  if (loader === 'neoforge') return t >= Date.parse('2024-06-13T00:00:00Z');
  return false;
}

async function readAll(dataDir) {
  try {
    const data = JSON.parse(await fs.promises.readFile(path.join(dataDir, FILE), 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function clean(item) {
  return {
    id: String(item.id || '').slice(0, 64),
    title: String(item.title || item.id || '').slice(0, 120),
    kind: KINDS.includes(item.kind) ? item.kind : 'mod',
    icon: typeof item.icon === 'string' && /^https:\/\//.test(item.icon) ? item.icon : null,
  };
}

async function list(dataDir, serverId) {
  const all = await readAll(dataDir);
  const items = Array.isArray(all[serverId]) ? all[serverId] : [];
  return items.map(clean).filter((i) => /^[\w-]+$/.test(i.id));
}

async function save(dataDir, serverId, items) {
  const all = await readAll(dataDir);
  if (items.length) all[serverId] = items;
  else delete all[serverId];
  await fs.promises.mkdir(dataDir, { recursive: true });
  const tmp = path.join(dataDir, `${FILE}.tmp`);
  await fs.promises.writeFile(tmp, JSON.stringify(all, null, 2));
  await fs.promises.rename(tmp, path.join(dataDir, FILE));
  return items;
}

async function add(dataDir, meta, item) {
  const entry = clean(item || {});
  if (!/^[\w-]+$/.test(entry.id)) throw new Error('Eso no es un proyecto de Modrinth.');
  if (entry.kind === 'mod' && !modLoader(meta)) throw new Error('Este server no admite mods en el juego.');
  if (entry.kind === 'shader' && !shadersSupported(meta)) throw new Error(`Los shaders no andan con ${meta.type} ${meta.mcVersion}.`);
  const items = await list(dataDir, meta.id);
  if (items.some((i) => i.id === entry.id)) return items;
  if (items.length >= MAX_ITEMS) throw new Error(`Podés tener hasta ${MAX_ITEMS} cosas propias por server.`);
  return save(dataDir, meta.id, [...items, entry]);
}

async function remove(dataDir, serverId, projectId) {
  const items = await list(dataDir, serverId);
  return save(dataDir, serverId, items.filter((i) => i.id !== projectId));
}

// Busca en Modrinth lo que sirve para el juego propio, con la versión del server.
async function search(meta, query, kind) {
  const version = [`versions:${meta.mcVersion}`];
  let facets;
  if (kind === 'resourcepack') facets = [['project_type:resourcepack'], version];
  else if (kind === 'shader') {
    if (!shadersSupported(meta)) return [];
    facets = [['project_type:shader'], ['categories:iris', 'categories:optifine'], version];
  } else {
    const loader = modLoader(meta);
    if (!loader) return [];
    facets = [['project_type:mod'], [`categories:${loader}`], version, ['client_side:required', 'client_side:optional']];
  }
  const params = new URLSearchParams({
    query: String(query || '').slice(0, 100),
    limit: '20',
    index: query ? 'relevance' : 'downloads',
    facets: JSON.stringify(facets),
  });
  const data = await fetchJson(`${MODRINTH}/search?${params}`);
  return data.hits.map((h) => ({ id: h.project_id, slug: h.slug, title: h.title, description: h.description, icon: h.icon_url || null, downloads: h.downloads, kind: KINDS.includes(kind) ? kind : 'mod' }));
}

module.exports = { list, add, remove, search, modLoader, shadersSupported, KINDS };
