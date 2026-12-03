const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { EventEmitter } = require('events');

// Fotos al instante: Google Drive o Dropbox pueden tardar minutos en pasar un
// archivo. Mientras tanto, una copia liviana viaja por ntfy.sh (gratis, sin
// cuenta) a los Bloque abiertos de los amigos. Va cifrada de punta a punta con
// una clave que sale del identificador del server compartido: ntfy.sh no puede
// ver la foto, y se borra de ahí sola a las pocas horas.

const BASE = 'https://ntfy.sh';
const MAX_BYTES = 8 * 1024 * 1024;
const RETRY_MS = 10000;

const derive = (label, id) => crypto.createHash('sha256').update(`bloque-fotos:${label}:${id}`).digest();

function channel(sharedId) {
  return { topic: `bloque-f-${derive('tema', sharedId).toString('hex').slice(0, 32)}`, key: derive('clave', sharedId) };
}

// [12 iv][16 firma][cifrado de: largo del encabezado (4) + encabezado JSON + JPEG]
function seal(key, header, jpeg) {
  const head = Buffer.from(JSON.stringify(header), 'utf8');
  const size = Buffer.alloc(4);
  size.writeUInt32BE(head.length);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(Buffer.concat([size, head, jpeg])), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function open(key, data) {
  if (data.length < 40) throw new Error('Foto incompleta.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  const plain = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
  const size = plain.readUInt32BE(0);
  const header = JSON.parse(plain.subarray(4, 4 + size).toString('utf8'));
  const jpeg = plain.subarray(4 + size);
  if (!/^[\w.-]{1,120}$/.test(header.name || '') || header.name.startsWith('.')) throw new Error('Nombre inválido.');
  const hide = header.hide === true;
  if (!hide && (jpeg[0] !== 0xff || jpeg[1] !== 0xd8)) throw new Error('No es una foto.');
  return { header: { ...(hide ? { hide } : {}), name: header.name, by: String(header.by || '').slice(0, 60), machineId: String(header.machineId || ''), at: header.at }, jpeg };
}

// Cada pedido usa su propia conexión (agent: false). Con fetch, la subida de una
// foto puede compartir conexión con la escucha, que no termina nunca, y colgarse.
function request(url, { method = 'GET', headers = {}, body, signal, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.request(url, { method, agent: false, signal, headers: { ...headers, ...(body ? { 'Content-Length': body.length } : {}) } }, resolve);
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('ntfy no respondió a tiempo.')));
    req.on('error', reject);
    req.end(body);
  });
}

async function readAll(res, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > max) throw new Error('La foto es demasiado grande.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Avisa que se retiró una foto (se hizo privada), para que borren la copia. Los
// Bloque viejos lo ignoran: no trae una foto.
const recall = (sharedId, header) => send(sharedId, { ...header, hide: true }, Buffer.alloc(0));

async function send(sharedId, header, jpeg) {
  const { topic, key } = channel(sharedId);
  const res = await request(`${BASE}/${topic}`, { method: 'PUT', headers: { Filename: 'foto.bin' }, body: seal(key, header, jpeg), timeoutMs: 60000 });
  res.resume();
  if (res.statusCode !== 200) throw new Error(res.statusCode === 429 || res.statusCode === 413 ? 'Ya se mandaron muchas fotos hoy: esta llega por la carpeta compartida.' : `ntfy respondió ${res.statusCode}`);
}

// Escucha las fotos de un server compartido. Emite 'photo' { header, jpeg }
// (con header.hide, es un aviso de que se retiró).
class PhotoListener extends EventEmitter {
  constructor(sharedId, { base = BASE } = {}) {
    super();
    this.sharedId = sharedId;
    this.base = base;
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
    // Al abrir Bloque también llegan las de las últimas dos horas.
    let since = '2h';
    while (!this.stopped) {
      this.controller = new AbortController();
      // ntfy manda una señal cada 45 s: sin nada por 2 minutos, la conexión murió.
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
            await this.receive(event, key).catch(() => {});
          }
        }
      } catch {
        // Corte de conexión: se vuelve a intentar.
      }
      clearTimeout(alive);
      if (!this.stopped) await new Promise((r) => setTimeout(r, RETRY_MS));
    }
  }

  async receive(event, key) {
    const file = event.attachment;
    // Solo se baja lo que está en el mismo ntfy, y de tamaño razonable.
    if (!file || !String(file.url).startsWith(`${this.base}/file/`) || file.size > MAX_BYTES) return;
    const res = await request(file.url, { timeoutMs: 60000 });
    if (res.statusCode !== 200) {
      res.resume();
      return;
    }
    this.emit('photo', open(key, await readAll(res, MAX_BYTES)));
  }

  stop() {
    this.stopped = true;
    if (this.controller) this.controller.abort();
  }
}

module.exports = { channel, seal, open, send, recall, request, PhotoListener };
