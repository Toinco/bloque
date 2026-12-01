const net = require('net');
const dgram = require('dgram');
const { EventEmitter } = require('events');

// "Server dormido": con el server apagado (y Bloque abierto), la app escucha en
// el puerto del server y contesta como si fuera Minecraft. En la lista de
// servers del juego aparece "Dormido: entrá para despertarlo"; cuando alguien
// intenta entrar, lo saca con un mensaje ("Prendiendo, volvé a entrar en un
// minuto") y avisa para que la app prenda el server de verdad.

function readVarInt(buf, pos) {
  let value = 0;
  let shift = 0;
  for (let i = 0; i < 5; i++) {
    if (pos >= buf.length) return null;
    const byte = buf[pos++];
    value |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) return { value, pos };
    shift += 7;
  }
  return null;
}

function varInt(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v) byte |= 0x80;
    out.push(byte);
  } while (v);
  return Buffer.from(out);
}

function mcString(text) {
  const bytes = Buffer.from(text, 'utf8');
  return Buffer.concat([varInt(bytes.length), bytes]);
}

function packet(id, ...parts) {
  const body = Buffer.concat([varInt(id), ...parts]);
  return Buffer.concat([varInt(body.length), body]);
}

// Lee un paquete completo del principio del buffer: { id, data, rest } o null.
function takePacket(buf) {
  const len = readVarInt(buf, 0);
  if (!len || len.value < 0 || buf.length < len.pos + len.value) return null;
  const body = buf.subarray(len.pos, len.pos + len.value);
  const id = readVarInt(body, 0);
  if (!id) return null;
  return { id: id.value, data: body.subarray(id.pos), rest: buf.subarray(len.pos + len.value) };
}

class Sleeper extends EventEmitter {
  // getStatus(): { motd, waking } — lo que muestra mientras duerme.
  constructor({ port, getStatus }) {
    super();
    this.port = port;
    this.getStatus = getStatus;
    this.server = null;
    this.sockets = new Set();
  }

  get listening() {
    return Boolean(this.server);
  }

  start() {
    if (this.server) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.handle(socket));
      server.once('error', (err) => {
        this.server = null;
        reject(err);
      });
      server.listen(this.port, '0.0.0.0', () => {
        this.server = server;
        resolve();
      });
    });
  }

  stop() {
    if (!this.server) return Promise.resolve();
    const server = this.server;
    this.server = null;
    // Un momento para que llegue el mensaje de despedida; después se corta, así una
    // conexión colgada no impide prender el server.
    const force = setTimeout(() => {
      for (const s of this.sockets) s.destroy();
    }, 1500);
    return new Promise((resolve) =>
      server.close(() => {
        clearTimeout(force);
        resolve();
      }),
    );
  }

  handle(socket) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    let buf = Buffer.alloc(0);
    let state = 0;
    let protocol = 0;
    socket.setTimeout(10000, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 65536) return socket.destroy();
      // Ping de las versiones viejas (antes de la 1.7).
      if (state === 0 && buf[0] === 0xfe) {
        const status = this.getStatus();
        const text = ['§1', '0', 'Bloque', status.motd.replace(/§./g, ''), '0', '1'].join('\0');
        const encoded = Buffer.from(text, 'utf16le').swap16();
        const head = Buffer.alloc(3);
        head[0] = 0xff;
        head.writeUInt16BE(text.length, 1);
        socket.end(Buffer.concat([head, encoded]));
        return;
      }
      for (;;) {
        const p = takePacket(buf);
        if (!p) break;
        buf = p.rest;
        if (state === 0 && p.id === 0) {
          const proto = readVarInt(p.data, 0);
          protocol = proto ? proto.value : 0;
          const addrLen = proto && readVarInt(p.data, proto.pos);
          if (!addrLen) return socket.destroy();
          const next = readVarInt(p.data, addrLen.pos + addrLen.value + 2);
          state = next ? next.value : 0;
          continue;
        }
        if (state === 1 && p.id === 0) {
          const status = this.getStatus();
          const body = {
            version: { name: 'Bloque', protocol },
            players: { max: 0, online: 0 },
            description: { text: status.motd },
          };
          socket.write(packet(0, mcString(JSON.stringify(body))));
          continue;
        }
        if (state === 1 && p.id === 1) {
          socket.end(packet(1, p.data));
          return;
        }
        if ((state === 2 || state === 3) && p.id === 0) {
          // Intento de entrar: se saca al jugador y se prende el server.
          const name = (() => {
            const len = readVarInt(p.data, 0);
            return len ? p.data.subarray(len.pos, len.pos + len.value).toString('utf8') : '';
          })();
          const status = this.getStatus();
          const text = status.waking
            ? 'El server se está prendiendo. Volvé a entrar en un minuto.'
            : 'Despertando el server… Volvé a entrar en un minuto.';
          socket.end(packet(0, mcString(JSON.stringify({ text, color: 'gold' }))));
          if (/^[A-Za-z0-9_.]{1,17}$/.test(name)) this.emit('wake', name);
          else this.emit('wake', null);
          return;
        }
        return socket.destroy();
      }
    });
  }
}

// Paquete mágico de Wake-on-LAN: despierta una compu dormida de la misma red.
function wakeOnLan(mac) {
  const clean = String(mac || '').replace(/[^0-9a-f]/gi, '');
  if (clean.length !== 12) return Promise.reject(new Error('Dirección MAC inválida.'));
  const macBytes = Buffer.from(clean, 'hex');
  const payload = Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => macBytes)]);
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', (err) => {
      socket.close();
      reject(err);
    });
    socket.bind(() => {
      socket.setBroadcast(true);
      let sent = 0;
      for (const port of [9, 7]) {
        socket.send(payload, port, '255.255.255.255', () => {
          sent++;
          if (sent === 2) {
            socket.close();
            resolve();
          }
        });
      }
    });
  });
}

module.exports = { Sleeper, wakeOnLan };
