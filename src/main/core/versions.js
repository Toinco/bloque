const { fetchJson } = require('./download');

const MOJANG_MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const FILL_API = 'https://fill.papermc.io/v3/projects';
const PAPER_API = `${FILL_API}/paper`;
const PURPUR_API = 'https://api.purpurmc.org/v2/purpur';
const FABRIC_META = 'https://meta.fabricmc.net/v2/versions';
const FORGE_PROMOS = 'https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json';
const FORGE_MAVEN = 'https://maven.minecraftforge.net/net/minecraftforge/forge';
const NEOFORGE_VERSIONS = 'https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge';
const NEOFORGE_MAVEN = 'https://maven.neoforged.net/releases/net/neoforged/neoforge';

// Mojang no publica el .jar del servidor para versiones anteriores a la 1.2.5.
const FIRST_SERVER_RELEASE = Date.parse('2012-03-29T00:00:00Z');

// plugins: acepta plugins de Bukkit/Paper. proxy: no es un mundo sino la
// "puerta de entrada" que reparte a los jugadores entre varios servers.
const SERVER_TYPES = {
  vanilla: { label: 'Vanilla', mods: false },
  paper: { label: 'Paper', mods: false, plugins: true },
  purpur: { label: 'Purpur', mods: false, plugins: true },
  folia: { label: 'Folia', mods: false, plugins: true },
  fabric: { label: 'Fabric', mods: true },
  forge: { label: 'Forge', mods: true },
  neoforge: { label: 'NeoForge', mods: true },
  velocity: { label: 'Velocity', mods: false, plugins: true, proxy: true },
};

// Paper y sus derivados (Purpur, Folia): mismos comandos, carpetas y plugins.
const PAPER_FAMILY = new Set(['paper', 'purpur', 'folia']);
const isPaperLike = (meta) => Boolean(meta) && PAPER_FAMILY.has(meta.type);
const isProxy = (meta) => Boolean(meta) && meta.type === 'velocity';

// Forge y NeoForge no se descargan listos: se baja su instalador y se corre
// dentro de la carpeta del server.
function compareMc(a, b) {
  const pa = a.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = b.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
  }
  return 0;
}

// Versión de NeoForge -> versión de Minecraft. Las nuevas siguen el número del
// juego (26.3.0.77 es para la 26.3); las viejas lo corren un lugar (21.1.77 es
// para la 1.21.1).
function neoforgeMc(version) {
  const parts = version.replace(/-beta$/, '').split('.');
  if (parts.some((p) => !/^\d+$/.test(p))) return null;
  const [a, b, c] = parts;
  if (Number(a) >= 25) return c === '0' ? `${a}.${b}` : `${a}.${b}.${c}`;
  return b === '0' ? `1.${a}` : `1.${a}.${b}`;
}

async function neoforgeVersions() {
  const data = await cached('neoforge', 10 * 60 * 1000, () => fetchJson(NEOFORGE_VERSIONS));
  const byMc = new Map();
  for (const version of data.versions) {
    const mc = neoforgeMc(version);
    if (!mc) continue;
    const stable = !version.endsWith('-beta');
    const current = byMc.get(mc);
    // Las listas vienen de la más vieja a la más nueva: se queda con la última
    // estable, o con la última beta si no hay ninguna estable.
    if (!current || stable || !current.stable) byMc.set(mc, { version, stable });
  }
  return byMc;
}

async function forgeVersions() {
  const data = await cached('forge', 10 * 60 * 1000, () => fetchJson(FORGE_PROMOS));
  const byMc = new Map();
  for (const [key, version] of Object.entries(data.promos)) {
    const match = /^(.+)-(recommended|latest)$/.exec(key);
    if (!match) continue;
    const current = byMc.get(match[1]);
    if (!current || match[2] === 'recommended') byMc.set(match[1], { version, stable: match[2] === 'recommended' });
  }
  return byMc;
}

// El nombre del instalador en el repositorio de Forge cambió con los años
// (las versiones viejas repiten la versión del juego al final).
async function forgeArtifact(mc, forge) {
  const xml = await cached('forge:maven', 60 * 60 * 1000, async () => {
    const res = await fetch(`${FORGE_MAVEN}/maven-metadata.xml`);
    if (!res.ok) throw new Error(`HTTP ${res.status} al consultar Forge`);
    return res.text();
  });
  const versions = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1]);
  return versions.find((v) => v === `${mc}-${forge}`) || versions.find((v) => v.startsWith(`${mc}-${forge}-`)) || `${mc}-${forge}`;
}

const cache = new Map();
async function cached(key, ttlMs, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await load();
  cache.set(key, { at: Date.now(), value });
  return value;
}

function mojangManifest() {
  return cached('mojang', 10 * 60 * 1000, () => fetchJson(MOJANG_MANIFEST));
}

async function mojangVersion(id) {
  const manifest = await mojangManifest();
  const entry = manifest.versions.find((v) => v.id === id);
  if (!entry) return null;
  return cached(`mojang:${id}`, 60 * 60 * 1000, () => fetchJson(entry.url));
}

// Devuelve [{ id, stable }] de más nueva a más vieja.
async function listVersions(type) {
  if (type === 'vanilla') {
    const manifest = await mojangManifest();
    return manifest.versions
      .filter((v) => (v.type === 'release' || v.type === 'snapshot') && Date.parse(v.releaseTime) >= FIRST_SERVER_RELEASE)
      .map((v) => ({ id: v.id, stable: v.type === 'release' }));
  }
  if (type === 'paper' || type === 'folia') {
    const data = await cached(type, 10 * 60 * 1000, () => fetchJson(`${FILL_API}/${type}`));
    return Object.values(data.versions)
      .flat()
      .map((id) => ({ id, stable: !/-(pre|rc|snapshot)/i.test(id) }));
  }
  if (type === 'purpur') {
    const data = await cached('purpur', 10 * 60 * 1000, () => fetchJson(PURPUR_API));
    return [...data.versions].reverse().map((id) => ({ id, stable: !/-(pre|rc|snapshot)/i.test(id) }));
  }
  if (type === 'velocity') {
    const data = await cached('velocity', 10 * 60 * 1000, () => fetchJson(`${FILL_API}/velocity`));
    return Object.values(data.versions)
      .flat()
      .map((id) => ({ id, stable: !/SNAPSHOT/i.test(id) }));
  }
  if (type === 'fabric') {
    const games = await cached('fabric', 10 * 60 * 1000, () => fetchJson(`${FABRIC_META}/game`));
    return games.map((g) => ({ id: g.version, stable: g.stable }));
  }
  if (type === 'forge' || type === 'neoforge') {
    const byMc = type === 'forge' ? await forgeVersions() : await neoforgeVersions();
    return [...byMc.keys()]
      // Antes de la 1.7.10, Forge no tenía instalador de server confiable.
      .filter((id) => type === 'neoforge' || compareMc(id, '1.7.10') <= 0)
      .sort(compareMc)
      .map((id) => ({ id, stable: true }));
  }
  throw new Error(`Tipo de server desconocido: ${type}`);
}

// Java que pide Mojang para esa versión del juego y su fecha de salida. Las
// versiones viejas no declaran Java y corren con Java 8.
async function mojangInfo(mcVersion) {
  // Si Mojang no contesta se avisa: adivinar Java 8 deja un server que no arranca.
  const meta = await mojangVersion(mcVersion);
  return {
    javaMajor: (meta && meta.javaVersion && meta.javaVersion.majorVersion) || 8,
    releaseTime: (meta && meta.releaseTime) || null,
  };
}

// Devuelve { url, sha1?, sha256?, javaMajor, releaseTime } del .jar que hay que descargar.
// loaderVersion sirve para pedir una versión puntual del cargador de mods (por
// ejemplo, la que pide un modpack); si no, se usa la última estable.
async function resolveServerJar(type, mcVersion, { loaderVersion } = {}) {
  const info = type === 'velocity' ? null : await mojangInfo(mcVersion);

  if (type === 'vanilla') {
    const meta = await mojangVersion(mcVersion);
    const server = meta && meta.downloads && meta.downloads.server;
    if (!server) throw new Error(`Mojang no publica un servidor para la versión ${mcVersion}.`);
    return { url: server.url, sha1: server.sha1, ...info };
  }

  if (type === 'paper' || type === 'folia' || type === 'velocity') {
    const label = SERVER_TYPES[type].label;
    const build = await fetchJson(`${FILL_API}/${type}/versions/${encodeURIComponent(mcVersion)}/builds/latest`).catch((err) => {
      if (err.status === 404) throw new Error(`${label} todavía no tiene una versión ${type === 'velocity' ? mcVersion : `para Minecraft ${mcVersion}`}.`);
      throw err;
    });
    const jar = build.downloads && build.downloads['server:default'];
    if (!jar) throw new Error(`${label} no tiene descarga para ${mcVersion}.`);
    // Velocity no es una versión de Minecraft y acepta jugadores de casi todas.
    // La 3.x pide Java 21; la 4.x, Java 25.
    if (type === 'velocity') return { url: jar.url, sha256: jar.checksums && jar.checksums.sha256, javaMajor: parseInt(mcVersion, 10) >= 4 ? 25 : 21, releaseTime: null };
    return { url: jar.url, sha256: jar.checksums && jar.checksums.sha256, ...info };
  }

  if (type === 'purpur') {
    const build = await fetchJson(`${PURPUR_API}/${encodeURIComponent(mcVersion)}/latest`).catch((err) => {
      if (err.status === 404) throw new Error(`Purpur todavía no tiene una versión para Minecraft ${mcVersion}.`);
      throw err;
    });
    return { url: `${PURPUR_API}/${encodeURIComponent(mcVersion)}/${build.build}/download`, md5: build.md5, ...info };
  }

  if (type === 'fabric') {
    const [loaders, installers] = await Promise.all([
      cached('fabric:loader', 10 * 60 * 1000, () => fetchJson(`${FABRIC_META}/loader`)),
      cached('fabric:installer', 10 * 60 * 1000, () => fetchJson(`${FABRIC_META}/installer`)),
    ]);
    const loader = loaderVersion || (loaders.find((l) => l.stable) || loaders[0]).version;
    const installer = (installers.find((i) => i.stable) || installers[0]).version;
    const url = `${FABRIC_META}/loader/${encodeURIComponent(mcVersion)}/${loader}/${installer}/server/jar`;
    return { url, loaderVersion: loader, ...info };
  }

  if (type === 'forge') {
    const entry = loaderVersion ? { version: loaderVersion } : (await forgeVersions()).get(mcVersion);
    if (!entry) throw new Error(`Forge no tiene versión para Minecraft ${mcVersion}.`);
    const artifact = await forgeArtifact(mcVersion, entry.version);
    return {
      url: `${FORGE_MAVEN}/${artifact}/forge-${artifact}-installer.jar`,
      installer: { args: ['--installServer'] },
      loaderVersion: entry.version,
      ...info,
    };
  }

  if (type === 'neoforge') {
    const entry = loaderVersion ? { version: loaderVersion } : (await neoforgeVersions()).get(mcVersion);
    if (!entry) throw new Error(`NeoForge no tiene versión para Minecraft ${mcVersion}.`);
    return {
      url: `${NEOFORGE_MAVEN}/${entry.version}/neoforge-${entry.version}-installer.jar`,
      installer: { args: ['--install-server'] },
      loaderVersion: entry.version,
      ...info,
    };
  }

  throw new Error(`Tipo de server desconocido: ${type}`);
}

// Fabric y los Forge necesitan la versión del cargador para armar el perfil del
// juego de cada jugador (ver client.js).
async function fabricLoaderFor(mcVersion) {
  const loaders = await cached('fabric:loader', 10 * 60 * 1000, () => fetchJson(`${FABRIC_META}/loader`));
  return (loaders.find((l) => l.stable) || loaders[0]).version;
}

module.exports = { SERVER_TYPES, isPaperLike, isProxy, PAPER_FAMILY, listVersions, resolveServerJar, compareMc, mojangVersion, fabricLoaderFor, FABRIC_META, FORGE_MAVEN, NEOFORGE_MAVEN, forgeArtifact };
