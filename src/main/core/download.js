const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const USER_AGENT = 'Bloque/0.1 (minecraft server launcher)';

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(options.headers || {}) },
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} en ${url}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Descarga a un archivo temporal, verifica el hash si se conoce y recién ahí lo
// mueve a su lugar, para no dejar nunca un archivo a medias con el nombre final.
async function downloadFile(url, dest, { sha1, sha256, md5, onProgress } = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok || !res.body) {
    const err = new Error(`HTTP ${res.status} al descargar ${url}`);
    err.status = res.status;
    throw err;
  }

  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  const total = Number(res.headers.get('content-length')) || 0;
  const algo = sha256 ? 'sha256' : sha1 ? 'sha1' : md5 ? 'md5' : null;
  const hash = algo ? crypto.createHash(algo) : null;
  let received = 0;
  let lastReport = 0;

  const source = Readable.fromWeb(res.body);
  source.on('data', (chunk) => {
    received += chunk.length;
    if (hash) hash.update(chunk);
    const now = Date.now();
    if (onProgress && now - lastReport > 100) {
      lastReport = now;
      onProgress(received, total);
    }
  });

  try {
    await pipeline(source, fs.createWriteStream(tmp));
    if (hash) {
      const expected = (sha256 || sha1 || md5).toLowerCase();
      const actual = hash.digest('hex');
      if (actual !== expected) {
        throw new Error(`La descarga de ${path.basename(dest)} llegó dañada (el hash no coincide). Probá de nuevo.`);
      }
    }
    await fs.promises.rename(tmp, dest);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true });
    throw err;
  }
  if (onProgress) onProgress(received, total || received);
  return dest;
}

module.exports = { fetchJson, downloadFile, USER_AGENT };
