const fs = require('fs');
const path = require('path');
const { ZipFile } = require('./zip');
const { TARGETS } = require('./addons');

// Revisa los mods y plugins antes de prender: lee la descripción que trae cada
// .jar (fabric.mod.json, mods.toml, plugin.yml) y avisa si falta alguno que
// otro necesita, si hay dos versiones del mismo, si alguno es para otra
// versión de Minecraft, o si es un mod solo para el juego (que rompe el server).

// Lo que provee el propio cargador y no hace falta como archivo aparte.
const BUILTIN = new Set(['minecraft', 'java', 'fabricloader', 'fabric-loader', 'forge', 'neoforge', 'mixinextras', 'javafml', 'lowcodefml', 'fml']);

// ---------- Versiones ----------

function parts(v) {
  return String(v)
    .replace(/^v/i, '')
    .split(/[.+-]/)
    .map((p) => (/^\d+$/.test(p) ? Number(p) : p));
}

function cmp(a, b) {
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] === undefined ? 0 : pa[i];
    const y = pb[i] === undefined ? 0 : pb[i];
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return x - y;
    } else if (String(x) !== String(y)) {
      // Una versión con texto ("rc1", "pre") va antes que la final.
      if (typeof x === 'number') return 1;
      if (typeof y === 'number') return -1;
      return String(x).localeCompare(String(y));
    }
  }
  return 0;
}

// Condiciones de Fabric: ">=1.20", "~1.20.1", "1.20.x", "*", varias separadas por espacio.
function fabricMatch(version, predicate) {
  if (Array.isArray(predicate)) return predicate.some((p) => fabricMatch(version, p));
  const text = String(predicate || '*').trim();
  if (text === '*' || text === '') return true;
  return text.split(/\s+/).every((cond) => {
    const m = /^(>=|<=|>|<|=|~|\^)?(.+)$/.exec(cond);
    if (!m) return true;
    const op = m[1] || '=';
    let target = m[2];
    if (/[xX*]$/.test(target)) {
      const prefix = target.replace(/\.?[xX*]$/, '');
      return prefix === '' || cmp(version.split('.').slice(0, prefix.split('.').length).join('.'), prefix) === 0;
    }
    target = target.replace(/-.*$/, (x) => (/^-(alpha|beta|rc|pre)/i.test(x) ? x : ''));
    const c = cmp(version, target);
    if (op === '>=') return c >= 0;
    if (op === '<=') return c <= 0;
    if (op === '>') return c > 0;
    if (op === '<') return c < 0;
    if (op === '~') return c >= 0 && cmp(version.split('.').slice(0, 2).join('.'), target.split('.').slice(0, 2).join('.')) === 0;
    if (op === '^') return c >= 0 && parts(version)[0] === parts(target)[0];
    return c === 0;
  });
}

// Rangos de Forge (estilo Maven): "[1.20.1,1.21)", "[1.20,)", "1.20.1".
function mavenMatch(version, range) {
  const text = String(range || '').replace(/\s/g, '');
  if (!text || text === '*') return true;
  const sets = text.match(/[[(][^\])]*[\])]/g);
  if (!sets) return cmp(version, text) >= 0;
  return sets.some((set) => {
    const lowInc = set[0] === '[';
    const highInc = set[set.length - 1] === ']';
    const [low, high] = set.slice(1, -1).split(',');
    if (high === undefined) return cmp(version, low) === 0;
    if (low && (lowInc ? cmp(version, low) < 0 : cmp(version, low) <= 0)) return false;
    if (high && (highInc ? cmp(version, high) > 0 : cmp(version, high) >= 0)) return false;
    return true;
  });
}

// ---------- Descripciones de cada .jar ----------

// TOML mínimo para mods.toml: [[mods]], [[dependencies.algo]] y claves simples.
function parseModsToml(text) {
  const mods = [];
  const deps = {};
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    let m = /^\[\[\s*mods\s*\]\]$/.exec(line);
    if (m) {
      current = {};
      mods.push(current);
      continue;
    }
    m = /^\[\[\s*dependencies\.([\w-]+)\s*\]\]$/.exec(line);
    if (m) {
      current = {};
      (deps[m[1]] || (deps[m[1]] = [])).push(current);
      continue;
    }
    if (/^\[/.test(line)) {
      current = null;
      continue;
    }
    m = /^([\w-]+)\s*=\s*(.+)$/.exec(line);
    if (m && current) {
      let v = m[2].trim();
      if (/^["']/.test(v)) v = v.replace(/^["']|["']\s*$/g, '');
      else if (v === 'true' || v === 'false') v = v === 'true';
      current[m[1]] = v;
    }
  }
  return { mods, deps };
}

// YAML mínimo para plugin.yml: name, depend, softdepend.
function parsePluginYml(text) {
  const get = (key) => {
    const m = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(text);
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
  };
  const list = (key) => {
    const inline = get(key);
    if (inline && inline.startsWith('[')) return inline.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    const m = new RegExp(`^${key}:\\s*\\n((?:\\s*-\\s*.+\\n?)+)`, 'm').exec(text);
    return m ? m[1].split('\n').map((l) => l.replace(/^\s*-\s*/, '').trim().replace(/^["']|["']$/g, '')).filter(Boolean) : [];
  };
  return { name: get('name'), depend: list('depend'), folia: /^folia-supported:\s*true/m.test(text) };
}

function fabricInfo(zip, file, nested = false) {
  const text = zip.text('fabric.mod.json');
  if (!text) return [];
  let json;
  try {
    // Algunos mods traen comentarios o saltos raros: se limpian lo justo.
    json = JSON.parse(text.replace(/^﻿/, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' '));
  } catch {
    return [];
  }
  const out = [{ file, id: json.id, name: json.name || json.id, version: json.version, provides: json.provides || [], depends: json.depends || {}, breaks: json.breaks || {}, environment: json.environment || '*', nested }];
  // Los mods que traen otros mods adentro (fabric-api trae decenas).
  for (const j of json.jars || []) {
    try {
      const inner = zip.read(j.file);
      if (inner) out.push(...fabricInfo(new ZipFile(inner), file, true));
    } catch {
      // Jar interno ilegible.
    }
  }
  return out;
}

function forgeInfo(zip, file) {
  const text = zip.text('META-INF/neoforge.mods.toml') || zip.text('META-INF/mods.toml');
  if (!text) return [];
  const { mods, deps } = parseModsToml(text);
  return mods.map((m) => ({
    file,
    id: m.modId,
    name: m.displayName || m.modId,
    version: m.version,
    provides: [],
    deps: (deps[m.modId] || []).map((d) => ({
      id: d.modId,
      required: d.type ? String(d.type).toLowerCase() === 'required' : d.mandatory !== false,
      incompatible: d.type && String(d.type).toLowerCase() === 'incompatible',
      range: d.versionRange,
      side: d.side,
    })),
  }));
}

async function describe(dir, file, kind) {
  try {
    const zip = await ZipFile.open(path.join(dir, file));
    if (kind === 'plugins') {
      const yml = zip.text('plugin.yml') || zip.text('paper-plugin.yml');
      return yml ? [{ file, ...parsePluginYml(yml) }] : [];
    }
    return [...fabricInfo(zip, file), ...forgeInfo(zip, file)];
  } catch {
    return [{ file, broken: true }];
  }
}

// ---------- Revisión ----------

async function check(serverDir, meta) {
  const t = TARGETS[meta.type];
  if (!t) return { problems: [], count: 0 };
  const dir = path.join(serverDir, t.dir);
  let files = [];
  try {
    files = (await fs.promises.readdir(dir)).filter((f) => f.toLowerCase().endsWith('.jar'));
  } catch {
    return { problems: [], count: 0 };
  }
  const problems = [];
  const add = (level, title, text, fix) => problems.push({ level, title, text, fix: fix || null });
  const infos = [];
  for (const file of files) infos.push(...(await describe(dir, file, t.dir)));

  for (const broken of infos.filter((i) => i.broken)) add('bad', `${broken.file} está dañado`, 'No se puede abrir: seguramente la descarga quedó cortada. Sacalo y volvé a instalarlo.', { kind: 'disable', file: broken.file, label: 'Desactivarlo' });

  if (t.dir === 'plugins') {
    const names = new Map(infos.filter((i) => i.name).map((i) => [i.name.toLowerCase(), i]));
    for (const p of infos.filter((i) => i.name)) {
      for (const dep of p.depend || []) {
        if (!names.has(dep.toLowerCase())) add('bad', `A ${p.name} le falta ${dep}`, `${p.name} no arranca sin el plugin ${dep}. Buscalo en la pestaña de plugins e instalalo.`, { kind: 'search', query: dep, label: `Buscar ${dep}` });
      }
      if (meta.type === 'folia' && !p.folia) add('warn', `${p.name} no dice que ande en Folia`, 'Folia reparte el mundo en varios hilos y la mayoría de los plugins comunes no andan. Si el server falla, sacalo.', { kind: 'disable', file: p.file, label: 'Desactivarlo' });
    }
    const seen = new Map();
    for (const p of infos.filter((i) => i.name)) {
      const key = p.name.toLowerCase();
      if (seen.has(key)) add('bad', `${p.name} está dos veces`, `Hay dos archivos del mismo plugin (${seen.get(key)} y ${p.file}). Dejá solo el más nuevo.`, { kind: 'disable', file: p.file, label: `Desactivar ${p.file}` });
      else seen.set(key, p.file);
    }
    return { problems, count: files.length };
  }

  // Mods (Fabric, Forge, NeoForge)
  const provided = new Map();
  for (const i of infos) {
    if (!i.id) continue;
    provided.set(i.id, i);
    for (const alt of i.provides || []) provided.set(typeof alt === 'string' ? alt : alt.id, i);
  }
  const top = infos.filter((i) => i.id && !i.nested);
  const seen = new Map();
  for (const m of top) {
    if (seen.has(m.id)) add('bad', `${m.name} está dos veces`, `Hay dos archivos del mismo mod (${seen.get(m.id)} y ${m.file}). El server no arranca así: dejá solo el más nuevo.`, { kind: 'disable', file: m.file, label: `Desactivar ${m.file}` });
    else seen.set(m.id, m.file);

    if (m.environment === 'client') add('bad', `${m.name} es solo para el juego`, 'Es un mod del lado del jugador (gráficos, menús, minimapa…): en el server hace que no arranque. Va en el Minecraft de cada uno, no acá.', { kind: 'disable', file: m.file, label: 'Desactivarlo' });

    // Fabric
    for (const [dep, predicate] of Object.entries(m.depends || {})) {
      if (dep === 'minecraft') {
        if (!fabricMatch(meta.mcVersion, predicate)) add('bad', `${m.name} es para otra versión de Minecraft`, `Pide Minecraft ${Array.isArray(predicate) ? predicate.join(' o ') : predicate} y el server es ${meta.mcVersion}. Buscá la versión que corresponde (o tocá "Actualizar todo").`, { kind: 'disable', file: m.file, label: 'Desactivarlo' });
        continue;
      }
      if (BUILTIN.has(dep) || dep === 'java') continue;
      const found = provided.get(dep);
      if (!found) add('bad', `A ${m.name} le falta ${dep}`, `${m.name} necesita el mod "${dep}" para funcionar. Buscalo en la pestaña de mods e instalalo.`, { kind: 'search', query: dep, label: `Buscar ${dep}` });
      else if (found.version && !fabricMatch(String(found.version).replace(/\+.*$/, ''), predicate)) add('warn', `${m.name} pide otra versión de ${found.name}`, `Pide ${found.name} ${predicate} y está la ${found.version}.`);
    }
    for (const [dep, predicate] of Object.entries(m.breaks || {})) {
      const found = provided.get(dep);
      if (found && (!found.version || fabricMatch(String(found.version).replace(/\+.*$/, ''), predicate))) add('bad', `${m.name} no se lleva con ${found.name}`, `El autor de ${m.name} avisa que no funciona junto con ${found.name}. Desactivá uno de los dos.`, { kind: 'disable', file: found.file, label: `Desactivar ${found.name}` });
    }

    // Forge / NeoForge
    for (const dep of m.deps || []) {
      if (dep.id === 'minecraft') {
        if (dep.range && !mavenMatch(meta.mcVersion, dep.range)) add('bad', `${m.name} es para otra versión de Minecraft`, `Pide Minecraft ${dep.range} y el server es ${meta.mcVersion}.`, { kind: 'disable', file: m.file, label: 'Desactivarlo' });
        continue;
      }
      if (BUILTIN.has(dep.id)) continue;
      const found = provided.get(dep.id);
      if (dep.incompatible && found) add('bad', `${m.name} no se lleva con ${found.name}`, 'Están marcados como incompatibles. Desactivá uno de los dos.', { kind: 'disable', file: found.file, label: `Desactivar ${found.name}` });
      else if (dep.required && !found && String(dep.side || 'BOTH').toUpperCase() !== 'CLIENT') add('bad', `A ${m.name} le falta ${dep.id}`, `${m.name} necesita el mod "${dep.id}". Buscalo en la pestaña de mods e instalalo.`, { kind: 'search', query: dep.id, label: `Buscar ${dep.id}` });
    }
  }
  return { problems, count: files.length };
}

module.exports = { check, fabricMatch, mavenMatch, parseModsToml, parsePluginYml, cmp };
