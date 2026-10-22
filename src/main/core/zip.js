const fs = require('fs');
const zlib = require('zlib');

// Lector mínimo de .zip (y .jar, que son zips): lista los archivos y saca los
// que se pidan. Sirve para leer la descripción de cada mod sin descomprimir
// todo el archivo.

function findEnd(buf) {
  // El "fin del directorio central" está en los últimos 64 KB.
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

function entries(buf) {
  const end = findEnd(buf);
  if (end < 0) throw new Error('No es un archivo .zip válido.');
  const count = buf.readUInt16LE(end + 10);
  let pos = buf.readUInt32LE(end + 16);
  const list = [];
  for (let i = 0; i < count && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const size = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
    list.push({ name, method, compressedSize, size, localOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return list;
}

function extract(buf, entry) {
  const p = entry.localOffset;
  if (buf.readUInt32LE(p) !== 0x04034b50) throw new Error('Zip dañado.');
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const start = p + 30 + nameLen + extraLen;
  const data = buf.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return Buffer.from(data);
  if (entry.method === 8) return zlib.inflateRawSync(data);
  throw new Error('Compresión de zip no soportada.');
}

class ZipFile {
  constructor(buf) {
    this.buf = buf;
    this.list = entries(buf);
    this.byName = new Map(this.list.map((e) => [e.name, e]));
  }

  static async open(file) {
    return new ZipFile(await fs.promises.readFile(file));
  }

  has(name) {
    return this.byName.has(name);
  }

  read(name) {
    const entry = this.byName.get(name);
    return entry ? extract(this.buf, entry) : null;
  }

  text(name) {
    const data = this.read(name);
    return data ? data.toString('utf8') : null;
  }

  names() {
    return this.list.map((e) => e.name);
  }
}

module.exports = { ZipFile };
