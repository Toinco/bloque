const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isPaperLike } = require('./versions');
const { escapeProperty } = require('./servers');

// Packs de texturas del server. server.properties acepta uno solo: para usar
// varios (y que cada jugador prenda o apague los que quiera con /texturas) hace
// falta el plugin BloqueTexturas, que viene con la app y anda en Paper, Purpur y
// Folia desde la 1.20.3. En los demás servers hay un solo pack.
//
// meta.resourcePack = { id, title, required, packs: [{ id, title, url, sha1 }] }.
// id y title son los del primero, así las versiones viejas de Bloque lo entienden.

const PLUGIN = 'BloqueTexturas';
const MAX_PACKS = 10;

function supportsMany(meta) {
  return isPaperLike(meta) && Boolean(meta.releaseTime) && Date.parse(meta.releaseTime) >= Date.parse('2023-12-05');
}

function packsOf(meta) {
  const rp = meta.resourcePack;
  if (!rp) return [];
  // Sin lista (o si una versión vieja de Bloque cambió el pack): vale el único.
  if (Array.isArray(rp.packs) && rp.packs.length && rp.packs[0].id === rp.id) return rp.packs;
  return [{ id: rp.id, title: rp.title }];
}

function toFlag(packs, required) {
  return packs.length ? { id: packs[0].id, title: packs[0].title, required: Boolean(required), packs } : null;
}

// Cambia la lista. change: { add: pack }, { remove: id } o { required: bool }.
function apply(meta, change) {
  let packs = packsOf(meta);
  let required = Boolean(meta.resourcePack && meta.resourcePack.required);
  if (change.add) {
    if (!packs.some((p) => p.id === change.add.id)) {
      if (supportsMany(meta) && packs.length >= MAX_PACKS) throw new Error(`Se pueden usar hasta ${MAX_PACKS} packs de texturas a la vez.`);
      packs = supportsMany(meta) ? [...packs, change.add] : [change.add];
    }
  }
  if (change.remove) packs = packs.filter((p) => p.id !== change.remove);
  if (change.required !== undefined) required = Boolean(change.required);
  return toFlag(packs, required);
}

// Completa la dirección de los packs guardados por versiones viejas de Bloque.
async function complete(packs, props, lookup) {
  const list = [];
  for (const p of packs) {
    if (p.url) list.push(p);
    else if (packs.length === 1 && props['resource-pack']) list.push({ ...p, url: props['resource-pack'], sha1: props['resource-pack-sha1'] || '' });
    else {
      const info = await lookup(p.id);
      list.push({ ...p, url: info.url, sha1: info.sha1 });
    }
  }
  return list;
}

// El juego distingue los packs por un UUID: siempre el mismo para cada proyecto.
function packUuid(id) {
  const h = crypto.createHash('sha1').update(`bloque-texturas:${id}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function packsText(packs, required) {
  const clean = (t) => String(t || '').replace(/[\t\r\n§]+/g, ' ').trim();
  return [required ? 'obligatorio' : 'opcional', ...packs.map((p) => [packUuid(p.id), clean(p.sha1) || '-', clean(p.url), clean(p.title) || 'Texturas'].join('\t'))].join('\n') + '\n';
}

const jarPath = (serverDir) => path.join(serverDir, 'plugins', `${PLUGIN}.jar`);

// Deja el server como dicen los packs (con sus direcciones ya completas).
// Devuelve lo que hay que cambiar en server.properties.
async function writeFiles(serverDir, meta, packs, required, binDir) {
  const jar = jarPath(serverDir);
  const dataDir = path.join(serverDir, 'plugins', PLUGIN);
  const many = supportsMany(meta);
  if (many && packs.length) {
    const wanted = await fs.promises.readFile(path.join(binDir, 'plugins', `${PLUGIN}.jar`)).catch(() => null);
    if (!wanted) throw new Error(`Falta el plugin ${PLUGIN} en esta instalación de Bloque.`);
    const have = await fs.promises.readFile(jar).catch(() => null);
    if (!have || !have.equals(wanted)) {
      await fs.promises.mkdir(path.dirname(jar), { recursive: true });
      await fs.promises.writeFile(jar, wanted);
    }
  }
  if (!many) await fs.promises.rm(jar, { force: true });
  if ((many && packs.length) || fs.existsSync(dataDir)) {
    await fs.promises.mkdir(dataDir, { recursive: true });
    await fs.promises.writeFile(path.join(dataDir, 'packs.txt'), packsText(many ? packs : [], required));
  }
  const one = many ? null : packs[0];
  return {
    'resource-pack': one ? escapeProperty(one.url) : '',
    'resource-pack-sha1': one ? one.sha1 : '',
    'require-resource-pack': Boolean(one && required),
  };
}

async function change(store, meta, what, { binDir, lookup }) {
  let add = what.add;
  if (add) {
    const info = await lookup(add.id);
    add = { id: String(add.id), title: String(add.title || ''), url: info.url, sha1: info.sha1 };
  }
  const flag = apply(meta, { ...what, add });
  const packs = flag ? await complete(flag.packs, await store.properties(meta.id), lookup) : [];
  const required = Boolean(flag && flag.required);
  const props = await writeFiles(store.dir(meta.id), meta, packs, required, binDir);
  const updated = await store.setFlags(meta.id, { resourcePack: toFlag(packs, required) });
  await store.setProps(meta.id, props);
  return updated;
}

// Antes de prender: un server que viene de una versión vieja de Bloque, que
// cambió de tipo o de versión queda igual de bien armado.
async function beforeStart(store, meta, { binDir, lookup }) {
  const saved = packsOf(meta);
  if (!saved.length) {
    // Sin packs de Bloque no se toca server.properties (puede haber uno puesto a mano).
    if (fs.existsSync(path.join(store.dir(meta.id), 'plugins', PLUGIN))) await writeFiles(store.dir(meta.id), meta, [], false, binDir);
    return;
  }
  const packs = await complete(saved, await store.properties(meta.id), lookup);
  const required = Boolean(meta.resourcePack.required);
  const props = await writeFiles(store.dir(meta.id), meta, packs, required, binDir);
  meta.resourcePack = toFlag(packs, required);
  await store.setFlags(meta.id, { resourcePack: meta.resourcePack });
  await store.setProps(meta.id, props);
}

// El plugin recién se carga cuando el server prende: si se instaló con el server
// prendido (o no hay plugin y cambió server.properties), hay que reiniciar.
function needsRestart(serverDir, meta, startedAt) {
  if (!supportsMany(meta)) return true;
  try {
    return fs.statSync(jarPath(serverDir)).mtimeMs > Date.parse(startedAt);
  } catch {
    return false;
  }
}

module.exports = { supportsMany, packsOf, toFlag, apply, packUuid, packsText, change, beforeStart, needsRestart, MAX_PACKS, PLUGIN };
