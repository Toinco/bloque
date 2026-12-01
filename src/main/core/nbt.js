const fs = require('fs');
const zlib = require('zlib');

// Lectura y escritura del formato NBT, el que usa Minecraft para guardar el
// mundo (level.dat, los jugadores y cada chunk de las regiones).
//
// Los compuestos se leen como objetos comunes. Para poder volver a escribirlos
// igual, cada valor guarda su tipo en un mapa aparte (TYPES), así un número
// sigue siendo un "short" o un "int" según lo que era.

const TAG = { END: 0, BYTE: 1, SHORT: 2, INT: 3, LONG: 4, FLOAT: 5, DOUBLE: 6, BYTE_ARRAY: 7, STRING: 8, LIST: 9, COMPOUND: 10, INT_ARRAY: 11, LONG_ARRAY: 12 };

// Tipo de cada clave de un compuesto (y tipo de los elementos de cada lista).
const TYPES = Symbol('tipos');
const LIST_TYPE = Symbol('tipoLista');

// Java usa "UTF-8 modificado": los emojis van en dos partes de tres bytes, y el
// carácter cero, en dos. Escribirlos como UTF-8 común deja el archivo ilegible.
function readJavaText(buf) {
  if (!buf.includes(0xed) && !buf.includes(0xc0)) return buf.toString('utf8');
  let out = '';
  for (let i = 0; i < buf.length; ) {
    const a = buf[i];
    if (a < 0x80) {
      out += String.fromCharCode(a);
      i += 1;
    } else if ((a & 0xe0) === 0xc0) {
      out += String.fromCharCode(((a & 0x1f) << 6) | (buf[i + 1] & 0x3f));
      i += 2;
    } else {
      out += String.fromCharCode(((a & 0x0f) << 12) | ((buf[i + 1] & 0x3f) << 6) | (buf[i + 2] & 0x3f));
      i += 3;
    }
  }
  return out;
}

function writeJavaText(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c && c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return Buffer.from(out);
}

class Reader {
  constructor(buffer) {
    this.buf = buffer;
    this.pos = 0;
  }

  byte() {
    return this.buf.readInt8(this.pos++);
  }

  ubyte() {
    return this.buf[this.pos++];
  }

  short() {
    const v = this.buf.readInt16BE(this.pos);
    this.pos += 2;
    return v;
  }

  int() {
    const v = this.buf.readInt32BE(this.pos);
    this.pos += 4;
    return v;
  }

  long() {
    const v = this.buf.readBigInt64BE(this.pos);
    this.pos += 8;
    return v;
  }

  float() {
    const v = this.buf.readFloatBE(this.pos);
    this.pos += 4;
    return v;
  }

  double() {
    const v = this.buf.readDoubleBE(this.pos);
    this.pos += 8;
    return v;
  }

  string() {
    const len = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    const v = readJavaText(this.buf.subarray(this.pos, this.pos + len));
    this.pos += len;
    return v;
  }

  payload(type) {
    switch (type) {
      case TAG.BYTE:
        return this.byte();
      case TAG.SHORT:
        return this.short();
      case TAG.INT:
        return this.int();
      case TAG.LONG:
        return this.long();
      case TAG.FLOAT:
        return this.float();
      case TAG.DOUBLE:
        return this.double();
      case TAG.BYTE_ARRAY: {
        const len = this.int();
        const v = Buffer.from(this.buf.subarray(this.pos, this.pos + len));
        this.pos += len;
        return v;
      }
      case TAG.STRING:
        return this.string();
      case TAG.LIST: {
        const itemType = this.ubyte();
        const len = this.int();
        const list = [];
        for (let i = 0; i < len; i++) list.push(this.payload(itemType));
        list[LIST_TYPE] = itemType;
        return list;
      }
      case TAG.COMPOUND: {
        const obj = {};
        const types = {};
        for (;;) {
          const t = this.ubyte();
          if (t === TAG.END) break;
          const name = this.string();
          obj[name] = this.payload(t);
          types[name] = t;
        }
        Object.defineProperty(obj, TYPES, { value: types, enumerable: false, writable: true });
        return obj;
      }
      case TAG.INT_ARRAY: {
        const len = this.int();
        const v = new Int32Array(len);
        for (let i = 0; i < len; i++) v[i] = this.int();
        return v;
      }
      case TAG.LONG_ARRAY: {
        const len = this.int();
        const v = new BigInt64Array(len);
        for (let i = 0; i < len; i++) v[i] = this.long();
        return v;
      }
      default:
        throw new Error(`Tipo de NBT desconocido: ${type}`);
    }
  }
}

// Lee un NBT sin comprimir. Devuelve el compuesto raíz.
function parse(buffer) {
  const r = new Reader(buffer);
  const type = r.ubyte();
  if (type !== TAG.COMPOUND) throw new Error('El archivo no es NBT.');
  r.string();
  return r.payload(TAG.COMPOUND);
}

// Lee un NBT comprimido con gzip o zlib (o sin comprimir).
function parseAny(buffer) {
  if (buffer[0] === 0x1f && buffer[1] === 0x8b) return parse(zlib.gunzipSync(buffer));
  if (buffer[0] === 0x78) return parse(zlib.inflateSync(buffer));
  return parse(buffer);
}

async function readFile(file) {
  return parseAny(await fs.promises.readFile(file));
}

// ---------- Escritura ----------

function guessType(value) {
  if (typeof value === 'string') return TAG.STRING;
  if (typeof value === 'bigint') return TAG.LONG;
  if (typeof value === 'number') return Number.isInteger(value) ? TAG.INT : TAG.DOUBLE;
  if (typeof value === 'boolean') return TAG.BYTE;
  if (Buffer.isBuffer(value)) return TAG.BYTE_ARRAY;
  if (value instanceof Int32Array) return TAG.INT_ARRAY;
  if (value instanceof BigInt64Array) return TAG.LONG_ARRAY;
  if (Array.isArray(value)) return TAG.LIST;
  return TAG.COMPOUND;
}

class Writer {
  constructor() {
    this.chunks = [];
  }

  push(buf) {
    this.chunks.push(buf);
  }

  num(type, value) {
    const sizes = { [TAG.BYTE]: 1, [TAG.SHORT]: 2, [TAG.INT]: 4, [TAG.LONG]: 8, [TAG.FLOAT]: 4, [TAG.DOUBLE]: 8 };
    const b = Buffer.alloc(sizes[type]);
    if (type === TAG.BYTE) b.writeInt8(Number(value) | 0);
    if (type === TAG.SHORT) b.writeInt16BE(Number(value) | 0);
    if (type === TAG.INT) b.writeInt32BE(Number(value) | 0);
    if (type === TAG.LONG) b.writeBigInt64BE(BigInt(value));
    if (type === TAG.FLOAT) b.writeFloatBE(Number(value));
    if (type === TAG.DOUBLE) b.writeDoubleBE(Number(value));
    this.push(b);
  }

  string(text) {
    const bytes = writeJavaText(String(text));
    const len = Buffer.alloc(2);
    len.writeUInt16BE(bytes.length);
    this.push(len);
    this.push(bytes);
  }

  payload(type, value) {
    switch (type) {
      case TAG.BYTE:
        return this.num(type, value === true ? 1 : value === false ? 0 : value);
      case TAG.SHORT:
      case TAG.INT:
      case TAG.LONG:
      case TAG.FLOAT:
      case TAG.DOUBLE:
        return this.num(type, value);
      case TAG.BYTE_ARRAY:
        this.num(TAG.INT, value.length);
        return this.push(Buffer.from(value));
      case TAG.STRING:
        return this.string(value);
      case TAG.LIST: {
        const itemType = value[LIST_TYPE] !== undefined ? value[LIST_TYPE] : value.length ? guessType(value[0]) : TAG.END;
        this.push(Buffer.from([itemType]));
        this.num(TAG.INT, value.length);
        for (const item of value) this.payload(itemType, item);
        return undefined;
      }
      case TAG.COMPOUND: {
        const types = value[TYPES] || {};
        for (const [name, item] of Object.entries(value)) {
          if (item === undefined) continue;
          const t = types[name] !== undefined ? types[name] : guessType(item);
          this.push(Buffer.from([t]));
          this.string(name);
          this.payload(t, item);
        }
        return this.push(Buffer.from([TAG.END]));
      }
      case TAG.INT_ARRAY:
        this.num(TAG.INT, value.length);
        for (const v of value) this.num(TAG.INT, v);
        return undefined;
      case TAG.LONG_ARRAY:
        this.num(TAG.INT, value.length);
        for (const v of value) this.num(TAG.LONG, v);
        return undefined;
      default:
        throw new Error(`Tipo de NBT desconocido: ${type}`);
    }
  }
}

function serialize(root, name = '') {
  const w = new Writer();
  w.push(Buffer.from([TAG.COMPOUND]));
  w.string(name);
  w.payload(TAG.COMPOUND, root);
  return Buffer.concat(w.chunks);
}

// level.dat y los datos de jugadores van con gzip.
async function writeGzipFile(file, root) {
  const tmp = `${file}.tmp`;
  await fs.promises.writeFile(tmp, zlib.gzipSync(serialize(root)));
  await fs.promises.rename(tmp, file);
}

// Saca una clave de un compuesto respetando los tipos del resto.
function removeKey(compound, key) {
  if (!compound || !(key in compound)) return false;
  delete compound[key];
  if (compound[TYPES]) delete compound[TYPES][key];
  return true;
}

const toNumber = (v) => (typeof v === 'bigint' ? Number(v) : v);

module.exports = { writeJavaText, TAG, parse, parseAny, readFile, serialize, writeGzipFile, removeKey, toNumber, TYPES, LIST_TYPE };
