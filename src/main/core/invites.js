const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { codeHash, newCode } = require('./github');

// Quién puede usar Bloque: acceso.json en el repo privado bloque-releases.
//
// Solo se puede cambiar desde la compu del dueño: usa la sesión de GitHub de
// la terminal (gh), que tiene permiso de escritura. La llave que va dentro de
// la app es de solo lectura, así que en las compus de los amigos esto no aparece.
//
// Los códigos se guardan solo en esta compu (invitaciones.json en los datos de
// Bloque), por si hay que reenviarlos. En GitHub queda solo su huella.

const { bloqueGithub = {} } = require('../../../package.json');

const REPO = bloqueGithub.releases || '';
const URL = `repos/${REPO}/contents/acceso.json`;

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
  constructor({ dir = dataDir() } = {}) {
    this.codesFile = path.join(dir, 'invitaciones.json');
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

  // ¿Esta compu puede invitar? (gh instalado, con sesión y permiso de escritura)
  async isAdmin() {
    if (!REPO) return false;
    try {
      return (await gh(['api', `repos/${REPO}`, '--jq', '.permissions.push'])).trim() === 'true';
    } catch {
      return false;
    }
  }

  async read() {
    const remote = JSON.parse(await gh(['api', URL]));
    return { sha: remote.sha, data: JSON.parse(Buffer.from(remote.content, 'base64').toString('utf8')) };
  }

  async write({ sha, data }, message) {
    const body = { message, sha, content: Buffer.from(`${JSON.stringify(data, null, 2)}\n`).toString('base64') };
    await gh(['api', '-X', 'PUT', URL, '--input', '-'], JSON.stringify(body));
  }

  async list() {
    const { data } = await this.read();
    const codes = this.codes();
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
    await this.write(file, `Acceso: invitar a ${nombre}`);
    this.saveCodes({ ...this.codes(), [nombre]: code });
    return { nombre, code };
  }

  // Elige quién es admin. Llega a su Bloque en unos minutos (o al reabrirlo).
  async setAdmin(name, on) {
    const file = await this.read();
    const match = findInvited(file.data, name);
    if (!on && match === ownerOf(file.data)) throw new Error(`${match.nombre} es el dueño: siempre es admin.`);
    if (on) match.admin = true;
    else delete match.admin;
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
