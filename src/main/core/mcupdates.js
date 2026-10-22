const { fetchJson } = require('./download');
const { checkCompat, supportsAddons } = require('./addons');
const { listVersions, compareMc } = require('./versions');

// Aviso de versiones nuevas de Minecraft: cuando sale una, la app revisa para
// cada server si su tipo (Paper, Fabric…) ya la tiene y cuántos de sus mods o
// plugins ya tienen versión para ella.

const MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';

async function latestRelease() {
  const data = await fetchJson(MANIFEST);
  return data.latest && data.latest.release;
}

async function report(servers, version) {
  const out = [];
  for (const meta of servers) {
    if (meta.type === 'velocity' || !meta.mcVersion || compareMc(meta.mcVersion, version) <= 0) continue;
    let typeReady = true;
    if (meta.type !== 'vanilla') {
      const list = await listVersions(meta.type).catch(() => []);
      typeReady = list.some((v) => v.id === version);
    }
    let addons = [];
    if (supportsAddons(meta)) addons = await checkCompat(meta, version).catch(() => []);
    const ready = addons.filter((a) => a.compatible).length;
    out.push({ id: meta.id, name: meta.name, type: meta.type, from: meta.mcVersion, typeReady, addons: addons.length, ready, missing: addons.filter((a) => !a.compatible).map((a) => a.title) });
  }
  return { version, servers: out, checkedAt: new Date().toISOString() };
}

module.exports = { latestRelease, report };
