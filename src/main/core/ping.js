const net = require('net');
const dns = require('dns');

// Cualquier versión real sirve para pedir el estado; esta es la de Minecraft 1.21.
const STATUS_PROTOCOL = 767;

function varInt(value) {
  const bytes = [];
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value) byte |= 0x80;
    bytes.push(byte);
  } while (value);
  return Buffer.from(bytes);
}

function packet(id, ...parts) {
  const body = Buffer.concat([varInt(id), ...parts]);
  return Buffer.concat([varInt(body.length), body]);
}

// Igual que el juego: si la dirección no trae puerto, busca el registro SRV
// _minecraft._tcp para saber a qué host y puerto conectarse.
async function resolveAddress(address) {
  const match = /^(.+?)(?::(\d+))?$/.exec(address.trim());
  const host = match[1];
  if (match[2]) return { host, port: Number(match[2]) };
  try {
    const records = await dns.promises.resolveSrv(`_minecraft._tcp.${host}`);
    if (records.length) return { host: records[0].name, port: records[0].port };
  } catch {
    // Sin SRV: puerto por defecto.
  }
  return { host, port: 25565 };
}

// Hace la misma consulta que la lista de servers del juego y devuelve cuánto
// tardó en responder. Sirve para comprobar que la dirección pública funciona.
async function pingServer(address, timeoutMs = 8000) {
  const { host, port } = await resolveAddress(address);
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let received = Buffer.alloc(0);
    let sentAt = 0;
    const fail = (message) => {
      socket.destroy();
      reject(new Error(message));
    };
    socket.setTimeout(timeoutMs, () => fail('No respondió a tiempo.'));
    socket.once('error', (err) => fail(err.code === 'ECONNREFUSED' ? 'Conexión rechazada.' : err.message));
    socket.once('connect', () => {
      const hostBytes = Buffer.from(host, 'utf8');
      const portBytes = Buffer.alloc(2);
      portBytes.writeUInt16BE(port);
      sentAt = Date.now();
      // Handshake y pedido de estado, en un solo envío y con un número de
      // protocolo real: el servidor de playit lee el handshake y corta la
      // conexión si no parece el de un cliente de Minecraft.
      const handshake = packet(0x00, varInt(STATUS_PROTOCOL), varInt(hostBytes.length), hostBytes, portBytes, varInt(1));
      socket.write(Buffer.concat([handshake, packet(0x00)]));
    });
    let motd = null;
    let statusMs = 0;
    socket.on('data', (chunk) => {
      if (motd !== null) {
        // Llegó el "pong": este tiempo ya no incluye el armado de la conexión,
        // así que se parece al ping que se ve dentro del juego.
        socket.destroy();
        resolve({ ms: Date.now() - sentAt, host, port, motd });
        return;
      }
      received = Buffer.concat([received, chunk]);
      const status = parseStatus(received);
      if (status === undefined) return;
      motd = status ? flattenText(status.description) : '';
      statusMs = Date.now() - sentAt;
      sentAt = Date.now();
      socket.write(packet(0x01, Buffer.alloc(8)));
    });
    socket.once('close', () => {
      // Algunos servers cierran después del estado sin contestar el "ping".
      if (motd !== null) resolve({ ms: statusMs, host, port, motd });
      else reject(new Error('El server cerró la conexión sin responder.'));
    });
  });
}

function readVarInt(buffer, offset) {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    if (offset + i >= buffer.length) return null;
    const byte = buffer[offset + i];
    value |= (byte & 0x7f) << (7 * i);
    if (!(byte & 0x80)) return { value, next: offset + i + 1 };
  }
  return null;
}

// undefined = todavía falta que llegue el resto; null = llegó pero no se entiende.
function parseStatus(buffer) {
  const length = readVarInt(buffer, 0);
  if (!length) return undefined;
  if (buffer.length < length.next + length.value) return undefined;
  const id = readVarInt(buffer, length.next);
  const size = id && readVarInt(buffer, id.next);
  if (!size) return null;
  try {
    return JSON.parse(buffer.toString('utf8', size.next, size.next + size.value));
  } catch {
    return null;
  }
}

// El "motd" puede venir como texto o como árbol de componentes de chat.
function flattenText(node) {
  if (node == null) return '';
  if (typeof node === 'string') return node.replace(/§./g, '');
  if (Array.isArray(node)) return node.map(flattenText).join('');
  return flattenText(node.text) + flattenText(node.extra);
}

module.exports = { pingServer };
