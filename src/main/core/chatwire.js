const crypto = require('crypto');
const { EventEmitter } = require('events');
const { request } = require('./photowire');

// Chat entre los Bloque del grupo. El chat del juego solo se puede escribir
// desde la compu que tiene el server prendido; las demás le mandan los mensajes
// por acá (ntfy.sh, gratis y sin cuenta) y esa compu los pone en el juego y les
// devuelve el chat. Va cifrado con una clave que sale del identificador del
// server compartido: ntfy.sh no puede leerlo.
//
// Mensajes (ya descifrados):
//  { t: 'say', id, from, name, text, at }  una compu cualquiera → la que lo tiene prendido
//  { t: 'log', from, entries: [...] }       la que lo tiene prendido → todas

const BASE = 'https://ntfy.sh';
const RETRY_MS = 10000;
const MAX_TEXT = 240;
const MAX_NAME = 40;
const MAX_ENTRIES = 40;

const derive = (label, id) => crypto.createHash('sha256').update(`bloque-chat:${label}:${id}`).digest();

function channel(sharedId) {
  return { topic: `bloque-c-${derive('tema', sharedId).toString('hex').slice(0, 32)}`, key: derive('clave', sharedId) };
}

function seal(key, data) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

function unseal(key, text) {
  const data = Buffer.from(String(text || ''), 'base64');
  if (data.length < 29) throw new Error('Mensaje incompleto.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8'));
}

const str = (value, max) => String(value == null ? '' : value).replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
const validDate = (value) => (Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : new Date().toISOString());

function cleanEntry(e) {
  if (!e || typeof e !== 'object') return null;
  const at = validDate(e.at);
  if (e.system === 'join' || e.system === 'leave') {
    const name = str(e.name, MAX_NAME);
    return name ? { system: e.system, name, at } : null;
  }
  const text = str(e.text, MAX_TEXT);
  if (!text) return null;
  const sayId = str(e.sayId, 80);
  return { name: e.name == null ? null : str(e.name, MAX_NAME) || null, text, at, ...(e.fromApp ? { fromApp: true } : {}), ...(sayId ? { sayId } : {}) };
}

// Lo que llega de afuera se revisa campo por campo: nunca pasa algo raro a la
// ventana ni al comando del juego.
function clean(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const from = str(msg.from, 80);
  if (!from) return null;
  if (msg.t === 'say') {
    const name = str(msg.name, MAX_NAME);
    const text = str(msg.text, MAX_TEXT);
    const id = str(msg.id, 80);
    if (!name || !text || !id) return null;
    return { t: 'say', id, from, name, text, at: validDate(msg.at) };
  }
  if (msg.t === 'log' && Array.isArray(msg.entries)) {
    const entries = msg.entries.slice(0, MAX_ENTRIES).map(cleanEntry).filter(Boolean);
    return entries.length ? { t: 'log', from, entries } : null;
  }
  return null;
}

async function send(sharedId, msg, { base = BASE } = {}) {
  const { topic, key } = channel(sharedId);
  const res = await request(`${base}/${topic}`, { method: 'POST', body: Buffer.from(seal(key, msg), 'utf8'), timeoutMs: 15000 });
  res.resume();
  if (res.statusCode === 429) throw new Error('Hoy ya se mandaron demasiados mensajes por Bloque. Escribí desde el juego.');
  if (res.statusCode !== 200) throw new Error(`No se pudo mandar el mensaje (ntfy respondió ${res.statusCode}).`);
}

// Escucha el chat de un server compartido. Emite 'message' con lo ya revisado,
// más { old: true } si es de antes de empezar a escuchar.
class ChatListener extends EventEmitter {
  constructor(sharedId, { base = BASE, history = '30m' } = {}) {
    super();
    this.sharedId = sharedId;
    this.base = base;
    this.history = history;
    this.stopped = true;
    this.controller = null;
    this.seen = new Set();
  }

  start() {
    this.stopped = false;
    this.loop().catch(() => {});
  }

  async loop() {
    const { topic, key } = channel(this.sharedId);
    let since = this.history;
    const startedAt = Date.now();
    while (!this.stopped) {
      this.controller = new AbortController();
      let alive = setTimeout(() => this.controller.abort(), 120000);
      try {
        const res = await request(`${this.base}/${topic}/json?since=${since}`, { signal: this.controller.signal });
        const decoder = new TextDecoder();
        let buffer = '';
        for await (const chunk of res) {
          clearTimeout(alive);
          alive = setTimeout(() => this.controller.abort(), 120000);
          buffer += decoder.decode(chunk, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) {
            let event;
            try {
              event = JSON.parse(line);
            } catch {
              continue;
            }
            if (event.event !== 'message' || this.seen.has(event.id)) continue;
            since = event.id;
            this.seen.add(event.id);
            if (this.seen.size > 2000) this.seen = new Set([...this.seen].slice(-1000));
            let msg = null;
            try {
              msg = clean(unseal(key, event.message));
            } catch {
              // Otra clave o mensaje roto: se ignora.
            }
            if (msg) this.emit('message', { ...msg, old: event.time * 1000 < startedAt - 5000 });
          }
        }
      } catch {
        // Corte de conexión: se vuelve a intentar.
      }
      clearTimeout(alive);
      if (!this.stopped) await new Promise((r) => setTimeout(r, RETRY_MS));
    }
  }

  stop() {
    this.stopped = true;
    if (this.controller) this.controller.abort();
  }
}

module.exports = { channel, seal, unseal, clean, send, ChatListener };
