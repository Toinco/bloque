const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { downloadFile } = require('./download');
const { resolveServerJar, SERVER_TYPES, listVersions, PAPER_FAMILY } = require('./versions');
const { ensureJava } = require('./java');
const {
  installProject,
  hasFile,
  search,
  listInstalled,
  removeFile,
  addonFile,
  updateAll,
  TARGETS,
  SKINS_PROJECT,
} = require('./addons');

const execFileAsync = promisify(execFile);

const META_FILE = 'bloque.json';
const INSTALLER_FILE = 'installer.jar';
const JAR_FILE = 'server.jar';
const DEFAULT_PORT = 25565;
const MIN_RAM_MB = 1024;

// Busca cómo arrancar un server de Forge o NeoForge después de instalarlo.
// Desde Minecraft 1.17 se arrancan con un archivo de argumentos (distinto en
// Windows y en Mac/Linux); antes, con un .jar propio.
async function detectLaunch(dir, preferVersion) {
  // Después de cambiar de versión (o de NeoForge a Forge) puede haber más de una
  // instalada: primero la que se acaba de instalar.
  const exact = (name) => Boolean(preferVersion) && (name === preferVersion || name.endsWith(`-${preferVersion}`) || name.includes(`-${preferVersion}-`));
  const found = [];
  for (const base of ['libraries/net/neoforged/neoforge', 'libraries/net/minecraftforge/forge']) {
    const versions = await fs.promises.readdir(path.join(dir, base)).catch(() => []);
    for (const version of versions) {
      const folder = `${base}/${version}`;
      if (fs.existsSync(path.join(dir, folder, 'unix_args.txt'))) found.push({ version, launch: { unixArgs: `${folder}/unix_args.txt`, winArgs: `${folder}/win_args.txt` } });
    }
  }
  const mine = found.find((f) => exact(f.version));
  if (mine) return mine.launch;
  if (found.length && !preferVersion) return found[0].launch;
  const jars = (await fs.promises.readdir(dir)).filter(
    (f) => /^forge-.*\.jar$/i.test(f) && !/installer/i.test(f),
  );
  if (preferVersion) jars.sort((a, b) => Number(b.includes(preferVersion)) - Number(a.includes(preferVersion)));
  const jar = jars.find((f) => /universal/i.test(f) && (!preferVersion || f.includes(preferVersion))) || jars[0];
  if (jar) return { jar };
  return found.length ? found[0].launch : null;
}

async function runInstaller(java, dir, args, preferVersion) {
  try {
    await execFileAsync(java, ['-jar', INSTALLER_FILE, ...args], { cwd: dir, maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60 * 1000 });
  } catch (err) {
    const tail = String(err.stdout || err.stderr || err.message).trim().split('\n').slice(-4).join(' ');
    throw new Error(`El instalador falló: ${tail}`);
  }
  for (const leftover of [INSTALLER_FILE, `${INSTALLER_FILE}.log`, 'installer.log', 'run.sh', 'run.bat']) {
    await fs.promises.rm(path.join(dir, leftover), { force: true });
  }
  const launch = await detectLaunch(dir, preferVersion);
  if (!launch) throw new Error('El instalador terminó, pero no encontré cómo arrancar el server.');
  return launch;
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

// Cada escritura usa su propio archivo temporal: dos a la vez no se pisan.
let writes = 0;
async function replaceFile(file, text) {
  const tmp = `${file}.${process.pid}-${++writes}.tmp`;
  await fs.promises.writeFile(tmp, text);
  for (let i = 0; ; i++) {
    try {
      await fs.promises.rename(tmp, file);
      return;
    } catch (err) {
      // En Windows, el antivirus puede trabar el archivo un momento.
      if (i >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
        await fs.promises.rm(tmp, { force: true });
        throw err;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

function writeJson(file, data) {
  return replaceFile(file, JSON.stringify(data, null, 2));
}

// Los cambios a un mismo archivo van de a uno: cada uno lee lo que dejó el
// anterior, así dos cambios a la vez no se borran entre sí.
const queues = new Map();
function inOrder(file, action) {
  const next = (queues.get(file) || Promise.resolve()).then(action);
  const tail = next.catch(() => {});
  queues.set(file, tail);
  tail.then(() => queues.get(file) === tail && queues.delete(file));
  return next;
}

// Cambia solo las claves pedidas de un server.properties y deja el resto del
// archivo (comentarios y opciones que no conocemos) como estaba.
function setProperties(file, changes) {
  return inOrder(file, () => changeProperties(file, changes));
}

async function changeProperties(file, changes) {
  let lines = [];
  try {
    lines = (await fs.promises.readFile(file, 'utf8')).split(/\r?\n/);
  } catch (err) {
    // Todavía no existe: el server completa el resto de las opciones al arrancar.
    if (err.code !== 'ENOENT') throw err;
  }
  const pending = new Map(Object.entries(changes).map(([k, v]) => [k, String(v)]));
  const out = lines.map((line) => {
    const match = /^\s*([^#=\s][^=]*?)\s*=/.exec(line);
    if (match && pending.has(match[1])) {
      const value = pending.get(match[1]);
      pending.delete(match[1]);
      return `${match[1]}=${value}`;
    }
    return line;
  });
  while (out.length && out[out.length - 1] === '') out.pop();
  for (const [key, value] of pending) out.push(`${key}=${value}`);
  await replaceFile(file, `${out.join('\n')}\n`);
}

// Lee server.properties como un objeto { clave: valor } (con los \uXXXX ya
// convertidos a texto).
async function readProperties(file) {
  let text = '';
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch {
    return {};
  }
  const props = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([^#!=\s][^=]*?)\s*=\s*(.*)$/.exec(line);
    if (match) props[match[1]] = unescapeProperty(match[2]);
  }
  return props;
}

function unescapeProperty(text) {
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/\\(.)/g, '$1');
}

// server.properties guarda el texto en formato .properties de Java: lo que no
// sea ASCII va escapado como \uXXXX.
function escapeProperty(text) {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function makeId(name) {
  const slug = name
    .normalize('NFD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .slice(0, 24);
  return `${slug || 'server'}-${crypto.randomBytes(3).toString('hex')}`;
}

class ServerStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.root = path.join(dataDir, 'servers');
  }

  dir(id) {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error('Identificador de server inválido.');
    return path.join(this.root, id);
  }

  async list() {
    let entries = [];
    try {
      entries = await fs.promises.readdir(this.root, { withFileTypes: true });
    } catch {
      return [];
    }
    const servers = await Promise.all(
      entries.filter((e) => e.isDirectory()).map((e) => readJson(path.join(this.root, e.name, META_FILE))),
    );
    return servers.filter(Boolean).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }

  async get(id) {
    const meta = await readJson(path.join(this.dir(id), META_FILE));
    if (!meta) throw new Error('Ese server ya no existe.');
    return meta;
  }

  async create({ name, type, mcVersion, ramMb, onlineMode, loaderVersion, id: wantedId }, onProgress = () => {}) {
    name = String(name || '').trim().slice(0, 40);
    if (!name) throw new Error('Ponele un nombre al server.');
    if (!SERVER_TYPES[type]) throw new Error('Elegí un tipo de server.');
    if (!mcVersion) throw new Error('Elegí una versión de Minecraft.');

    onProgress({ step: 'resolve' });
    const jar = await resolveServerJar(type, mcVersion, { loaderVersion });

    const id = wantedId || makeId(name);
    const dir = this.dir(id);
    await fs.promises.mkdir(dir, { recursive: true });

    try {
      await downloadFile(jar.url, path.join(dir, jar.installer ? INSTALLER_FILE : JAR_FILE), {
        sha1: jar.sha1,
        sha256: jar.sha256,
        md5: jar.md5,
        onProgress: (received, total) => onProgress({ step: 'jar', received, total }),
      });
      const java = await ensureJava(this.dataDir, jar.javaMajor, (received, total) => onProgress({ step: 'java', received, total }));
      let launch = null;
      if (jar.installer) {
        onProgress({ step: 'install' });
        launch = await runInstaller(java, dir, jar.installer.args, jar.loaderVersion);
      }

      const meta = {
        id,
        name,
        type,
        mcVersion,
        releaseTime: jar.releaseTime || null,
        javaMajor: jar.javaMajor,
        loaderVersion: jar.loaderVersion || null,
        launch,
        ramMb: Math.max(MIN_RAM_MB, Math.round(Number(ramMb) || 2048)),
        port: DEFAULT_PORT,
        onlineMode: onlineMode !== false,
        eulaAccepted: false,
        createdAt: new Date().toISOString(),
      };
      if (!SERVER_TYPES[type].proxy) {
        await setProperties(path.join(dir, 'server.properties'), {
          'server-port': meta.port,
          'online-mode': meta.onlineMode,
          motd: escapeProperty(name),
        });
      }
      if (SERVER_TYPES[type].mods) await fs.promises.mkdir(path.join(dir, 'mods'), { recursive: true });
      await writeJson(path.join(dir, META_FILE), meta);
      return meta;
    } catch (err) {
      await fs.promises.rm(dir, { recursive: true, force: true });
      throw err;
    }
  }

  // Cambia bloque.json: lee, cambia y guarda sin que se meta otro cambio en el medio.
  change(id, action) {
    const file = path.join(this.dir(id), META_FILE);
    return inOrder(file, async () => {
      const meta = await this.get(id);
      await action(meta);
      await writeJson(file, meta);
      return meta;
    });
  }

  async update(id, patch) {
    const props = {};
    const dir = this.dir(id);
    const meta = await this.change(id, (m) => this.applyPatch(m, patch, props));
    if (Object.keys(props).length) await setProperties(path.join(dir, 'server.properties'), props);
    return meta;
  }

  applyPatch(meta, patch, props) {

    if (patch.name !== undefined) {
      const name = String(patch.name).trim().slice(0, 40);
      if (!name) throw new Error('El nombre no puede quedar vacío.');
      meta.name = name;
      props.motd = escapeProperty(name);
    }
    if (patch.ramMb !== undefined) {
      meta.ramMb = Math.max(MIN_RAM_MB, Math.round(Number(patch.ramMb) || meta.ramMb));
    }
    if (patch.onlineMode !== undefined) {
      meta.onlineMode = Boolean(patch.onlineMode);
      props['online-mode'] = meta.onlineMode;
    }
  }

  // Cambia la versión de Minecraft de un server que ya existe: baja el server
  // nuevo, reinstala el cargador si hace falta y actualiza los mods y plugins.
  // Los que no tienen versión para la nueva quedan aparte, desactivados.
  // (Antes de llamarla, main.js hace un backup del mundo.)
  async changeVersion(id, mcVersion, onProgress = () => {}) {
    const meta = await this.get(id);
    const dir = this.dir(id);
    if (meta.mcVersion === mcVersion) throw new Error('El server ya está en esa versión.');
    onProgress({ step: 'resolve' });
    const jar = await resolveServerJar(meta.type, mcVersion);
    const dest = path.join(dir, jar.installer ? INSTALLER_FILE : `${JAR_FILE}.nuevo`);
    await downloadFile(jar.url, dest, {
      sha1: jar.sha1,
      sha256: jar.sha256,
      md5: jar.md5,
      onProgress: (received, total) => onProgress({ step: 'jar', received, total }),
    });
    const java = await ensureJava(this.dataDir, jar.javaMajor, (received, total) => onProgress({ step: 'java', received, total }));
    let launch = null;
    if (jar.installer) {
      onProgress({ step: 'install' });
      launch = await runInstaller(java, dir, jar.installer.args, jar.loaderVersion);
    } else {
      await fs.promises.rename(dest, path.join(dir, JAR_FILE));
    }

    let disabled = [];
    if (TARGETS[meta.type] && meta.addons && Object.keys(meta.addons).length) {
      onProgress({ step: 'addons' });
      const result = await updateAll(dir, meta, mcVersion);
      const folder = path.join(dir, TARGETS[meta.type].dir);
      const off = path.join(dir, `${TARGETS[meta.type].dir}-desactivados`);
      for (const [project, info] of Object.entries(result.addons)) {
        const file = addonFile(info);
        if (!result.missing.includes((info && info.title) || project) || !file) continue;
        await fs.promises.mkdir(off, { recursive: true });
        await fs.promises.rename(path.join(folder, file), path.join(off, file)).catch(() => {});
        delete result.addons[project];
      }
      meta.addons = result.addons;
      disabled = result.missing;
    }

    const updated = await this.change(id, (m) => Object.assign(m, {
      addons: meta.addons,
      mcVersion,
      releaseTime: jar.releaseTime || null,
      javaMajor: jar.javaMajor,
      loaderVersion: jar.loaderVersion || null,
      launch,
      // El marcador de vida puede cambiar de formato entre versiones.
      healthApplied: null,
      // Lo que midió la prueba de Java era con la versión anterior.
      javaTune: null,
      javaOverride: null,
    }));
    return { meta: updated, disabled };
  }

  // Pasa el server a otro tipo (por ejemplo, de Vanilla a Fabric o Paper) con
  // la misma versión de Minecraft y el mismo mundo. Los mods o plugins del tipo
  // anterior no sirven en el nuevo: se guardan aparte, no se borran.
  async changeType(id, type, onProgress = () => {}) {
    const meta = await this.get(id);
    const dir = this.dir(id);
    if (!SERVER_TYPES[type] || SERVER_TYPES[type].proxy) throw new Error('Elegí un tipo de server.');
    if (SERVER_TYPES[meta.type].proxy) throw new Error('La red de servers no se puede cambiar de tipo.');
    if (meta.type === type) throw new Error('El server ya es de ese tipo.');
    if (meta.modpack) throw new Error('Este server es un modpack: sus mods necesitan su tipo de server. Creá uno nuevo para cambiarlo.');
    const label = SERVER_TYPES[type].label;

    onProgress({ step: 'resolve' });
    const available = await listVersions(type);
    if (!available.some((v) => v.id === meta.mcVersion)) {
      throw new Error(`${label} todavía no tiene la versión ${meta.mcVersion}. Cambiá primero la versión de Minecraft a una que ${label} tenga.`);
    }
    const jar = await resolveServerJar(type, meta.mcVersion);
    const dest = path.join(dir, jar.installer ? INSTALLER_FILE : `${JAR_FILE}.nuevo`);
    await downloadFile(jar.url, dest, {
      sha1: jar.sha1,
      sha256: jar.sha256,
      md5: jar.md5,
      onProgress: (received, total) => onProgress({ step: 'jar', received, total }),
    });
    const java = await ensureJava(this.dataDir, jar.javaMajor, (received, total) => onProgress({ step: 'java', received, total }));
    let launch = null;
    if (jar.installer) {
      onProgress({ step: 'install' });
      launch = await runInstaller(java, dir, jar.installer.args, jar.loaderVersion);
    } else {
      await fs.promises.rename(dest, path.join(dir, JAR_FILE));
    }

    // Mods o plugins del tipo anterior: a una carpeta aparte.
    const notes = [];
    const oldTarget = TARGETS[meta.type];
    for (const folder of oldTarget ? [oldTarget.dir, `${oldTarget.dir}-desactivados`] : []) {
      const from = path.join(dir, folder);
      const names = await fs.promises.readdir(from).catch(() => null);
      if (!names) continue;
      if (!names.some((n) => n.toLowerCase().endsWith('.jar'))) continue;
      let to = path.join(dir, `${folder}-de-${meta.type}`);
      if (fs.existsSync(to)) to = `${to}-${Date.now()}`;
      await fs.promises.rename(from, to);
      notes.push(`Los ${oldTarget.dir === 'plugins' ? 'plugins' : 'mods'} de antes quedaron guardados en la carpeta "${path.basename(to)}".`);
    }
    if (SERVER_TYPES[type].mods) await fs.promises.mkdir(path.join(dir, 'mods'), { recursive: true });

    // Paper (antes de la 26.1) guarda el Nether y el End en carpetas propias
    // (world_nether/DIM-1, world_the_end/DIM1). Vanilla y los de mods los
    // buscan adentro del mundo: se devuelven ahí para no perderlos. (Al revés,
    // Paper los acomoda solo la primera vez que prende.)
    if (PAPER_FAMILY.has(meta.type) && !PAPER_FAMILY.has(type)) {
      const world = await this.worldName(id);
      for (const [suffix, dim] of [['_nether', 'DIM-1'], ['_the_end', 'DIM1']]) {
        const from = path.join(dir, `${world}${suffix}`, dim);
        const to = path.join(dir, world, dim);
        if (fs.existsSync(from) && !fs.existsSync(to)) await fs.promises.rename(from, to);
      }
    }

    if (meta.bedrock) notes.push('El acceso desde Bedrock se apagó: volvé a activarlo en Ajustes si lo querés.');
    if (meta.bluemap) notes.push('El mapa web (BlueMap) se apagó: volvé a activarlo si lo querés.');
    const updated = await this.change(id, (m) => Object.assign(m, {
      type,
      releaseTime: jar.releaseTime || meta.releaseTime || null,
      javaMajor: jar.javaMajor,
      loaderVersion: jar.loaderVersion || null,
      launch,
      addons: {},
      bedrock: false,
      bluemap: false,
      modProfiles: {},
      activeModProfile: null,
      // Cada tipo rinde distinto: la prueba de Java vuelve a empezar.
      javaTune: null,
      javaOverride: null,
      healthApplied: null,
    }));
    return { meta: updated, notes };
  }

  // Hash del server instalado y el del último build publicado para la misma
  // versión de Minecraft (los arreglos de Paper salen casi todos los días).
  async buildStatus(id) {
    const meta = await this.get(id);
    if (!PAPER_FAMILY.has(meta.type)) return null;
    const jar = await resolveServerJar(meta.type, meta.mcVersion);
    const algo = jar.sha256 ? 'sha256' : jar.md5 ? 'md5' : null;
    if (!algo) return null;
    const hash = crypto.createHash(algo);
    for await (const chunk of fs.createReadStream(path.join(this.dir(id), JAR_FILE))) hash.update(chunk);
    return { jar, current: hash.digest('hex') === String(jar[algo]).toLowerCase() };
  }

  // Baja el último build sin cambiar la versión de Minecraft ni tocar el mundo.
  async updateBuild(id, onProgress = () => {}) {
    const status = await this.buildStatus(id);
    if (!status) throw new Error('Esto es para servers Paper, Purpur o Folia.');
    if (status.current) return { updated: false };
    const { jar } = status;
    await downloadFile(jar.url, path.join(this.dir(id), JAR_FILE), { sha256: jar.sha256, md5: jar.md5, onProgress: (received, total) => onProgress({ step: 'jar', received, total }) });
    return { updated: true };
  }

  async properties(id) {
    return readProperties(path.join(this.dir(id), 'server.properties'));
  }

  // Carpeta del mundo que usa el server ahora (la opción level-name).
  async worldName(id) {
    const name = (await this.properties(id))['level-name'] || 'world';
    return /^[^/\\]+$/.test(name) && name !== '..' ? name : 'world';
  }

  async worldDir(id) {
    return path.join(this.dir(id), await this.worldName(id));
  }

  async writeMeta(meta) {
    await writeJson(path.join(this.dir(meta.id), META_FILE), meta);
    return meta;
  }

  async setProps(id, changes) {
    await setProperties(path.join(this.dir(id), 'server.properties'), changes);
  }

  // Indica si el server tiene instalado el plugin o mod que muestra las skins
  // en modo no premium.
  hasSkins(meta) {
    return hasFile(this.dir(meta.id), meta, addonFile(meta.addons && meta.addons[SKINS_PROJECT]));
  }

  installSkins(id) {
    return this.installAddon(id, SKINS_PROJECT, 'SkinsRestorer');
  }

  async installAddon(id, project, title) {
    const meta = await this.get(id);
    // Las dependencias que ya estaban (puestas a mano o por otro) no son de
    // este: al sacarlo no se tocan.
    const before = new Set((await listInstalled(this.dir(id), meta)).map((m) => m.file));
    const [file, ...deps] = await installProject(this.dir(id), meta, project);
    const uniqueDeps = [...new Set(deps)].filter((d) => d !== file);
    const ownDeps = uniqueDeps.filter((d) => !before.has(d));
    // Mientras bajaba se pudo haber instalado otro: se suma a lo que haya ahora.
    return this.change(id, (m) => {
      m.addons = { ...m.addons, [project]: { file, title: title || null, deps: uniqueDeps, ownDeps } };
    });
  }

  // Saca el archivo y las dependencias que se bajaron con él y ya no usa
  // ningún otro (si no, quedaban en la carpeta y el server las seguía cargando).
  async removeAddon(id, file) {
    const meta = await this.get(id);
    const entries = Object.entries(meta.addons || {});
    const removed = entries.filter(([, info]) => addonFile(info) === file).map(([, info]) => info);
    const rest = entries.filter(([, info]) => addonFile(info) !== file).map(([, info]) => info);
    const stillUsed = new Set(rest.flatMap((info) => [addonFile(info), ...((info && info.deps) || [])]));
    const owned = [...new Set(removed.flatMap((info) => (info && info.ownDeps) || []))].filter((d) => d !== file);
    const orphans = owned.filter((d) => !stillUsed.has(d));
    // Las que sigue usando otro pasan a ser de ese: se borran cuando se saque.
    const handed = new Set(owned.filter((d) => stillUsed.has(d)));
    try {
      await removeFile(this.dir(id), meta, file);
      for (const dep of orphans) await removeFile(this.dir(id), meta, dep).catch(() => {});
    } catch (err) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw new Error('El server lo está usando: apagalo y probá de nuevo.');
      throw err;
    }
    return this.change(id, (m) => {
      const gone = new Set([file, ...orphans]);
      m.addons = Object.fromEntries(
        Object.entries(m.addons || {})
          .filter(([, info]) => !gone.has(addonFile(info)))
          .map(([project, info]) => {
            const take = info && typeof info === 'object' ? (info.deps || []).filter((d) => handed.has(d)) : [];
            return [project, take.length ? { ...info, ownDeps: [...new Set([...(info.ownDeps || []), ...take])] } : info];
          }),
      );
    });
  }

  async searchAddons(id, query) {
    return search(await this.get(id), query);
  }

  async listAddons(id) {
    return listInstalled(this.dir(id), await this.get(id));
  }

  // flags: los valores nuevos, o una función que los calcula con lo guardado
  // ahora (para agregar algo a una lista sin perder lo que sumó otro).
  async setFlags(id, flags) {
    return this.change(id, (meta) => {
      Object.assign(meta, typeof flags === 'function' ? flags(meta) : flags);
    });
  }

  // Solo se llama cuando la persona acepta el EULA de Minecraft desde la app.
  async acceptEula(id) {
    const dir = this.dir(id);
    await fs.promises.writeFile(
      path.join(dir, 'eula.txt'),
      `# Aceptado desde Bloque el ${new Date().toISOString()} (https://aka.ms/MinecraftEULA)\neula=true\n`,
    );
    return this.setFlags(id, { eulaAccepted: true });
  }
}

module.exports = { detectLaunch, ServerStore, JAR_FILE, DEFAULT_PORT, MIN_RAM_MB, readProperties, setProperties, escapeProperty, readJson, writeJson, makeId };
