const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { codeHash, newCode, seal, unseal } = require('./github');

// Quién puede usar Bloque: acceso.json en el repo privado bloque-releases.
//
// Se cambia con permiso de escritura en ese repo. La compu del dueño lo tiene
// por la sesión de GitHub de la terminal (gh). Los demás admins lo reciben del
// dueño dentro de acceso.json ("llave"), cifrado con su propio código: así
// manejan los invitados igual que el dueño desde cualquier compu. La llave que
// va dentro de la app es de solo lectura, así que a los miembros esto no les aparece.
//
// Los códigos se guardan en invitaciones.json (en los datos de Bloque), por si
// hay que reenviarlos. En GitHub queda su huella y, para los admins, el código
// cifrado con una clave del grupo ("secreto") que solo tienen los admins.

const { bloqueGithub = {} } = require('../../../package.json');

const REPO = bloqueGithub.releases || '';
const URL = `repos/${REPO}/contents/acceso.json`;
const API = 'https://api.github.com';
// Cada cuánto se vuelve a fijar quién puede escribir (si recién lo hicieron admin, etc.).
const ACCESS_MS = 5 * 60 * 1000;

// La carpeta de datos de Bloque (la misma que usa la app).
function dataDir() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Bloque');
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Bloque');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Bloque');
}

// Las apps abiertas desde el Finder no ven el PATH de la terminal.
function findGh() {
  const candidates = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh', 'C:\\Program Files\\GitHub CLI\\gh.exe'];
  return candidates.find((p) => fs.existsSync(p)) || 'gh';
}

function gh(args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(findGh(), args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

// El dueño es el primer admin de la lista: no se lo puede quitar ni bajar.
const ownerOf = (data) => data.invitados.find((i) => i.admin === true) || null;

function findInvited(data, name) {
  const match = data.invitados.find((i) => i.nombre.toLowerCase() === String(name || '').trim().toLowerCase());
  if (!match) throw new Error(`No hay nadie invitado con el nombre "${name}".`);
  return match;
}

class Invites {
  constructor({ dir = dataDir(), github = null } = {}) {
    this.codesFile = path.join(dir, 'invitaciones.json');
    this.secretFile = path.join(dir, 'grupo-secreto.json');
    this.github = github;
    this.cached = null;
  }

  codes() {
    try {
      return JSON.parse(fs.readFileSync(this.codesFile, 'utf8'));
    } catch {
      return {};
    }
  }

  saveCodes(codes) {
    fs.mkdirSync(path.dirname(this.codesFile), { recursive: true });
    fs.writeFileSync(this.codesFile, `${JSON.stringify(codes, null, 2)}\n`);
  }

  localSecret() {
    try {
      return JSON.parse(fs.readFileSync(this.secretFile, 'utf8')).secreto || null;
    } catch {
      return null;
    }
  }

  saveSecret(secret) {
    fs.mkdirSync(path.dirname(this.secretFile), { recursive: true });
    fs.writeFileSync(this.secretFile, `${JSON.stringify({ secreto: secret })}\n`);
  }

  // ¿Con qué permiso escribe esta compu? { token, secret, needsCode } o null.
  // La del dueño, con gh; la de otro admin, con la llave que le dejó el dueño.
  async access({ fresh = false } = {}) {
    if (!REPO) return null;
    if (!fresh && this.cached && Date.now() - this.cached.at < ACCESS_MS) return this.cached.value;
    let value = null;
    if (await this.ghCanPush()) {
      value = { token: (await gh(['auth', 'token'])).trim(), secret: this.localSecret() };
    } else if (this.github) {
      const key = await this.github.adminKey().catch(() => null);
      if (key && key.needsCode) value = { needsCode: true };
      else if (key && key.token && (await this.canPush(key.token))) {
        if (key.secreto && key.secreto !== this.localSecret()) this.saveSecret(key.secreto);
        value = { token: key.token, secret: key.secreto || null };
      }
    }
    this.cached = { at: Date.now(), value };
    return value;
  }

  // ¿Esta compu tiene la sesión de GitHub del dueño (gh, con permiso de escritura)?
  async ghCanPush() {
    try {
      return (await gh(['api', `repos/${REPO}`, '--jq', '.permissions.push'])).trim() === 'true';
    } catch {
      return false;
    }
  }

  async canPush(token) {
    try {
      const res = await fetch(`${API}/repos/${REPO}`, { headers: this.headers(token) });
      return res.ok && (await res.json()).permissions?.push === true;
    } catch {
      return false;
    }
  }

  headers(token) {
    return { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'Bloque', Authorization: `Bearer ${token}` };
  }

  async writer() {
    const acc = await this.access();
    if (!acc || !acc.token) throw new Error('Esta compu no tiene permiso para cambiar los invitados.');
    return acc;
  }

  // ¿Esta compu puede invitar?
  async isAdmin() {
    const acc = await this.access().catch(() => null);
    return Boolean(acc && acc.token);
  }

  async read() {
    const { token } = await this.writer();
    const res = await fetch(`${API}/${URL}`, { headers: this.headers(token) });
    if (!res.ok) throw new Error(`No pude leer los invitados (GitHub ${res.status}).`);
    const remote = await res.json();
    return { sha: remote.sha, data: JSON.parse(Buffer.from(remote.content, 'base64').toString('utf8')) };
  }

  async write({ sha, data }, message) {
    const { token } = await this.writer();
    const body = { message, sha, content: Buffer.from(`${JSON.stringify(data, null, 2)}\n`).toString('base64') };
    const res = await fetch(`${API}/${URL}`, { method: 'PUT', headers: { ...this.headers(token), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (res.status === 409) throw new Error('Alguien cambió los invitados recién. Probá de nuevo.');
    if (!res.ok) throw new Error(`No pude guardar los invitados (GitHub ${res.status}).`);
    return { sha: (await res.json()).content.sha, data };
  }

  // Los códigos que conoce esta compu: los que invitó ella y los que dejó cifrados otro admin.
  knownCodes(data, secret) {
    const codes = { ...this.codes() };
    const key = secret && Buffer.from(secret, 'hex');
    for (const i of data.invitados) {
      if (codes[i.nombre] || !key || !i.codigo) continue;
      const code = unseal(i.codigo, key);
      if (code && codeHash(code) === i.hash) codes[i.nombre] = code;
    }
    return codes;
  }

  // Deja a cada admin la llave para cambiar los invitados (con el permiso de
  // esta compu), y los códigos cifrados para que cualquier admin los pueda
  // reenviar. A quien ya no es admin se le saca. Devuelve si cambió algo.
  async shareKeys(file) {
    const acc = await this.writer();
    const { data } = file;
    let secret = acc.secret;
    if (!secret) {
      // La compu del dueño perdió su clave del grupo: se recupera de alguna llave.
      const codes = this.codes();
      for (const i of data.invitados) {
        const key = i.llave && codes[i.nombre] && unseal(i.llave, codes[i.nombre]);
        if (key && key.secreto) secret = key.secreto;
        if (secret) break;
      }
      secret = secret || crypto.randomBytes(32).toString('hex');
      this.saveSecret(secret);
      acc.secret = secret;
    }
    const codes = this.knownCodes(data, secret);
    const key = Buffer.from(secret, 'hex');
    let changed = false;
    for (const i of data.invitados) {
      const code = codes[i.nombre];
      if (!code || codeHash(code) !== i.hash) {
        if (!i.admin && i.llave) {
          delete i.llave;
          changed = true;
        }
        continue;
      }
      if (!(i.codigo && unseal(i.codigo, key) === code)) {
        i.codigo = seal(code, key);
        changed = true;
      }
      if (i.admin === true) {
        const now = i.llave && unseal(i.llave, code);
        if (!now || now.token !== acc.token || now.secreto !== secret) {
          i.llave = seal({ token: acc.token, secreto: secret }, code);
          changed = true;
        }
      } else if (i.llave) {
        delete i.llave;
        changed = true;
      }
    }
    return changed;
  }

  // Lee, actualiza las llaves de los admins y guarda si hizo falta.
  async readShared() {
    let file = await this.read();
    if (await this.shareKeys(file)) file = await this.write(file, 'Acceso: llaves de los admins');
    return file;
  }

  async list() {
    const { data } = await this.readShared();
    const codes = this.knownCodes(data, (await this.writer()).secret);
    const owner = ownerOf(data);
    return data.invitados.map((i) => ({ nombre: i.nombre, desde: i.desde, admin: i.admin === true, owner: i === owner, code: codes[i.nombre] || null }));
  }

  async add(name) {
    const nombre = String(name || '').trim().slice(0, 40);
    if (!nombre) throw new Error('Poné el nombre de la persona.');
    const file = await this.read();
    if (file.data.invitados.some((i) => i.nombre.toLowerCase() === nombre.toLowerCase())) throw new Error(`${nombre} ya está invitado.`);
    const code = newCode();
    file.data.invitados.push({ nombre, hash: codeHash(code), desde: new Date().toISOString().slice(0, 10) });
    this.saveCodes({ ...this.codes(), [nombre]: code });
    await this.shareKeys(file);
    await this.write(file, `Acceso: invitar a ${nombre}`);
    return { nombre, code };
  }

  // Elige quién es admin. Llega a su Bloque en unos minutos (o al reabrirlo).
  async setAdmin(name, on) {
    const file = await this.read();
    const match = findInvited(file.data, name);
    if (!on && match === ownerOf(file.data)) throw new Error(`${match.nombre} es el dueño: siempre es admin.`);
    if (on) match.admin = true;
    else delete match.admin;
    // Junto con el admin le llega el permiso para manejar los invitados (o se le saca).
    await this.shareKeys(file);
    await this.write(file, on ? `Acceso: ${match.nombre} ahora es admin` : `Acceso: ${match.nombre} ya no es admin`);
    return { nombre: match.nombre, admin: Boolean(on) };
  }

  async remove(name) {
    const file = await this.read();
    const match = findInvited(file.data, name);
    if (match === ownerOf(file.data)) throw new Error(`${match.nombre} es el dueño: no se puede quitar.`);
    file.data.invitados = file.data.invitados.filter((i) => i !== match);
    await this.write(file, `Acceso: quitar a ${match.nombre}`);
    const codes = this.codes();
    delete codes[match.nombre];
    this.saveCodes(codes);
    return match.nombre;
  }
}

module.exports = { Invites };
