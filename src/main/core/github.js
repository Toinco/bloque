const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Bloque solo la usan los invitados, y se actualiza desde GitHub.
//
// - Cada invitado tiene su propio código (ej. BLOQ-7F3K-Q2MD). Lo pone una vez
//   al abrir la app. acceso.json guarda la huella de cada código (nunca el
//   código en sí). Si el dueño borra un código, esa app se bloquea.
// - Todo eso vive en un repo privado aparte (bloque-releases) que solo tiene
//   las apps armadas y acceso.json, sin código. La app lo lee con la GitHub App
//   de Bloque, instalada solo en ese repo y solo para leer. El repo del código
//   no lo puede ver nadie más que el dueño.

const { bloqueGithub = {} } = require('../../../package.json');

const REPO = bloqueGithub.releases || '';
const APP_ID = bloqueGithub.appId || '';
const KEY_FILE = path.join(__dirname, '..', 'github-app.pem');
const API = 'https://api.github.com';
// Sin internet, la app sigue abriendo si el código se verificó hace poco.
const OFFLINE_GRACE_MS = 14 * 24 * 60 * 60 * 1000;

// "bloq 7f3k q2md" → "BLOQ-7F3K-Q2MD"
function normalizeCode(code) {
  const clean = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return clean.match(/.{1,4}/g)?.join('-') || '';
}

function codeHash(code) {
  return crypto.createHash('sha256').update(`bloque:${normalizeCode(code)}`).digest('hex');
}

function newCode() {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sin 0/O ni 1/I/L
  let out = 'BLOQ';
  for (let i = 0; i < 8; i++) out += abc[crypto.randomInt(abc.length)];
  return normalizeCode(out);
}

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

class GithubAccess {
  constructor({ dataDir }) {
    this.file = path.join(dataDir, 'acceso.json');
    this.data = null;
    this.installToken = null;
  }

  configured() {
    return Boolean(REPO && APP_ID && fs.existsSync(KEY_FILE));
  }

  async load() {
    if (this.data) return this.data;
    try {
      this.data = JSON.parse(await fs.promises.readFile(this.file, 'utf8'));
    } catch {
      this.data = {};
    }
    return this.data;
  }

  async save(patch) {
    this.data = { ...(await this.load()), ...patch };
    await fs.promises.writeFile(this.file, JSON.stringify(this.data, null, 2));
  }

  // ---------- Llave de lectura del repo (GitHub App) ----------

  jwt() {
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: APP_ID }));
    const sig = crypto.createSign('RSA-SHA256').update(`${head}.${body}`).sign(fs.readFileSync(KEY_FILE, 'utf8'));
    return `${head}.${body}.${b64url(sig)}`;
  }

  async token() {
    if (this.installToken && this.installToken.until > Date.now() + 60000) return this.installToken.value;
    const headers = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${this.jwt()}`, 'User-Agent': 'Bloque' };
    const res = await fetch(`${API}/repos/${REPO}/installation`, { headers });
    if (!res.ok) throw new Error(`GitHub ${res.status}`);
    const { id } = await res.json();
    const tok = await fetch(`${API}/app/installations/${id}/access_tokens`, { method: 'POST', headers });
    if (!tok.ok) throw new Error(`GitHub ${tok.status}`);
    const body = await tok.json();
    this.installToken = { value: body.token, until: new Date(body.expires_at).getTime() };
    return body.token;
  }

  async api(url, { accept = 'application/vnd.github+json' } = {}) {
    return fetch(url.startsWith('http') ? url : `${API}${url}`, {
      headers: { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'Bloque', Authorization: `Bearer ${await this.token()}` },
    });
  }

  // ---------- ¿Este código puede usar Bloque? ----------

  async invited() {
    const res = await this.api(`/repos/${REPO}/contents/acceso.json`, { accept: 'application/vnd.github.raw+json' });
    if (!res.ok) throw new Error(`GitHub ${res.status}`);
    return (await res.json()).invitados || [];
  }

  // { ok, name, admin, reason: 'code' | 'denied' | 'offline' }
  async check({ code, force = false } = {}) {
    if (!this.configured()) return { ok: true, reason: 'sin-configurar' };
    const data = await this.load();
    const hash = code ? codeHash(code) : data.hash;
    if (!hash) return { ok: false, reason: 'code' };
    try {
      const found = (await this.invited()).find((i) => i.hash === hash);
      if (!found) {
        if (!code) await this.save({ verifiedAt: null, admin: false });
        return { ok: false, reason: code ? 'wrong' : 'denied' };
      }
      const admin = found.admin === true;
      await this.save({ hash, name: found.nombre, admin, verifiedAt: Date.now() });
      return { ok: true, name: found.nombre, admin };
    } catch {
      // Sin internet (o GitHub caído): vale la última verificación reciente.
      const recent = !code && data.verifiedAt && Date.now() - data.verifiedAt < OFFLINE_GRACE_MS;
      const admin = data.admin === true;
      if (recent && !force) return { ok: true, name: data.name, admin, offline: true };
      // Con la app ya abierta, quedarse sin internet no le saca el rol a nadie.
      return { ok: false, reason: 'offline', admin: !code && admin };
    }
  }

  async forget() {
    this.data = {};
    await fs.promises.rm(this.file, { force: true });
  }

  // ---------- Versiones publicadas ----------

  // La versión más nueva para esta compu (key = "darwin-arm64", "win32-x64"...).
  async latest(key, { beta = false } = {}) {
    if (!this.configured()) return null;
    const res = await this.api(`/repos/${REPO}/releases?per_page=20`);
    if (!res.ok) return null;
    const releases = (await res.json()).filter((r) => !r.draft && (beta || !r.prerelease));
    for (const release of releases) {
      const asset = release.assets.find((a) => a.name.endsWith(`-${key}.zip`));
      if (!asset) continue;
      return {
        version: release.tag_name.replace(/^v/, ''),
        file: asset.name,
        size: asset.size,
        sha256: asset.digest && asset.digest.startsWith('sha256:') ? asset.digest.slice(7) : null,
        assetUrl: asset.url,
        notes: release.body || '',
        by: 'GitHub',
        at: release.published_at,
        github: true,
      };
    }
    return null;
  }

  async download(info, dest) {
    const res = await this.api(info.assetUrl, { accept: 'application/octet-stream' });
    if (!res.ok) throw new Error(`No se pudo bajar la actualización (GitHub ${res.status}).`);
    const tmp = `${dest}.bajando`;
    await fs.promises.writeFile(tmp, Buffer.from(await res.arrayBuffer()));
    await fs.promises.rename(tmp, dest);
  }
}

module.exports = { GithubAccess, normalizeCode, codeHash, newCode, OFFLINE_GRACE_MS };
