const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { EventEmitter } = require('events');
const { downloadFile } = require('./download');
const { processIs } = require('./tunnel');
const applog = require('./applog');

const execFileAsync = promisify(execFile);

// Servers compartidos sin Google Drive: la carpeta del grupo se pasa directo
// entre las compus, cifrada, con Syncthing (gratis, de código abierto y sin
// cuentas). Bloque lo baja de su página oficial, lo verifica y lo maneja por
// atrás; nadie tiene que instalarlo ni configurarlo.
//
// Se invita con un código que trae el identificador de la compu que invita y
// una clave del grupo. El que se une demuestra que tiene la clave (con una
// firma atada a su propia compu) y el otro lo acepta solo.

const TAG = 'v2.1.7';
const BUILDS = {
  'darwin-arm64': { file: 'syncthing-macos-arm64', sha256: '2df075b463231a307c91da657157beaed06383a941ba7ea04d33d536e3c4af38' },
  'darwin-x64': { file: 'syncthing-macos-amd64', sha256: 'b8be90176d0f24daebae7b5aaddac52ebfae395df6d99f5e0e54656db00868cb' },
  'win32-x64': { file: 'syncthing-windows-amd64', sha256: '3ce7da770f546a8d02b65b2e7ee31f2a3b8b7c3f990ede045590cca4172ecfe1' },
  'win32-arm64': { file: 'syncthing-windows-arm64', sha256: 'd535ffd611b3af223de64bc5dfc60c378881eb13d5c8ecb1431b7407094c15ff' },
};
const INFO_FILE = 'bloque-compartido.json';
const TICK_MS = 3000;
const IGNORE = ['// Lo arma Bloque', '(?d)*.tmp', '(?d)*.subiendo', '(?d).DS_Store', '(?d)Thumbs.db', 'bloque-app', ''].join('\n');
const DEVICE_RE = /^[A-Z2-7]{7}(-[A-Z2-7]{7}){7}$/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const folderId = (sharedId) => `bloque-${sharedId}`;

function encodeCode(deviceId, sharedId, secret) {
  return `BLOQUE-${deviceId.replace(/-/g, '')}-${sharedId.replace(/-/g, '').toUpperCase()}-${secret.toUpperCase()}`;
}

// El código pegado, aunque venga con espacios o saltos de línea.
function parseCode(text) {
  const m = /BLOQUE-([A-Z2-7]{56})-([0-9A-F]{32})-([0-9A-F]{32})/i.exec(String(text || '').replace(/\s+/g, ''));
  if (!m) return null;
  const id = m[2].toLowerCase();
  return {
    deviceId: m[1].toUpperCase().match(/.{7}/g).join('-'),
    sharedId: `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`,
    secret: m[3].toLowerCase(),
  };
}

function proof(secret, sharedId, deviceId) {
  return crypto.createHmac('sha256', Buffer.from(secret, 'hex')).update(`${sharedId}:${deviceId}`).digest('hex').slice(0, 40);
}

function proves(name, secret, sharedId, deviceId) {
  const want = Buffer.from(proof(secret, sharedId, deviceId));
  return String(name || '')
    .split('#')
    .slice(1)
    .some((part) => part.length === want.length && crypto.timingSafeEqual(Buffer.from(part), want));
}

async function freePort(preferred) {
  const test = (port) =>
    new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(null));
      s.listen(port, '127.0.0.1', () => {
        const got = s.address().port;
        s.close(() => resolve(got));
      });
    });
  return (preferred && (await test(preferred))) || test(0);
}

class P2P extends EventEmitter {
  // binary: para pruebas, el programa ya bajado. options: ajustes de red extra.
  constructor({ dataDir, machine, binary = null, options = {} }) {
    super();
    this.dataDir = dataDir;
    this.machine = machine;
    this.fixedBinary = binary;
    this.extraOptions = options;
    this.root = path.join(dataDir, 'directo');
    this.file = path.join(this.root, 'grupos.json');
    this.data = { groups: {}, port: null };
    this.proc = null;
    this.starting = null;
    this.timer = null;
    this.live = {};
    this.stopping = false;
  }

  async load() {
    try {
      this.data = { ...this.data, ...JSON.parse(await fs.promises.readFile(this.file, 'utf8')) };
    } catch {
      // Todavía no hay grupos.
    }
  }

  async save() {
    await fs.promises.mkdir(this.root, { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    await fs.promises.rename(tmp, this.file);
  }

  has(sharedId) {
    return Boolean(this.data.groups[sharedId]);
  }

  folder(sharedId) {
    if (!/^[0-9a-f-]{36}$/.test(sharedId)) throw new Error('Grupo inválido.');
    return path.join(this.dataDir, 'compartidos', sharedId);
  }

  // ---------- Programa ----------

  async binary(onProgress) {
    if (this.fixedBinary) return this.fixedBinary;
    const build = BUILDS[`${process.platform}-${process.arch}`];
    if (!build) throw new Error('El modo directo no está disponible en este sistema.');
    const dir = path.join(this.root, `programa-${TAG}`);
    const exe = path.join(dir, `${build.file}-${TAG}`, process.platform === 'win32' ? 'syncthing.exe' : 'syncthing');
    if (fs.existsSync(exe)) return exe;
    const zip = path.join(this.root, 'syncthing.zip');
    await downloadFile(`https://github.com/syncthing/syncthing/releases/download/${TAG}/${build.file}-${TAG}.zip`, zip, { sha256: build.sha256, onProgress });
    await fs.promises.mkdir(dir, { recursive: true });
    // En Windows, el tar del sistema (el de Git no abre .zip).
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    await execFileAsync(tar, ['-x', '-f', zip, '-C', dir], { windowsHide: true });
    await fs.promises.rm(zip, { force: true });
    if (!fs.existsSync(exe)) throw new Error('No se pudo preparar el modo directo. Probá de nuevo.');
    return exe;
  }

  start(onProgress) {
    if (this.proc && this.ready) return Promise.resolve();
    if (!this.starting) {
      this.starting = this.launch(onProgress)
        .catch((err) => {
          // Si no arrancó (en Windows, a veces el de la sesión anterior sigue
          // con la base tomada un rato), se vuelve a probar solo. Antes quedaba
          // apagado hasta reiniciar Bloque, y la compu no le pasaba el mundo a nadie.
          this.retryLater();
          throw err;
        })
        .finally(() => {
          this.starting = null;
        });
    }
    return this.starting;
  }

  retryLater(ms = 30000) {
    if (this.stopping || this.retryTimer || !Object.keys(this.data.groups).length) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.stopping || (this.proc && this.ready)) return;
      this.start().catch((err) => applog.log('directo', `Sigue sin arrancar: ${err.message}`));
    }, ms);
  }

  async launch(onProgress) {
    this.stopping = false;
    this.ready = false;
    const exe = await this.binary(onProgress);
    await this.killOrphan();
    this.key = crypto.randomBytes(24).toString('hex');
    this.guiPort = await freePort();
    if (!this.data.port) {
      this.data.port = 22100 + crypto.randomInt(800);
      await this.save();
    }
    this.me = null;
    const home = path.join(this.root, 'config');
    await fs.promises.mkdir(home, { recursive: true });
    const tail = [];
    const proc = spawn(exe, ['serve', `--home=${home}`, '--no-browser', '--no-restart', '--no-upgrade', `--gui-address=127.0.0.1:${this.guiPort}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // La clave va por el entorno: en los argumentos la vería cualquier programa.
      env: { ...process.env, STGUIAPIKEY: this.key, STNOUPGRADE: '1' },
    });
    this.proc = proc;
    if (proc.pid) await fs.promises.writeFile(path.join(this.root, 'programa.pid'), String(proc.pid)).catch(() => {});
    const watch = (chunk) => {
      tail.push(...chunk.toString().split(/\r?\n/).filter(Boolean));
      tail.splice(0, Math.max(0, tail.length - 10));
    };
    proc.stdout.on('data', watch);
    proc.stderr.on('data', watch);
    let dead = null;
    proc.on('error', (err) => {
      dead = err.message;
    });
    proc.on('close', (code) => {
      dead = dead || `código ${code}`;
      if (this.proc !== proc) return;
      this.proc = null;
      this.ready = false;
      this.live = {};
      this.emit('state', this.state());
      if (this.stopping) return;
      applog.log('directo', `Se cerró (${dead}): ${tail.slice(-2).join(' ')}`);
      setTimeout(() => !this.stopping && this.start().catch(() => {}), 10000);
    });
    try {
      await this.handshake(() => dead);
    } catch (err) {
      // Si quedara abierto a medias, el próximo intento pelearía con este.
      if (this.proc === proc) this.proc = null;
      proc.kill('SIGKILL');
      throw err;
    }
    this.ready = true;
    for (const id of Object.keys(this.data.groups)) await this.ensureFolder(id);
    await this.setName();
    if (!this.timer) this.timer = setInterval(() => this.tick().catch(() => {}), TICK_MS);
    applog.log('directo', 'Conectado.');
  }

  // Espera a que conteste y lo configura.
  async handshake(isDead) {
    for (let i = 0; i < 120; i++) {
      const dead = isDead();
      if (dead) throw new Error(`No arrancó el modo directo (${dead}). Si tenés antivirus, permití "syncthing".`);
      try {
        this.me = (await this.api('GET', '/rest/system/status')).myID;
        break;
      } catch {
        await sleep(250);
      }
    }
    if (!DEVICE_RE.test(this.me || '')) throw new Error('El modo directo no contestó. Probá de nuevo.');
    await this.api('PATCH', '/rest/config/options', {
      urAccepted: -1,
      crashReportingEnabled: false,
      autoUpgradeIntervalH: 0,
      startBrowser: false,
      listenAddresses: [`tcp://0.0.0.0:${this.data.port}`, `quic://0.0.0.0:${this.data.port}`, 'dynamic+https://relays.syncthing.net/endpoint'],
      ...this.extraOptions,
    });
  }

  async killOrphan() {
    const file = path.join(this.root, 'programa.pid');
    const pid = Number(await fs.promises.readFile(file, 'utf8').catch(() => 0));
    if (pid && this.proc && this.proc.pid === pid) return;
    await fs.promises.rm(file, { force: true });
    if (pid && (await processIs(pid, /syncthing/i))) {
      try {
        process.kill(pid);
      } catch {
        // Ya se cerró.
      }
      for (let i = 0; i < 20 && (await processIs(pid, /syncthing/i)); i++) await sleep(250);
    }
    // Syncthing arranca dos procesos (uno vigila al otro). En Windows, cerrar al
    // primero no cierra al segundo, que sigue con la base de datos tomada y hace
    // que el nuevo no arranque (código 1). Se cierran todos los de esta carpeta.
    await this.killStrays();
  }

  // Cierra cualquier syncthing que use la configuración de Bloque.
  async killStrays() {
    const home = path.join(this.root, 'config');
    try {
      if (process.platform === 'win32') {
        const quoted = home.replace(/'/g, "''");
        const script = `Get-CimInstance Win32_Process -Filter "Name='syncthing.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${quoted}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
        await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 20000 });
      } else {
        const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,command=']);
        const pids = stdout
          .split('\n')
          .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
          .filter((m) => m && /syncthing/i.test(m[2]) && m[2].includes(`--home=${home}`))
          .map((m) => Number(m[1]))
          .filter((p) => p !== process.pid && !(this.proc && this.proc.pid === p));
        for (const p of pids) {
          try {
            process.kill(p, 'SIGKILL');
          } catch {
            // Ya se cerró.
          }
        }
      }
    } catch (err) {
      applog.log('directo', `No pude cerrar un syncthing viejo: ${err.message}`);
    }
    await sleep(300);
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = null;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const { proc } = this;
    if (!proc) return;
    const closed = new Promise((resolve) => proc.once('close', resolve));
    let forced = false;
    await this.api('POST', '/rest/system/shutdown').catch(() => {
      forced = true;
      proc.kill();
    });
    await Promise.race([
      closed,
      sleep(5000).then(() => {
        forced = true;
        proc.kill('SIGKILL');
      }),
    ]);
    // Cerrado a la fuerza: en Windows queda vivo el segundo proceso.
    if (forced) await this.killStrays();
    await fs.promises.rm(path.join(this.root, 'programa.pid'), { force: true }).catch(() => {});
  }

  async api(method, url, body) {
    const res = await fetch(`http://127.0.0.1:${this.guiPort}${url}`, {
      method,
      headers: { 'X-API-Key': this.key, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`directo: ${res.status} ${text.trim().slice(0, 120)}`), { status: res.status });
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  // ---------- Grupos ----------

  async ensureFolder(sharedId) {
    const group = this.data.groups[sharedId];
    const dir = this.folder(sharedId);
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, '.stignore'), IGNORE);
    const id = folderId(sharedId);
    const current = await this.api('GET', `/rest/config/folders/${id}`).catch(() => null);
    if (!current) {
      const devices = [{ deviceID: this.me }];
      if (group.host) devices.push({ deviceID: group.host });
      await this.api('PUT', `/rest/config/folders/${id}`, { id, label: group.name || 'Bloque', path: dir, type: 'sendreceive', devices, fsWatcherEnabled: true, fsWatcherDelayS: 1, rescanIntervalS: 60, ignorePerms: true, order: 'smallestFirst', maxConflicts: 5 });
    }
  }

  // Nombre de esta compu para los demás: trae la firma de cada grupo.
  async setName() {
    const me = await this.machine();
    const proofs = Object.entries(this.data.groups).map(([id, g]) => proof(g.secret, id, this.me));
    await this.api('PATCH', `/rest/config/devices/${this.me}`, { name: [me.name.replace(/#/g, '').slice(0, 60), ...proofs].join('#') });
  }

  async addDevice(deviceId, name, introducer) {
    const current = await this.api('GET', `/rest/config/devices/${deviceId}`).catch(() => null);
    if (current) {
      if (introducer && !current.introducer) await this.api('PATCH', `/rest/config/devices/${deviceId}`, { introducer: true });
      return;
    }
    // Que el que invitó saque a alguien no borra a los demás de esta compu.
    await this.api('PUT', `/rest/config/devices/${deviceId}`, { deviceID: deviceId, name, addresses: ['dynamic'], compression: 'metadata', introducer, skipIntroductionRemovals: true, autoAcceptFolders: false });
  }

  // Grupo nuevo: se llama con la carpeta ya armada (o vacía).
  async create(sharedId, name) {
    await this.start();
    if (!this.data.groups[sharedId]) this.data.groups[sharedId] = { name, secret: crypto.randomBytes(16).toString('hex'), host: null, joined: true };
    await this.save();
    await this.ensureFolder(sharedId);
    await this.setName();
  }

  async invite(sharedId) {
    const group = this.data.groups[sharedId];
    if (!group) throw new Error('Este server no usa el modo directo.');
    await this.start();
    return encodeCode(this.me, sharedId, group.secret);
  }

  async join(code, onProgress) {
    const info = parseCode(code);
    if (!info) throw new Error('Ese código no es válido. Pegalo entero, empieza con BLOQUE-.');
    await this.start(onProgress);
    if (info.deviceId === this.me) throw new Error('Ese código es de esta misma compu: mandáselo a un amigo.');
    this.data.groups[info.sharedId] = { name: null, secret: info.secret, host: info.deviceId, joined: false };
    await this.save();
    try {
      await this.addDevice(info.deviceId, 'Quien invitó', true);
    } catch (err) {
      delete this.data.groups[info.sharedId];
      await this.save();
      if (err.status === 400) throw new Error('El código está incompleto o mal copiado. Pedilo de nuevo.');
      throw err;
    }
    await this.ensureFolder(info.sharedId);
    await this.setName();
    return info.sharedId;
  }

  async markJoined(sharedId, name) {
    Object.assign(this.data.groups[sharedId], { joined: true, name });
    await this.save();
  }

  // Deja el grupo: primero se corta la sincronización, así borrar la carpeta de
  // esta compu no la borra en las de los demás.
  async leave(sharedId) {
    if (!this.has(sharedId)) return;
    await this.start();
    await this.api('DELETE', `/rest/config/folders/${folderId(sharedId)}`);
    delete this.data.groups[sharedId];
    delete this.live[sharedId];
    await this.save();
    await this.setName();
  }

  // Compus que piden entrar: se aceptan solo las que demuestran tener la clave.
  async acceptPending() {
    const pending = (await this.api('GET', '/rest/cluster/pending/devices')) || {};
    for (const [deviceId, info] of Object.entries(pending)) {
      if (!DEVICE_RE.test(deviceId)) continue;
      for (const [sharedId, group] of Object.entries(this.data.groups)) {
        if (!proves(info.name, group.secret, sharedId, deviceId)) continue;
        await this.addDevice(deviceId, String(info.name).split('#')[0].slice(0, 60), false);
        await this.shareWith(sharedId, deviceId);
        applog.log('directo', 'Se sumó una compu al grupo.');
        this.emit('member', { sharedId, name: String(info.name).split('#')[0] });
      }
    }
    // Una compu ya conocida que se suma a otro grupo.
    const folders = (await this.api('GET', '/rest/cluster/pending/folders')) || {};
    for (const [id, info] of Object.entries(folders)) {
      const sharedId = id.replace(/^bloque-/, '');
      if (!this.has(sharedId)) continue;
      for (const deviceId of Object.keys(info.offeredBy || {})) if (await this.knownMember(sharedId, deviceId)) await this.shareWith(sharedId, deviceId);
    }
    const { connections = {} } = (await this.api('GET', '/rest/system/connections')) || {};
    for (const sharedId of Object.keys(this.data.groups)) {
      for (const [deviceId, c] of Object.entries(connections)) if (c.connected && (await this.knownMember(sharedId, deviceId))) await this.shareWith(sharedId, deviceId);
    }
    return connections;
  }

  async knownMember(sharedId, deviceId) {
    const device = await this.api('GET', `/rest/config/devices/${deviceId}`).catch(() => null);
    return Boolean(device && proves(device.name, this.data.groups[sharedId].secret, sharedId, deviceId));
  }

  async shareWith(sharedId, deviceId) {
    const id = folderId(sharedId);
    const folder = await this.api('GET', `/rest/config/folders/${id}`);
    if (folder.devices.some((d) => d.deviceID === deviceId)) return;
    await this.api('PATCH', `/rest/config/folders/${id}`, { devices: [...folder.devices, { deviceID: deviceId }] });
  }

  // ---------- Estado ----------

  async refresh(sharedId, connections) {
    const id = folderId(sharedId);
    const [status, folder] = await Promise.all([this.api('GET', `/rest/db/status?folder=${id}`), this.api('GET', `/rest/config/folders/${id}`)]);
    const others = folder.devices.map((d) => d.deviceID).filter((d) => d !== this.me);
    const peers = others.filter((d) => connections[d] && connections[d].connected);
    const devices = [];
    for (const deviceId of peers) {
      const [config, done] = await Promise.all([this.api('GET', `/rest/config/devices/${deviceId}`), this.api('GET', `/rest/db/completion?folder=${id}&device=${deviceId}`).catch(() => ({ completion: 0 }))]);
      devices.push({ name: config.name.split('#')[0], percent: Math.floor(done.completion), relay: /relay/.test(connections[deviceId].type || '') });
    }
    const need = (status.needBytes || 0) + (status.needFiles || 0) + (status.needDeletes || 0);
    const live = {
      peers: peers.length,
      members: others.length + 1,
      devices,
      idle: status.state === 'idle',
      need,
      percent: status.globalBytes ? Math.floor((100 * (status.globalBytes - (status.needBytes || 0))) / status.globalBytes) : 0,
      globalFiles: status.globalFiles || 0,
      error: status.error || status.watchError || null,
    };
    this.live[sharedId] = live;
    return live;
  }

  async tick() {
    if (!this.ready || this.ticking) return;
    this.ticking = true;
    try {
      const connections = await this.acceptPending();
      for (const [sharedId, group] of Object.entries(this.data.groups)) {
        const live = await this.refresh(sharedId, connections);
        if (!group.joined && live.peers && live.idle && !live.need && live.globalFiles && fs.existsSync(path.join(this.folder(sharedId), INFO_FILE))) this.emit('ready', sharedId);
      }
      this.emit('state', this.state());
    } finally {
      this.ticking = false;
    }
  }

  state() {
    const groups = {};
    for (const [id, g] of Object.entries(this.data.groups)) groups[id] = { joined: g.joined, name: g.name, ...(this.live[id] || { peers: 0, devices: [], percent: 0, need: 0 }) };
    return { running: Boolean(this.ready), groups };
  }

  // Avisa de un cambio en el momento (sin esperar al vigilante de archivos).
  async scan(sharedId, sub) {
    if (!this.ready || !this.has(sharedId)) return;
    await this.api('POST', `/rest/db/scan?folder=${folderId(sharedId)}${sub ? `&sub=${encodeURIComponent(sub)}` : ''}`).catch(() => {});
  }

  // ¿A qué compus conectadas ya les llegó todo lo de la carpeta, incluida la
  // última versión de `file` (estado.json)? Solo esas compus pueden pasarle el
  // mundo a los demás cuando esta se apague. Sin el chequeo de `file`, una
  // compu que todavía no se enteró del cambio figuraría al 100%.
  async delivered(sharedId, file) {
    if (!this.ready || !this.has(sharedId)) return { running: false, online: false, peers: [], have: [] };
    const id = folderId(sharedId);
    // ¿Llega a internet para que los demás la encuentren? (se anuncia en el
    // servidor de descubrimiento de Syncthing). Sin eso, nadie se puede conectar.
    const status = await this.api('GET', '/rest/system/status').catch(() => null);
    const announce = Object.entries((status && status.discoveryStatus) || {}).filter(([k]) => k.startsWith('global@'));
    const online = !announce.length || announce.some(([, v]) => !v || !v.error);
    const { connections = {} } = (await this.api('GET', '/rest/system/connections').catch(() => null)) || {};
    const folder = await this.api('GET', `/rest/config/folders/${id}`);
    const peers = folder.devices.map((d) => d.deviceID).filter((d) => d !== this.me && connections[d] && connections[d].connected);
    const info = await this.api('GET', `/rest/db/file?folder=${id}&file=${encodeURIComponent(file)}`).catch(() => null);
    const announced = new Set(((info && info.availability) || []).filter((a) => !a.fromTemporary).map((a) => a.id));
    const names = [];
    const have = [];
    for (const deviceId of peers) {
      const [config, done] = await Promise.all([this.api('GET', `/rest/config/devices/${deviceId}`), this.api('GET', `/rest/db/completion?folder=${id}&device=${deviceId}`).catch(() => null)]);
      const name = String(config.name || '').split('#')[0];
      names.push(name);
      if (announced.has(deviceId) && done && done.completion >= 100 && !done.needBytes) have.push(name);
    }
    return { running: true, online, peers: names, have };
  }

  // Antes de cerrar Bloque: espera a que los conectados terminen de bajar.
  async flush(maxMs = 90000) {
    const end = Date.now() + maxMs;
    while (this.ready && Date.now() < end) {
      const { connections = {} } = await this.api('GET', '/rest/system/connections').catch(() => ({}));
      let behind = false;
      for (const sharedId of Object.keys(this.data.groups)) {
        const live = await this.refresh(sharedId, connections).catch(() => null);
        if (live && live.devices.some((d) => d.percent < 100)) behind = true;
      }
      if (!behind) return;
      await sleep(1000);
    }
  }

  // Antes de prender o cambiar algo: espera un momento a que se conecten los
  // demás y lleguen sus cambios (por ejemplo, si la compu recién se despierta).
  // No traba nada: si falta algo, decide shared.pull con `receiving`.
  async prepare(sharedId, waitMs = 15000) {
    await this.start();
    const end = Date.now() + waitMs;
    let live = null;
    let calm = 0;
    for (;;) {
      const { connections = {} } = await this.api('GET', '/rest/system/connections');
      live = await this.refresh(sharedId, connections);
      if (live.members === 1) break;
      // Dos vistazos seguidos sin nada pendiente: recién conectado, Syncthing
      // puede decir "nada pendiente" antes de recibir la lista del otro.
      if (live.peers && live.idle && !live.need) {
        if (++calm >= 2) break;
      } else calm = 0;
      if (Date.now() > end) break;
      await sleep(1500);
    }
    // ¿Alguien conectado está mandando algo? Si no, lo que falte lo tiene una
    // compu que no está: no tiene sentido esperarla.
    live.receiving = Boolean(live.peers && !live.idle && live.need);
    return live;
  }
}

module.exports = { P2P, parseCode, encodeCode, proof, proves, BUILDS };
