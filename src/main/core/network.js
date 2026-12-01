const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { ensureJava } = require('./java');
const { launchArgs, javaChoice, gcFlags, extraJavaArgs, log4jArgs, portIsFree } = require('./runner');
const { isPaperLike } = require('./versions');
const { addonFile, TARGETS } = require('./addons');

// Red de servers con Velocity: una sola dirección para entrar, y adentro se
// pasa de un server a otro (lobby, survival, creativo) con /server. Velocity
// es la "puerta"; los servers de la red corren a la vez en esta compu, cada uno
// en su propio puerto, y solo aceptan jugadores que vienen por la puerta.
//
// Sirven servers Paper, Purpur o Folia (y Fabric, con el mod FabricProxy-Lite
// que la app instala sola), desde la 1.13.

const FIRST_PORT = 25570;

function memberSupported(meta) {
  const modern = !meta.releaseTime || Date.parse(meta.releaseTime) >= Date.parse('2017-12-01');
  return modern && (isPaperLike(meta) || meta.type === 'fabric');
}

function alias(name) {
  const clean = String(name || '')
    .normalize('NFD')
    .replace(/[^\w-]/g, '')
    .toLowerCase()
    .slice(0, 20);
  return clean || 'server';
}

// ---------- YAML y TOML mínimos ----------

// Cambia claves dentro de un bloque de YAML ("proxies" → "velocity") sin tocar
// el resto. Si el bloque no existe, lo agrega al final.
function setYamlBlock(text, blockPath, values) {
  const lines = text ? text.split(/\r?\n/) : [];
  const stack = [];
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)([\w.-]+):\s*(.*)$/.exec(lines[i]);
    if (!m || lines[i].trim().startsWith('#')) continue;
    const depth = Math.floor(m[1].length / 2);
    if (start >= 0 && depth <= blockPath.length - 1) {
      end = i;
      break;
    }
    stack.length = depth;
    stack[depth] = m[2];
    if (start < 0 && depth === blockPath.length - 1 && blockPath.every((k, j) => stack[j] === k)) start = i;
  }
  const indent = '  '.repeat(blockPath.length);
  const fmt = (v) => (typeof v === 'string' ? `'${v.replace(/'/g, "''")}'` : String(v));
  if (start < 0) {
    const out = [...lines];
    while (out.length && out[out.length - 1] === '') out.pop();
    blockPath.forEach((k, j) => out.push(`${'  '.repeat(j)}${k}:`));
    for (const [k, v] of Object.entries(values)) out.push(`${indent}${k}: ${fmt(v)}`);
    return `${out.join('\n')}\n`;
  }
  const pending = new Map(Object.entries(values));
  for (let i = start + 1; i < end; i++) {
    const m = new RegExp(`^${indent}([\\w.-]+):`).exec(lines[i]);
    if (m && pending.has(m[1])) {
      lines[i] = `${indent}${m[1]}: ${fmt(pending.get(m[1]))}`;
      pending.delete(m[1]);
    }
  }
  const extra = [...pending].map(([k, v]) => `${indent}${k}: ${fmt(v)}`);
  lines.splice(start + 1, 0, ...extra);
  return lines.join('\n');
}

function setTomlKey(text, key, value) {
  const line = `${key} = ${typeof value === 'string' ? JSON.stringify(value) : String(value)}`;
  const re = new RegExp(`^${key.replace(/[.-]/g, '\\$&')}\\s*=.*$`, 'm');
  if (re.test(text)) return text.replace(re, line);
  // Las claves generales van antes de la primera sección.
  const firstSection = text.search(/^\[/m);
  return firstSection < 0 ? `${text}\n${line}\n` : `${text.slice(0, firstSection)}${line}\n${text.slice(firstSection)}`;
}

function replaceTomlSection(text, name, body) {
  const re = new RegExp(`^\\[${name.replace(/[.-]/g, '\\$&')}\\]\\s*$`, 'm');
  const match = re.exec(text);
  const block = `[${name}]\n${body}\n`;
  if (!match) return `${text.trimEnd()}\n\n${block}`;
  const after = text.slice(match.index + match[0].length);
  const next = after.search(/^\[[^\]]+\]\s*$/m);
  return `${text.slice(0, match.index)}${block}\n${next < 0 ? '' : after.slice(next)}`;
}

// ---------- Configuración ----------

function velocityToml(text, { port, onlineMode, members, defaultAlias }) {
  let out = text || '';
  out = setTomlKey(out, 'bind', `0.0.0.0:${port}`);
  out = setTomlKey(out, 'online-mode', Boolean(onlineMode));
  out = setTomlKey(out, 'force-key-authentication', Boolean(onlineMode));
  out = setTomlKey(out, 'player-info-forwarding-mode', 'modern');
  out = setTomlKey(out, 'forwarding-secret-file', 'forwarding.secret');
  const order = [defaultAlias, ...members.map((m) => m.alias).filter((a) => a !== defaultAlias)];
  const servers = members.map((m) => `${m.alias} = "127.0.0.1:${m.port}"`);
  servers.push(`try = [${order.map((a) => JSON.stringify(a)).join(', ')}]`);
  out = replaceTomlSection(out, 'servers', servers.join('\n'));
  out = replaceTomlSection(out, 'forced-hosts', '');
  return out;
}

// Deja un server listo para estar detrás de Velocity (o lo vuelve a la normalidad).
async function configureMember(store, meta, { port, secret, on }) {
  const dir = store.dir(meta.id);
  const released = meta.releaseTime ? Date.parse(meta.releaseTime) : Infinity;
  if (on) {
    await store.setProps(meta.id, { 'server-port': port, 'online-mode': false, 'server-ip': '127.0.0.1' });
  } else {
    await store.setProps(meta.id, { 'server-port': meta.port, 'online-mode': meta.onlineMode, 'server-ip': '' });
  }
  if (isPaperLike(meta)) {
    const values = { enabled: Boolean(on), 'online-mode': Boolean(on && meta.onlineMode !== false), secret: on ? secret : '' };
    if (released >= Date.parse('2022-06-07T00:00:00Z')) {
      const file = path.join(dir, 'config', 'paper-global.yml');
      const text = await fs.promises.readFile(file, 'utf8').catch(() => '');
      if (text || on) {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, setYamlBlock(text, ['proxies', 'velocity'], values));
      }
    } else {
      const file = path.join(dir, 'paper.yml');
      const text = await fs.promises.readFile(file, 'utf8').catch(() => '');
      if (text || on) await fs.promises.writeFile(file, setYamlBlock(text, ['settings', 'velocity-support'], values));
    }
  } else if (meta.type === 'fabric') {
    const modsDir = path.join(dir, 'mods');
    const offDir = path.join(dir, 'mods-desactivados');
    const info = meta.addons && meta.addons['fabricproxy-lite'];
    const file = addonFile(info);
    if (file) {
      // Con el mod puesto, solo se entra por Velocity: fuera de la red se desactiva.
      const [from, to] = on ? [offDir, modsDir] : [modsDir, offDir];
      if (fs.existsSync(path.join(from, file))) {
        await fs.promises.mkdir(to, { recursive: true });
        await fs.promises.rename(path.join(from, file), path.join(to, file));
      }
    }
    if (on) {
      await fs.promises.mkdir(path.join(dir, 'config'), { recursive: true });
      await fs.promises.writeFile(path.join(dir, 'config', 'FabricProxy-Lite.toml'), `hackOnlineMode = true\nhackEarlySend = false\nhackMessageChain = true\ndisconnectMessage = "Entrá por la dirección de la red."\nsecret = ${JSON.stringify(secret)}\n`);
    }
  }
}

// ---------- Servers de la red corriendo a la vez ----------

class BackendPool extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.procs = new Map();
  }

  state() {
    return [...this.procs.values()].map((p) => ({ id: p.id, name: p.name, port: p.port, status: p.status }));
  }

  async start(meta, port) {
    if (!(await portIsFree(port))) throw new Error(`El puerto ${port} está ocupado; no puedo prender ${meta.name}.`);
    const dir = this.store.dir(meta.id);
    const { major, gc } = javaChoice(meta);
    const java = await ensureJava(this.store.dataDir, major);
    const args = [`-Xms${Math.min(1024, meta.ramMb)}M`, `-Xmx${meta.ramMb}M`, ...gcFlags(major, gc), ...extraJavaArgs(meta), ...(await log4jArgs(meta, dir)), '-Dfile.encoding=UTF-8', ...launchArgs(meta)];
    const proc = spawn(java, args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
    proc.stdin.on('error', () => {});
    const entry = { id: meta.id, name: meta.name, port, status: 'starting', proc, lines: [] };
    this.procs.set(meta.id, entry);
    const onData = (chunk) => {
      const text = chunk.toString();
      entry.lines.push(...text.split(/\r?\n/).filter(Boolean));
      if (entry.lines.length > 400) entry.lines.splice(0, entry.lines.length - 400);
      if (entry.status === 'starting' && /Done \(\d/.test(text)) {
        entry.status = 'running';
        this.emit('state', this.state());
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', () => {});
    proc.on('close', () => {
      entry.status = entry.stopping ? 'stopped' : 'crashed';
      this.emit('state', this.state());
      if (!entry.stopping) this.emit('crash', { id: meta.id, name: meta.name, tail: entry.lines.slice(-5).join(' ') });
    });
    this.emit('state', this.state());
    return entry;
  }

  // Espera a que todos terminen de prender (o se caigan).
  async waitReady(timeoutMs = 4 * 60 * 1000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const list = [...this.procs.values()];
      const crashed = list.find((p) => p.status === 'crashed');
      if (crashed) throw new Error(`${crashed.name} no pudo prender: ${crashed.lines.slice(-3).join(' ')}`);
      if (list.every((p) => p.status === 'running')) return;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('Los servers de la red tardan demasiado en prender.');
  }

  command(id, text) {
    const entry = this.procs.get(id);
    if (entry && entry.proc && entry.status !== 'stopped') entry.proc.stdin.write(`${String(text).replace(/[\r\n]+/g, ' ')}\n`);
  }

  async stopAll() {
    const list = [...this.procs.values()];
    await Promise.all(
      list.map(
        (entry) =>
          new Promise((resolve) => {
            if (entry.status === 'stopped' || entry.status === 'crashed') return resolve();
            entry.stopping = true;
            const timer = setTimeout(() => entry.proc.kill(), 45000);
            entry.proc.once('close', () => {
              clearTimeout(timer);
              resolve();
            });
            entry.proc.stdin.write('stop\n');
          }),
      ),
    );
    this.procs.clear();
    this.emit('state', []);
  }
}

// Prende Velocity una vez sin jugadores para que arme su configuración.
async function firstRun(store, meta) {
  const dir = store.dir(meta.id);
  if (fs.existsSync(path.join(dir, 'velocity.toml'))) return;
  const java = await ensureJava(store.dataDir, meta.javaMajor);
  await new Promise((resolve, reject) => {
    const proc = spawn(java, ['-Xmx512M', '-jar', 'server.jar'], { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
    proc.stdin.on('error', () => {});
    let out = '';
    const timer = setTimeout(() => proc.kill(), 120000);
    const onData = (c) => {
      out += c;
      if (/Done \(/.test(out)) proc.stdin.write('end\n');
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', reject);
    proc.on('close', () => {
      clearTimeout(timer);
      if (fs.existsSync(path.join(dir, 'velocity.toml'))) resolve();
      else reject(new Error(`Velocity no armó su configuración: ${out.trim().split('\n').slice(-2).join(' ')}`));
    });
  });
}

function newSecret() {
  return crypto.randomBytes(18).toString('base64url');
}

// Arma la configuración de Velocity y le asigna un puerto a cada server.
async function writeConfig(store, meta) {
  const network = meta.network || { members: [] };
  const dir = store.dir(meta.id);
  const members = [];
  let port = FIRST_PORT;
  for (const m of network.members) {
    const memberMeta = await store.get(m.id).catch(() => null);
    if (!memberMeta) continue;
    // Dos servers con el mismo nombre necesitan un alias distinto cada uno ("try" es
    // una palabra de Velocity).
    const base = m.alias || alias(memberMeta.name);
    let own = base === 'try' ? 'try-1' : base;
    for (let n = 2; members.some((o) => o.alias === own); n++) own = `${base}-${n}`;
    members.push({ ...m, meta: memberMeta, alias: own, port: port++ });
  }
  if (!members.length) throw new Error('La red no tiene servers. Agregá al menos uno.');
  const defaultAlias = (members.find((m) => m.id === network.default) || members[0]).alias;
  const secret = network.secret || newSecret();
  await fs.promises.writeFile(path.join(dir, 'forwarding.secret'), secret);
  const text = await fs.promises.readFile(path.join(dir, 'velocity.toml'), 'utf8').catch(() => '');
  await fs.promises.writeFile(path.join(dir, 'velocity.toml'), velocityToml(text, { port: meta.port, onlineMode: meta.onlineMode, members, defaultAlias }));
  return { members, secret };
}

module.exports = { memberSupported, alias, BackendPool, configureMember, firstRun, writeConfig, newSecret, setYamlBlock, velocityToml, TARGETS };
