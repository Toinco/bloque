const fs = require('fs');
const path = require('path');
const { TARGETS } = require('./addons');
const { VOICE_PORT } = require('./tunnel');
const { isPaperLike } = require('./versions');
const { readProperties, setProperties } = require('./servers');

// Simple Voice Chat habla por UDP en un puerto aparte (24454). El túnel de
// Minecraft es TCP, así que la voz necesita su propio túnel y hay que decirle al
// plugin con qué dirección se llega desde afuera (voice_host). Además, cada
// jugador necesita el mod en su juego (lo instala "Preparar mi Minecraft").

async function installed(dir, meta) {
  const t = TARGETS[meta.type];
  if (!t || meta.type === 'velocity') return false;
  const names = await fs.promises.readdir(path.join(dir, t.dir)).catch(() => []);
  return names.some((n) => /^voicechat-.*\.jar$/i.test(n) && !/api/i.test(n));
}

function configFile(dir, meta) {
  return isPaperLike(meta) ? path.join(dir, 'plugins', 'voicechat', 'voicechat-server.properties') : path.join(dir, 'config', 'voicechat', 'voicechat-server.properties');
}

async function port(dir, meta) {
  const props = await readProperties(configFile(dir, meta));
  const n = Number(props.port);
  // -1 = el mismo puerto del juego.
  if (n === -1) return meta.port;
  return n > 0 && n < 65536 ? n : VOICE_PORT;
}

// Escribe la dirección pública de la voz. Con address vacío, el juego usa la
// misma dirección del server. Devuelve true si cambió.
async function setHost(dir, meta, address) {
  const file = configFile(dir, meta);
  const props = await readProperties(file);
  const next = address || '';
  if ((props.voice_host || '') === next) return false;
  // Una dirección que escribió la persona a mano no se borra.
  if (!next && !/playit|joinmc|ply\.gg|playit\.plus/i.test(props.voice_host || '')) return false;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await setProperties(file, { voice_host: next.replace(/:/g, '\\:') });
  return true;
}

module.exports = { installed, configFile, port, setHost };
