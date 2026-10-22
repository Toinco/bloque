const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { downloadFile } = require('./download');
const { resolveServerJar, SERVER_TYPES } = require('./versions');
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
  for (const base of ['libraries/net/neoforged/neoforge', 'libraries/net/minecraftforge/forge']) {
    let versions = [];
    try {
      versions = await fs.promises.readdir(path.join(dir, base));
    } catch {
      continue;
    }
    // Después de cambiar de versión puede haber más de una instalada: primero
    // la que se acaba de instalar.
    if (preferVersion) versions.sort((a, b) => Number(b.includes(preferVersion)) - Number(a.includes(preferVersion)));
    for (const version of versions) {
      const folder = `${base}/${version}`;
      if (fs.existsSync(path.join(dir, folder, 'unix_args.txt'))) {
        return { unixArgs: `${folder}/unix_args.txt`, winArgs: `${folder}/win_args.txt` };
      }
    }
  }
  const jars = (await fs.promises.readdir(dir)).filter(
    (f) => /^forge-.*\.jar$/i.test(f) && !/installer/i.test(f),
  );
  if (preferVersion) jars.sort((a, b) => Number(b.includes(preferVersion)) - Number(a.includes(preferVersion)));
  const jar = jars.find((f) => /universal/i.test(f) && (!preferVersion || f.includes(preferVersion))) || jars[0];
  if (jar) return { jar };
  return null;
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

async function writeJson(file, data) {
  const tmp = `${file}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2));
  await fs.promises.rename(tmp, file);
}

// Cambia solo las claves pedidas de un server.properties y deja el resto del
// archivo (comentarios y opciones que no conocemos) como estaba.
async function setProperties(file, changes) {
  let lines = [];
  try {
    lines = (await fs.promises.readFile(file, 'utf8')).split(/\r?\n/);
  } catch {
    // Todavía no existe: el server completa el resto de las opciones al arrancar.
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
  await fs.promises.writeFile(file, `${out.join('\n')}\n`);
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
    return servers.filter(Boolean).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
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

  async update(id, patch) {
    const meta = await this.get(id);
    const dir = this.dir(id);
    const props = {};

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

    if (Object.keys(props).length) await setProperties(path.join(dir, 'server.properties'), props);
    await writeJson(path.join(dir, META_FILE), meta);
    return meta;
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

    Object.assign(meta, {
      mcVersion,
      releaseTime: jar.releaseTime || null,
      javaMajor: jar.javaMajor,
      loaderVersion: jar.loaderVersion || null,
      launch,
      // El marcador de vida puede cambiar de formato entre versiones.
      healthApplied: null,
    });
    await writeJson(path.join(dir, META_FILE), meta);
    return { meta, disabled };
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
    const [file] = await installProject(this.dir(id), meta, project);
    meta.addons = { ...meta.addons, [project]: { file, title: title || null } };
    await writeJson(path.join(this.dir(id), META_FILE), meta);
    return meta;
  }

  async removeAddon(id, file) {
    const meta = await this.get(id);
    await removeFile(this.dir(id), meta, file);
    meta.addons = Object.fromEntries(Object.entries(meta.addons || {}).filter(([, info]) => addonFile(info) !== file));
    await writeJson(path.join(this.dir(id), META_FILE), meta);
    return meta;
  }

  async searchAddons(id, query) {
    return search(await this.get(id), query);
  }

  async listAddons(id) {
    return listInstalled(this.dir(id), await this.get(id));
  }

  async setFlags(id, flags) {
    const meta = await this.get(id);
    Object.assign(meta, flags);
    await writeJson(path.join(this.dir(id), META_FILE), meta);
    return meta;
  }

  // Solo se llama cuando la persona acepta el EULA de Minecraft desde la app.
  async acceptEula(id) {
    const meta = await this.get(id);
    const dir = this.dir(id);
    await fs.promises.writeFile(
      path.join(dir, 'eula.txt'),
      `# Aceptado desde Bloque el ${new Date().toISOString()} (https://aka.ms/MinecraftEULA)\neula=true\n`,
    );
    meta.eulaAccepted = true;
    await writeJson(path.join(dir, META_FILE), meta);
    return meta;
  }
}

module.exports = { ServerStore, JAR_FILE, DEFAULT_PORT, MIN_RAM_MB, readProperties, setProperties, escapeProperty, readJson, writeJson, makeId };
