const fs = require('fs');
const path = require('path');
const { isPaperLike } = require('./versions');
const { ChatFilter, pluginLines } = require('./chatfilter');

// Moderación simple: avisar, silenciar, echar y banear por un rato, con
// historial. Silenciar y tapar palabras adentro del juego necesitan el plugin
// BloqueChat (viene con la app), que solo anda en Paper, Purpur y Folia. En los
// demás tipos, la app avisa o echa al que escribe una palabra prohibida.

const MAX_LOG = 300;
const PLUGIN_FILE = 'BloqueChat.jar';

function pluginSupported(meta) {
  return isPaperLike(meta) && (!meta.releaseTime || Date.parse(meta.releaseTime) >= Date.parse('2017-12-01'));
}

function state(meta) {
  const mod = meta.moderation || {};
  return { log: mod.log || [], mutes: mod.mutes || {}, bans: mod.bans || {} };
}

function cleanName(name) {
  const n = String(name || '').trim();
  if (!/^\.?[A-Za-z0-9_]{1,16}$/.test(n)) throw new Error('Nombre de jugador inválido.');
  return n;
}

// Copia el plugin al server (si hace falta) y le escribe la configuración.
async function syncPlugin(serverDir, meta, binDir) {
  if (!pluginSupported(meta)) return { installed: false };
  const filter = new ChatFilter(meta);
  const mod = state(meta);
  const now = Date.now();
  const activeMutes = Object.entries(mod.mutes).filter(([, until]) => until > now);
  const needed = filter.on || activeMutes.length;
  const pluginsDir = path.join(serverDir, 'plugins');
  const target = path.join(pluginsDir, PLUGIN_FILE);
  let installed = false;
  if (needed) {
    const wanted = await fs.promises.readFile(path.join(binDir, 'plugins', PLUGIN_FILE)).catch(() => null);
    const have = await fs.promises.readFile(target).catch(() => null);
    if (!wanted && !have) throw new Error('Falta el plugin BloqueChat en esta instalación de Bloque.');
    // También se actualiza si esta versión de Bloque trae uno más nuevo.
    if (wanted && !(have && have.equals(wanted))) {
      await fs.promises.mkdir(pluginsDir, { recursive: true });
      await fs.promises.writeFile(target, wanted);
      installed = true;
    }
  }
  if (!fs.existsSync(target)) return { installed: false };
  const dataDir = path.join(pluginsDir, 'BloqueChat');
  await fs.promises.mkdir(dataDir, { recursive: true });
  await fs.promises.writeFile(path.join(dataDir, 'filtro.txt'), `${filter.on ? 'on' : 'off'}\n${pluginLines(filter.list).join('\n')}\n`);
  await fs.promises.writeFile(path.join(dataDir, 'silenciados.txt'), activeMutes.map(([name, until]) => `${name}\t${until}`).join('\n') + (activeMutes.length ? '\n' : ''));
  return { installed, present: true };
}

function pluginPresent(serverDir) {
  return fs.existsSync(path.join(serverDir, 'plugins', PLUGIN_FILE));
}

// Agrega una entrada al historial y devuelve la moderación nueva.
function withLog(meta, entry) {
  const mod = state(meta);
  const log = [{ at: new Date().toISOString(), ...entry }, ...mod.log].slice(0, MAX_LOG);
  return { ...mod, log };
}

function mute(meta, name, minutes, by, reason) {
  const n = cleanName(name);
  const until = Date.now() + Math.max(1, Number(minutes) || 10) * 60000;
  const mod = withLog(meta, { type: 'mute', player: n, minutes: Number(minutes) || 10, by, reason: reason || '' });
  mod.mutes = { ...mod.mutes, [n.toLowerCase()]: until };
  return mod;
}

function unmute(meta, name, by) {
  const n = cleanName(name);
  const mod = withLog(meta, { type: 'unmute', player: n, by });
  mod.mutes = { ...mod.mutes };
  delete mod.mutes[n.toLowerCase()];
  return mod;
}

function tempBan(meta, name, minutes, by, reason) {
  const n = cleanName(name);
  const mod = withLog(meta, { type: 'ban', player: n, minutes: Number(minutes) || 60, by, reason: reason || '' });
  mod.bans = { ...mod.bans, [n.toLowerCase()]: { name: n, until: Date.now() + Math.max(1, Number(minutes) || 60) * 60000 } };
  return mod;
}

function unban(meta, name, by) {
  const n = cleanName(name);
  const mod = withLog(meta, { type: 'unban', player: n, by });
  mod.bans = { ...mod.bans };
  delete mod.bans[n.toLowerCase()];
  return mod;
}

// Baneos que ya vencieron (para sacarlos) y la moderación sin ellos.
function expiredBans(meta) {
  const mod = state(meta);
  const now = Date.now();
  const expired = Object.values(mod.bans).filter((b) => b && b.until <= now);
  if (!expired.length) return { expired: [], moderation: null };
  const bans = Object.fromEntries(Object.entries(mod.bans).filter(([, b]) => b && b.until > now));
  return { expired: expired.map((b) => b.name), moderation: { ...mod, bans } };
}

// Con el server apagado, el baneo vencido se saca del archivo del server.
async function pardonInFile(serverDir, names) {
  const file = path.join(serverDir, 'banned-players.json');
  try {
    const list = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    const lower = new Set(names.map((n) => n.toLowerCase()));
    await fs.promises.writeFile(file, JSON.stringify(list.filter((e) => !lower.has(String(e.name).toLowerCase())), null, 2));
  } catch {
    // Sin archivo: no hay nada que sacar.
  }
}

// Mensaje en rojo para un jugador (aviso).
function warnCommands(meta, name, reason) {
  const n = cleanName(name);
  const modern = !meta.releaseTime || Date.parse(meta.releaseTime) >= Date.parse('2014-09-02');
  const text = `Aviso de los admins: ${reason || 'cuidá cómo te portás en el server.'}`;
  if (!modern) return [`tell ${n} ${text}`];
  return [`tellraw ${n} ${JSON.stringify({ text: `⚠ ${text}`, color: 'red', bold: true })}`, `title ${n} title ${JSON.stringify({ text: '⚠ Aviso', color: 'red' })}`];
}

module.exports = { pluginSupported, pluginPresent, syncPlugin, state, mute, unmute, tempBan, unban, expiredBans, pardonInFile, warnCommands, withLog, cleanName };
