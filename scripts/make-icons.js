// Dibuja el ícono de Bloque (un bloque de pasto en pixel art, visto en
// perspectiva) y los íconos de la barra de menú, sin programas de diseño.
//
// Uso: node scripts/make-icons.js
// Genera build/icon.png, build/icon.icns (Mac), build/icon.ico (Windows) y
// src/main/assets/tray*.png.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

// ---------- PNG ----------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bits
  header[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    rows[y * (size * 4 + 1)] = 0;
    rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- Dibujo ----------

function hex(color) {
  const n = parseInt(color.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// Ruido fijo por textel, para que la textura sea siempre la misma.
function noise(x, y, salt) {
  let h = (x * 374761393 + y * 668265263 + salt * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const GRASS = ['#5fbf4a', '#53a83f', '#6fcf57', '#4a9a38'].map(hex);
const DIRT = ['#8a5a36', '#7a4e2e', '#946240', '#6e4428'].map(hex);
const TEX = 8;

function texel(face, u, v) {
  const tx = Math.min(TEX - 1, Math.floor(u * TEX));
  const ty = Math.min(TEX - 1, Math.floor(v * TEX));
  const salt = face === 'top' ? 1 : face === 'left' ? 2 : 3;
  const pick = (list) => list[Math.floor(noise(tx, ty, salt) * list.length)];
  if (face === 'top') return pick(GRASS);
  const drip = ty === 2 && noise(tx, 99, salt) < 0.45;
  const color = ty < 2 || drip ? pick(GRASS) : pick(DIRT);
  const shade = face === 'left' ? 0.82 : 0.64;
  return color.map((c) => Math.round(c * shade));
}

// Resuelve p = o + u·a + v·b (coordenadas dentro de una cara).
function local(p, o, a, b) {
  const det = a[0] * b[1] - a[1] * b[0];
  const dx = p[0] - o[0];
  const dy = p[1] - o[1];
  return [(dx * b[1] - dy * b[0]) / det, (a[0] * dy - a[1] * dx) / det];
}

function cubeColor(px, py, cx, cy, w) {
  const h = w; // alto del rombo de arriba
  const H = w * 1.12; // alto de los costados
  const A = [cx, cy - h];
  const B = [cx + w, cy - h / 2];
  const C = [cx, cy];
  const D = [cx - w, cy - h / 2];
  const faces = [
    ['top', A, [B[0] - A[0], B[1] - A[1]], [D[0] - A[0], D[1] - A[1]]],
    ['left', D, [C[0] - D[0], C[1] - D[1]], [0, H]],
    ['right', C, [B[0] - C[0], B[1] - C[1]], [0, H]],
  ];
  for (const [name, o, a, b] of faces) {
    const [u, v] = local([px, py], o, a, b);
    if (u >= 0 && u < 1 && v >= 0 && v < 1) return texel(name, u, v);
  }
  return null;
}

function roundedRect(px, py, x0, y0, size, r) {
  const x = Math.max(x0 + r - px, 0, px - (x0 + size - r));
  const y = Math.max(y0 + r - py, 0, py - (y0 + size - r));
  return x * x + y * y <= r * r;
}

// Ícono de la app: fondo oscuro redondeado (con el margen que pide macOS) y el bloque.
function appIcon(size) {
  const S = 4; // supermuestreo para bordes suaves
  const out = Buffer.alloc(size * size * 4);
  const scale = size / 1024;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const px = (x + (sx + 0.5) / S) / scale;
          const py = (y + (sy + 0.5) / S) / scale;
          let color = null;
          if (roundedRect(px, py, 100, 100, 824, 185)) {
            const t = (py - 100) / 824;
            color = [Math.round(36 - 18 * t), Math.round(46 - 22 * t), Math.round(60 - 28 * t)];
            const cube = cubeColor(px, py, 512, 560, 270);
            if (cube) color = cube;
          }
          if (color) {
            r += color[0];
            g += color[1];
            b += color[2];
            a += 255;
          }
        }
      }
      const n = S * S;
      const covered = a / 255;
      const i = (y * size + x) * 4;
      out[i] = covered ? Math.round(r / covered) : 0;
      out[i + 1] = covered ? Math.round(g / covered) : 0;
      out[i + 2] = covered ? Math.round(b / covered) : 0;
      out[i + 3] = Math.round(a / n);
    }
  }
  return png(size, out);
}

// Ícono de la barra de menú: la silueta del bloque. En Mac va en negro y el
// sistema lo pinta según el tema ("Template"); en Windows, a color.
function trayIcon(size, template) {
  const S = 4;
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let a = 0;
      let rgb = [0, 0, 0];
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const px = ((x + (sx + 0.5) / S) / size) * 32;
          const py = ((y + (sy + 0.5) / S) / size) * 32;
          const c = cubeColor(px, py, 16, 17.5, 13);
          if (c) {
            a++;
            rgb = c;
          }
        }
      }
      const i = (y * size + x) * 4;
      const alpha = Math.round((a / (S * S)) * 255);
      if (template) {
        out[i + 3] = alpha;
      } else {
        out[i] = rgb[0];
        out[i + 1] = rgb[1];
        out[i + 2] = rgb[2];
        out[i + 3] = alpha;
      }
    }
  }
  return png(size, out);
}

function ico(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + images.length * 16;
  for (const { size, data } of images) {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size;
    e[1] = size >= 256 ? 0 : size;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += data.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

function main() {
  const build = path.join(ROOT, 'build');
  const assets = path.join(ROOT, 'src', 'main', 'assets');
  fs.mkdirSync(build, { recursive: true });
  fs.mkdirSync(assets, { recursive: true });

  const big = appIcon(1024);
  fs.writeFileSync(path.join(build, 'icon.png'), big);
  fs.writeFileSync(path.join(assets, 'icon.png'), appIcon(256));

  fs.writeFileSync(path.join(build, 'icon.ico'), ico([16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, data: appIcon(size) }))));

  if (process.platform === 'darwin') {
    const set = path.join(os.tmpdir(), `bloque-${Date.now()}.iconset`);
    fs.mkdirSync(set);
    for (const size of [16, 32, 128, 256, 512]) {
      fs.writeFileSync(path.join(set, `icon_${size}x${size}.png`), appIcon(size));
      fs.writeFileSync(path.join(set, `icon_${size}x${size}@2x.png`), size === 512 ? big : appIcon(size * 2));
    }
    execFileSync('iconutil', ['-c', 'icns', set, '-o', path.join(build, 'icon.icns')]);
    fs.rmSync(set, { recursive: true, force: true });
  }

  fs.writeFileSync(path.join(assets, 'trayTemplate.png'), trayIcon(16, true));
  fs.writeFileSync(path.join(assets, 'trayTemplate@2x.png'), trayIcon(32, true));
  fs.writeFileSync(path.join(assets, 'tray.png'), trayIcon(16, false));
  fs.writeFileSync(path.join(assets, 'tray@2x.png'), trayIcon(32, false));
  console.log('Íconos listos en build/ y src/main/assets/');
}

main();
