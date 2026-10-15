const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fetchJson } = require('./download');

// Los jugadores de Bedrock (con Floodgate) llevan un punto adelante del nombre.
const NAME_RE = /^\.?[A-Za-z0-9_]{1,16}$/;

// Roles simples, sin escribir comandos. "jugador" es el normal.
const ROLES = {
  admin: { label: 'Admin', text: 'Puede usar todos los comandos.' },
  constructor: { label: 'Constructor', text: 'Juega en modo creativo.' },
  jugador: { label: 'Jugador', text: 'Juega normal.' },
  visitante: { label: 'Visitante', text: 'Puede mirar y recorrer, pero no romper ni poner bloques.' },
};

function checkName(name) {
  const clean = String(name || '').trim();
  if (!NAME_RE.test(clean)) {
    throw new Error('El nombre tiene que ser el del juego: hasta 16 letras, números o guiones bajos.');
  }
  return clean;
}

function formatUuid(hex) {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Mismo identificador que calcula el server para una cuenta no premium.
function offlineUuid(name) {
  const bytes = crypto.createHash('md5').update(`OfflinePlayer:${name}`).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x30;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return formatUuid(bytes.toString('hex'));
}

async function premiumProfile(name) {
  try {
    const profile = await fetchJson(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(name)}`);
    return { uuid: formatUuid(profile.id), name: profile.name };
  } catch (err) {
    if (err.status === 404 || err.status === 204) {
      throw new Error(`"${name}" no es una cuenta premium de Minecraft. Revisá cómo se escribe.`);
    }
    throw new Error('No pude consultar a Mojang. Revisá tu conexión a internet.');
  }
}

async function readList(file) {
  try {
    const list = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

async function readProperty(file, key) {
  try {
    const text = await fs.promises.readFile(file, 'utf8');
    const match = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, 'm').exec(text);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

// Lista blanca del server. Con el server apagado se editan los archivos; con el
// server prendido se usan sus comandos, porque él tiene la lista en memoria y
// pisaría cualquier cambio hecho al archivo.
class Players {
  constructor(store, runner) {
    this.store = store;
    this.runner = runner;
  }

  running(id) {
    const state = this.runner.state();
    if (state.serverId !== id || !this.runner.proc) return false;
    if (state.status !== 'running') throw new Error('Esperá a que el server termine de prender o de apagarse.');
    return true;
  }

  // Junta a los de la lista blanca, los admins y los que están jugando ahora,
  // para poder manejar a cualquiera desde un solo lugar.
  async get(id) {
    const dir = this.store.dir(id);
    const [whitelist, ops, enabled] = await Promise.all([
      readList(path.join(dir, 'whitelist.json')),
      readList(path.join(dir, 'ops.json')),
      readProperty(path.join(dir, 'server.properties'), 'white-list'),
    ]);
    const state = this.runner.state();
    const online = state.serverId === id ? state.players : [];
    const people = new Map();
    const entry = (name) => {
      const key = name.toLowerCase();
      if (!people.has(key)) people.set(key, { name, listed: false, admin: false });
      return people.get(key);
    };
    for (const p of whitelist) entry(p.name).listed = true;
    for (const o of ops) entry(o.name).admin = true;
    for (const name of online) entry(name);
    const meta = await this.store.get(id);
    const roles = meta.roles || {};
    for (const [key, role] of Object.entries(roles)) if (people.has(key)) people.get(key).role = role;
    for (const person of people.values()) if (!person.role) person.role = person.admin ? 'admin' : 'jugador';
    return {
      whitelistOn: enabled === 'true',
      players: [...people.values()].sort((a, b) => a.name.localeCompare(b.name)),
      roles: ROLES,
    };
  }

  async identity(id, name) {
    const meta = await this.store.get(id);
    return meta.onlineMode ? premiumProfile(name) : { uuid: offlineUuid(name), name };
  }

  // Los admins (op) pueden usar todos los comandos del server.
  async setAdmin(id, rawName, on) {
    const name = checkName(rawName);
    if (this.running(id)) {
      this.runner.sendCommand(`${on ? 'op' : 'deop'} ${name}`);
      return this.afterCommand(id);
    }
    const file = path.join(this.store.dir(id), 'ops.json');
    const list = (await readList(file)).filter((p) => p.name.toLowerCase() !== name.toLowerCase());
    if (on) {
      const who = await this.identity(id, name);
      list.push({ uuid: who.uuid, name: who.name, level: 4, bypassesPlayerLimit: false });
    }
    await fs.promises.writeFile(file, JSON.stringify(list, null, 2));
    return this.get(id);
  }

  // Cambia el rol de un jugador: lo guarda (viaja con el server compartido) y,
  // si el server está prendido, lo aplica en el momento.
  async setRole(id, rawName, role) {
    const name = checkName(rawName);
    if (!ROLES[role]) throw new Error('Rol desconocido.');
    const meta = await this.store.get(id);
    const roles = { ...(meta.roles || {}) };
    if (role === 'jugador') delete roles[name.toLowerCase()];
    else roles[name.toLowerCase()] = role;
    await this.store.setFlags(id, { roles });
    if (this.running(id)) {
      const defaultMode = (await this.defaultGamemode(id)) || 'survival';
      for (const command of roleCommands(name, role, defaultMode)) this.runner.sendCommand(command);
      return this.afterCommand(id);
    }
    return this.setAdmin(id, name, role === 'admin');
  }

  async defaultGamemode(id) {
    const value = await readProperty(path.join(this.store.dir(id), 'server.properties'), 'gamemode');
    const modes = ['survival', 'creative', 'adventure', 'spectator'];
    return /^\d$/.test(value || '') ? modes[Number(value)] : value;
  }

  // Al entrar alguien con rol, se le pone el modo de juego que corresponde.
  async onJoin(id, name) {
    const meta = await this.store.get(id).catch(() => null);
    const role = meta && meta.roles && meta.roles[name.toLowerCase()];
    if (!role || !this.runner.proc) return;
    if (role === 'constructor') this.runner.sendCommand(`gamemode creative ${name}`, { echo: false });
    if (role === 'visitante') this.runner.sendCommand(`gamemode adventure ${name}`, { echo: false });
  }

  async afterCommand(id) {
    // El server tarda un instante en guardar la lista después del comando.
    await new Promise((resolve) => setTimeout(resolve, 600));
    return this.get(id);
  }

  async add(id, rawName) {
    const name = checkName(rawName);
    // Jugadores de Bedrock: los agrega Floodgate, con el server prendido.
    if (name.startsWith('.')) {
      if (!this.running(id)) throw new Error('Para agregar a un jugador de Bedrock, prendé el server primero.');
      this.runner.sendCommand(`fwhitelist add ${name.slice(1)}`);
      return this.afterCommand(id);
    }
    const entry = await this.identity(id, name);
    if (this.running(id)) {
      this.runner.sendCommand(`whitelist add ${entry.name}`);
      return this.afterCommand(id);
    }
    const file = path.join(this.store.dir(id), 'whitelist.json');
    const list = await readList(file);
    if (!list.some((p) => p.name.toLowerCase() === entry.name.toLowerCase())) list.push(entry);
    await fs.promises.writeFile(file, JSON.stringify(list, null, 2));
    return this.get(id);
  }

  async remove(id, rawName) {
    const name = checkName(rawName);
    if (this.running(id)) {
      this.runner.sendCommand(`whitelist remove ${name}`);
      return this.afterCommand(id);
    }
    const file = path.join(this.store.dir(id), 'whitelist.json');
    const list = (await readList(file)).filter((p) => p.name.toLowerCase() !== name.toLowerCase());
    await fs.promises.writeFile(file, JSON.stringify(list, null, 2));
    return this.get(id);
  }

  async setWhitelist(id, on) {
    if (this.running(id)) {
      this.runner.sendCommand(on ? 'whitelist on' : 'whitelist off');
      return this.afterCommand(id);
    }
    await this.store.setProps(id, { 'white-list': Boolean(on) });
    return this.get(id);
  }
}

function roleCommands(name, role, defaultMode) {
  if (role === 'admin') return [`op ${name}`];
  const mode = role === 'constructor' ? 'creative' : role === 'visitante' ? 'adventure' : defaultMode;
  return [`deop ${name}`, `gamemode ${mode} ${name}`];
}

module.exports = { Players, offlineUuid, ROLES };
