const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { fetchJson, downloadFile, USER_AGENT } = require('./download');
const { MODRINTH, identifyFiles, projectsInfo } = require('./addons');

const execFileAsync = promisify(execFile);

// Modpacks enteros con un clic: se crea el server con la versión y el cargador
// que pide el pack, se bajan sus mods (solo los que van del lado del server) y
// se copian sus configuraciones.

const CURSEFORGE = 'https://api.curseforge.com/v1';
const CF_MINECRAFT = 432;
const CF_MODPACKS = 4471;

const MR_LOADERS = { 'fabric-loader': 'fabric', forge: 'forge', neoforge: 'neoforge' };

function safeRel(rel) {
  const clean = String(rel).replace(/\\/g, '/');
  if (!clean || clean.startsWith('/') || /^[a-z]:/i.test(clean) || clean.split('/').some((p) => p === '..' || p === '')) {
    throw new Error(`El modpack trae una ruta inválida: ${rel}`);
  }
  return clean;
}

// Baja varias cosas a la vez, de a `limit`.
async function parallel(items, limit, worker) {
  let index = 0;
  const run = async () => {
    while (index < items.length) {
      const item = items[index++];
      await worker(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}

async function copyOverrides(from, to) {
  if (!fs.existsSync(from)) return;
  await fs.promises.cp(from, to, { recursive: true, force: true });
}

// El pack puede traer su propio server.properties: el puerto y si acepta no
// premium son los que eligió la persona.
function keepOwnProps(store, meta) {
  return store.setProps(meta.id, { 'server-port': meta.port, 'online-mode': meta.onlineMode });
}

// ---------- Modrinth ----------

async function searchModrinth(query) {
  const params = new URLSearchParams({
    query: String(query || '').slice(0, 100),
    limit: '20',
    index: query ? 'relevance' : 'downloads',
    facets: JSON.stringify([['project_type:modpack'], ['categories:fabric', 'categories:forge', 'categories:neoforge'], ['server_side:required', 'server_side:optional']]),
  });
  const data = await fetchJson(`${MODRINTH}/search?${params}`);
  return data.hits.map((h) => ({
    source: 'modrinth',
    id: h.project_id,
    title: h.title,
    description: h.description,
    icon: h.icon_url || null,
    downloads: h.downloads,
    mcVersion: (h.versions || [])[h.versions.length - 1] || null,
  }));
}

async function installModrinth(store, { project, name, ramMb, onlineMode }, onProgress) {
  onProgress({ step: 'resolve' });
  const versions = await fetchJson(`${MODRINTH}/project/${encodeURIComponent(project)}/version`);
  const version = versions.find((v) => v.version_type === 'release') || versions[0];
  if (!version) throw new Error('Ese modpack no tiene versiones publicadas.');
  const info = await fetchJson(`${MODRINTH}/project/${encodeURIComponent(project)}`);
  const file = version.files.find((f) => f.primary) || version.files[0];

  const work = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bloque-modpack-'));
  try {
    const pack = path.join(work, 'pack.mrpack');
    await downloadFile(file.url, pack, { sha1: file.hashes.sha1, onProgress: (received, total) => onProgress({ step: 'modpack', received, total }) });
    const extracted = path.join(work, 'pack');
    await fs.promises.mkdir(extracted);
    await execFileAsync('tar', ['-x', '-f', pack, '-C', extracted]);
    const index = JSON.parse(await fs.promises.readFile(path.join(extracted, 'modrinth.index.json'), 'utf8'));
    const deps = index.dependencies || {};
    const loaderKey = Object.keys(MR_LOADERS).find((k) => deps[k]);
    if (!loaderKey) throw new Error(deps['quilt-loader'] ? 'Bloque todavía no arma servers de Quilt.' : 'No entiendo qué cargador de mods usa este modpack.');

    const meta = await store.create(
      { name: name || info.title, type: MR_LOADERS[loaderKey], mcVersion: deps.minecraft, ramMb: ramMb || 6144, onlineMode, loaderVersion: deps[loaderKey] },
      onProgress,
    );
    const dir = store.dir(meta.id);
    try {
      const files = (index.files || []).filter((f) => !f.env || f.env.server !== 'unsupported');
      let done = 0;
      await parallel(files, 6, async (f) => {
        const rel = safeRel(f.path);
        await downloadFile(f.downloads[0], path.join(dir, rel), { sha1: f.hashes && f.hashes.sha1 });
        done++;
        onProgress({ step: 'modpack-mods', received: done, total: files.length });
      });
      await copyOverrides(path.join(extracted, 'overrides'), dir);
      await copyOverrides(path.join(extracted, 'server-overrides'), dir);
      await keepOwnProps(store, meta);
      const saved = await store.setFlags(meta.id, { modpack: { source: 'modrinth', project, version: version.version_number, title: info.title } });
      return { meta: saved, blocked: [], removed: [] };
    } catch (err) {
      await fs.promises.rm(dir, { recursive: true, force: true });
      throw err;
    }
  } finally {
    await fs.promises.rm(work, { recursive: true, force: true });
  }
}

// ---------- CurseForge (necesita una clave gratis de su API) ----------

async function cf(key, endpoint, body) {
  if (!key) throw new Error('Para usar CurseForge hace falta una clave gratis de su API. Cargala en Ajustes de la app.');
  const res = await fetch(`${CURSEFORGE}${endpoint}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-api-key': key, Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 403 || res.status === 401) throw new Error('CurseForge no aceptó la clave. Revisala en Ajustes de la app.');
  if (!res.ok) throw new Error(`CurseForge respondió HTTP ${res.status}`);
  return res.json();
}

async function searchCurseforge(key, query) {
  const params = new URLSearchParams({
    gameId: String(CF_MINECRAFT),
    classId: String(CF_MODPACKS),
    searchFilter: String(query || '').slice(0, 100),
    sortField: '2',
    sortOrder: 'desc',
    pageSize: '20',
  });
  const data = await cf(key, `/mods/search?${params}`);
  return data.data.map((m) => ({
    source: 'curseforge',
    id: String(m.id),
    title: m.name,
    description: m.summary,
    icon: m.logo ? m.logo.thumbnailUrl : null,
    downloads: m.downloadCount,
    mcVersion: null,
  }));
}

function cfLoader(manifest) {
  const loaders = (manifest.minecraft && manifest.minecraft.modLoaders) || [];
  const primary = loaders.find((l) => l.primary) || loaders[0];
  const match = primary && /^(forge|neoforge|fabric)-(.+)$/.exec(primary.id);
  if (!match) throw new Error('No entiendo qué cargador de mods usa este modpack.');
  return { type: match[1], version: match[2] };
}

async function installCurseforge(store, key, { project, name, ramMb, onlineMode }, onProgress) {
  onProgress({ step: 'resolve' });
  const mod = (await cf(key, `/mods/${encodeURIComponent(project)}`)).data;
  const files = (await cf(key, `/mods/${encodeURIComponent(project)}/files?pageSize=20`)).data;
  const file = files.find((f) => f.releaseType === 1 && f.downloadUrl) || files.find((f) => f.downloadUrl);
  if (!file) throw new Error('El autor de ese modpack no deja descargarlo desde otras apps. Bajalo desde la página de CurseForge.');

  const work = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bloque-modpack-'));
  try {
    const zip = path.join(work, 'pack.zip');
    await downloadFile(file.downloadUrl, zip, { onProgress: (received, total) => onProgress({ step: 'modpack', received, total }) });
    const extracted = path.join(work, 'pack');
    await fs.promises.mkdir(extracted);
    await execFileAsync('tar', ['-x', '-f', zip, '-C', extracted]);
    const manifest = JSON.parse(await fs.promises.readFile(path.join(extracted, 'manifest.json'), 'utf8'));
    const loader = cfLoader(manifest);
    const meta = await store.create(
      { name: name || mod.name, type: loader.type, mcVersion: manifest.minecraft.version, ramMb: ramMb || 6144, onlineMode, loaderVersion: loader.version },
      onProgress,
    );
    const dir = store.dir(meta.id);
    try {
      const fileIds = (manifest.files || []).filter((f) => f.required !== false).map((f) => f.fileID);
      const infos = fileIds.length ? (await cf(key, '/mods/files', { fileIds })).data : [];
      const blocked = [];
      let done = 0;
      await parallel(infos, 6, async (info) => {
        done++;
        onProgress({ step: 'modpack-mods', received: done, total: infos.length });
        if (!info.downloadUrl) {
          blocked.push(info.fileName);
          return;
        }
        const sha1 = (info.hashes || []).find((h) => h.algo === 1);
        await downloadFile(info.downloadUrl, path.join(dir, 'mods', info.fileName), { sha1: sha1 && sha1.value });
      });
      await copyOverrides(path.join(extracted, manifest.overrides || 'overrides'), dir);
      await keepOwnProps(store, meta);
      // CurseForge no dice qué mods son solo para el jugador: se consulta a
      // Modrinth y se sacan los que no corren en un server.
      const removed = await dropClientOnly(path.join(dir, 'mods'));
      return {
        meta: await store.setFlags(meta.id, { modpack: { source: 'curseforge', project, version: file.displayName, title: mod.name } }),
        blocked,
        removed,
      };
    } catch (err) {
      await fs.promises.rm(dir, { recursive: true, force: true });
      throw err;
    }
  } finally {
    await fs.promises.rm(work, { recursive: true, force: true });
  }
}

async function dropClientOnly(modsDir) {
  const crypto = require('crypto');
  let files = [];
  try {
    files = (await fs.promises.readdir(modsDir)).filter((f) => f.endsWith('.jar'));
  } catch {
    return [];
  }
  const byHash = {};
  for (const file of files) {
    byHash[crypto.createHash('sha1').update(await fs.promises.readFile(path.join(modsDir, file))).digest('hex')] = file;
  }
  const versions = await identifyFiles(Object.keys(byHash)).catch(() => ({}));
  const projects = await projectsInfo([...new Set(Object.values(versions).map((v) => v.project_id))]).catch(() => []);
  const clientOnly = new Set(projects.filter((p) => p.server_side === 'unsupported').map((p) => p.id));
  const removed = [];
  for (const [hash, version] of Object.entries(versions)) {
    if (clientOnly.has(version.project_id)) {
      await fs.promises.rm(path.join(modsDir, byHash[hash]), { force: true });
      removed.push(byHash[hash]);
    }
  }
  return removed;
}

module.exports = { searchModrinth, installModrinth, searchCurseforge, installCurseforge };
