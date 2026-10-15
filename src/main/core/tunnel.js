const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { fetchJson, downloadFile, USER_AGENT } = require('./download');

// El túnel es playit.gg: la app corre su agente oficial (playitd), que se
// conecta hacia afuera a los servidores de playit. Los jugadores entran por la
// dirección que da playit, así que no hay que tocar el router y la IP de la
// casa no queda a la vista.

const API = 'https://api.playit.gg';
const AGENT_VERSION = 'playit 1.0.12';
const RELEASES = 'https://api.github.com/repos/playit-cloud/playit-agent/releases/latest';
const DASHBOARD_URL = 'https://playit.gg/account/tunnels';

// playit solo publica binarios oficiales para Windows y Linux. El de Mac viene
// incluido con la app, compilado desde su código fuente.
const RELEASE_ASSETS = {
  'win32-x64': 'playit-windows-x86_64-signed.exe',
  'linux-x64': 'playit-linux-amd64',
  'linux-arm64': 'playit-linux-aarch64',
};

const CREATE_ERRORS = {
  RequiresVerifiedAccount: 'playit pide que verifiques el email de tu cuenta antes de crear el túnel.',
  RequiresPlayitPremium: 'playit dice que tu cuenta gratis ya no tiene túneles disponibles.',
  AgentVersionTooOld: 'playit pide una versión más nueva del túnel. Actualizá la app.',
};

class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

async function api(endpoint, body, secret) {
  const res = await fetch(`${API}${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      ...(secret ? { Authorization: `Agent-Key ${secret}` } : {}),
    },
    body: JSON.stringify(body || {}),
  });
  const json = await res.json().catch(() => null);
  if (!json) throw new ApiError(`playit respondió algo inesperado (HTTP ${res.status}).`);
  if (json.status === 'success') return json.data;
  const code = typeof json.data === 'string' ? json.data : (json.data && json.data.message) || json.status;
  throw new ApiError(`playit respondió: ${typeof code === 'string' ? code : JSON.stringify(code)}`, code);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Tunnel extends EventEmitter {
  constructor({ dataDir, binDir }) {
    super();
    this.dir = path.join(dataDir, 'playit');
    this.secretFile = path.join(this.dir, 'secret.txt');
    this.binDir = binDir;
    this.proc = null;
    this.claim = null;
    this.info = {
      linked: false,
      status: 'off',
      address: null,
      publicPort: null,
      bedrockAddress: null,
      bedrockPort: null,
      claimUrl: null,
      error: null,
      dashboardUrl: DASHBOARD_URL,
    };
  }

  state() {
    return { ...this.info };
  }

  update(patch) {
    Object.assign(this.info, patch);
    this.emit('state', this.state());
  }

  async secret() {
    try {
      const secret = (await fs.promises.readFile(this.secretFile, 'utf8')).trim();
      return /^[0-9a-f]+$/i.test(secret) ? secret : null;
    } catch {
      return null;
    }
  }

  async init() {
    const secret = await this.secret();
    this.update({ linked: Boolean(secret) });
    // Si ya hay un túnel creado, muestra su dirección aunque el server esté apagado.
    if (secret) this.refreshAddress(secret).catch(() => {});
    return this.state();
  }

  async refreshAddress(secret) {
    const data = await api('/agents/rundata', {}, secret);
    const tunnel = (data.tunnels || []).find((t) => t.tunnel_type === 'minecraft-java');
    if (tunnel && !this.info.address) {
      this.update({ address: tunnel.custom_domain || tunnel.assigned_domain, publicPort: tunnel.port && tunnel.port.from });
    }
  }

  // Vincula la app con la cuenta de playit: genera un código, la persona lo
  // aprueba en el navegador y playit devuelve la clave del agente.
  async startLink() {
    this.cancelLink();
    const code = crypto.randomBytes(5).toString('hex');
    const claim = { code, cancelled: false };
    this.claim = claim;
    const claimUrl = `https://playit.gg/claim/${code}`;

    await api('/claim/setup', { code, agent_type: 'self-managed', version: AGENT_VERSION });
    this.update({ status: 'linking', claimUrl, error: null });

    this.waitForApproval(claim).catch((err) => {
      if (claim.cancelled) return;
      this.claim = null;
      this.update({ status: 'off', claimUrl: null, error: err.message });
    });
    return claimUrl;
  }

  async waitForApproval(claim) {
    const deadline = Date.now() + 15 * 60 * 1000;
    for (;;) {
      if (claim.cancelled) return;
      if (Date.now() > deadline) throw new Error('Se venció el tiempo para aprobar el túnel. Probá de nuevo.');
      const status = await api('/claim/setup', { code: claim.code, agent_type: 'self-managed', version: AGENT_VERSION }).catch(
        (err) => {
          if (err.code === 'CodeExpired') throw new Error('Se venció el enlace de playit. Probá de nuevo.');
          return null; // Corte de red momentáneo: se reintenta.
        },
      );
      if (status === 'UserRejected') throw new Error('Rechazaste el enlace en playit.');
      if (status === 'UserAccepted') break;
      await sleep(1500);
    }

    let secret = null;
    while (!secret) {
      if (claim.cancelled) return;
      if (Date.now() > deadline) throw new Error('Se venció el tiempo para aprobar el túnel. Probá de nuevo.');
      const res = await api('/claim/exchange', { code: claim.code }).catch((err) => {
        if (err.code === 'UserRejected') throw new Error('Rechazaste el enlace en playit.');
        if (err.code === 'CodeExpired') throw new Error('Se venció el enlace de playit. Probá de nuevo.');
        return null;
      });
      secret = res && res.secret_key;
      if (!secret) await sleep(1500);
    }

    await fs.promises.mkdir(this.dir, { recursive: true });
    await fs.promises.writeFile(this.secretFile, `${secret}\n`, { mode: 0o600 });
    this.claim = null;
    this.update({ linked: true, status: 'off', claimUrl: null, error: null });
  }

  cancelLink() {
    if (!this.claim) return;
    this.claim.cancelled = true;
    this.claim = null;
    this.update({ status: 'off', claimUrl: null });
  }

  async unlink() {
    this.cancelLink();
    await this.stop();
    await fs.promises.rm(this.secretFile, { force: true });
    this.update({ linked: false, status: 'off', address: null, publicPort: null, error: null });
  }

  async binary(onProgress) {
    const key = `${process.platform}-${process.arch}`;
    if (process.platform === 'darwin') {
      const bundled = path.join(this.binDir, key, 'playitd');
      if (fs.existsSync(bundled)) return bundled;
      throw new Error('Esta versión de la app no trae el túnel para Mac con procesador Intel.');
    }
    const asset = RELEASE_ASSETS[key];
    if (!asset) throw new Error(`playit no tiene túnel para este sistema (${key}).`);
    const dest = path.join(this.dir, asset);
    if (fs.existsSync(dest)) return dest;
    const release = await fetchJson(RELEASES);
    const found = (release.assets || []).find((a) => a.name === asset);
    if (!found) throw new Error('No encontré la descarga del túnel en la página oficial de playit.');
    await downloadFile(found.browser_download_url, dest, { onProgress });
    if (process.platform !== 'win32') await fs.promises.chmod(dest, 0o755);
    return dest;
  }

  // Busca el túnel de Minecraft de esta app en la cuenta, o lo crea, y se
  // asegura de que apunte al puerto del server. Devuelve la dirección pública.
  // kind 'java' es el juego de compu (TCP); 'bedrock', el de celular y consola (UDP).
  async ensureTunnel(secret, port, kind = 'java') {
    const type = kind === 'bedrock' ? 'minecraft-bedrock' : 'minecraft-java';
    let created = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      const data = await api('/agents/rundata', {}, secret);
      const tunnel = (data.tunnels || []).find((t) => t.tunnel_type === type);
      if (tunnel) {
        if (tunnel.local_port !== port || tunnel.disabled) {
          await api('/tunnels/update', { tunnel_id: tunnel.id, local_ip: '127.0.0.1', local_port: port, agent_id: data.agent_id, enabled: true }, secret);
        }
        return { address: tunnel.custom_domain || tunnel.assigned_domain, publicPort: tunnel.port && tunnel.port.from };
      }
      const pending = (data.pending || []).some((t) => t.tunnel_type === type);
      // Se crea una sola vez: playit tarda unos segundos en listar el túnel nuevo.
      if (!pending && !created) created = await this.createTunnel(secret, data.agent_id, port, attempt, kind);
      await sleep(2000);
    }
    throw new Error('playit está tardando en asignar la dirección. Probá de nuevo en un minuto.');
  }

  async createTunnel(secret, agentId, port, attempt, kind = 'java') {
    const bedrock = kind === 'bedrock';
    try {
      await api(
        '/tunnels/create',
        {
          name: bedrock ? 'Minecraft Bedrock (Bloque)' : 'Minecraft (Bloque)',
          tunnel_type: bedrock ? 'minecraft-bedrock' : 'minecraft-java',
          port_type: bedrock ? 'udp' : 'tcp',
          port_count: 1,
          origin: { type: 'agent', data: { agent_id: agentId, local_ip: '127.0.0.1', local_port: port } },
          enabled: true,
          alloc: null,
          firewall_id: null,
          proxy_protocol: null,
        },
        secret,
      );
      return true;
    } catch (err) {
      // Recién arrancado, el agente puede tardar unos segundos en registrarse.
      if (err.code !== 'AgentVersionTooOld' || attempt >= 8) throw err;
      return false;
    }
  }

  // sharedSecret: la clave del túnel de un server compartido. Así la dirección
  // es la misma lo prenda quien lo prenda.
  async start(port, onProgress, { sharedSecret, bedrockPort } = {}) {
    if (this.proc) return this.state();
    const secret = sharedSecret || (await this.secret());
    if (!secret) throw new Error('Primero hay que conectar el túnel con tu cuenta de playit.');

    this.usingShared = Boolean(sharedSecret);
    let secretFile = this.secretFile;
    if (sharedSecret) {
      secretFile = path.join(this.dir, 'secret-compartido.txt');
      await fs.promises.mkdir(this.dir, { recursive: true });
      await fs.promises.writeFile(secretFile, `${sharedSecret}\n`, { mode: 0o600 });
      this.update({ address: null, publicPort: null });
    }

    this.update({ status: 'starting', error: null });
    try {
      const binary = await this.binary(onProgress);
      // El agente arranca primero: playit no deja crear túneles hasta que el
      // agente se conectó al menos una vez e informó su versión.
      this.spawnAgent(binary, secretFile);
      const { address, publicPort } = await this.ensureTunnel(secret, port);
      if (!this.proc) throw new Error(this.info.error || 'El túnel se cerró al arrancar.');
      this.update({ status: 'online', address, publicPort, error: null });
      // Bedrock va aparte: si falla, el de compu sigue andando.
      if (bedrockPort) {
        this.ensureTunnel(secret, bedrockPort, 'bedrock')
          .then((b) => this.update({ bedrockAddress: b.address, bedrockPort: b.publicPort }))
          .catch((err) => this.update({ bedrockAddress: null, bedrockError: CREATE_ERRORS[err.code] || err.message }));
      } else {
        this.update({ bedrockAddress: null, bedrockPort: null });
      }
    } catch (err) {
      await this.stop();
      let message = CREATE_ERRORS[err.code] || err.message;
      if (err.code === 'InvalidAgentKey' && sharedSecret) {
        message = 'El túnel compartido ya no funciona. Quien compartió el server tiene que volver a conectar su túnel y compartirlo de nuevo.';
      } else if (err.code === 'InvalidAgentKey') {
        await fs.promises.rm(this.secretFile, { force: true });
        this.update({ linked: false });
        message = 'playit ya no reconoce esta app. Volvé a conectar el túnel.';
      }
      this.update({ status: 'error', error: message });
      throw new Error(message);
    }
    return this.state();
  }

  spawnAgent(binary, secretFile) {
    // El socket de control va en una ruta corta: los sockets de Unix no aceptan
    // rutas largas como la de "Application Support".
    const socket =
      process.platform === 'win32'
        ? '\\\\.\\pipe\\bloque-playitd'
        : path.join('/tmp', `bloque-playitd-${os.userInfo().uid}.sock`);
    const proc = spawn(binary, ['--secret-path', secretFile, '--socket-path', socket], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;

    const watch = (chunk) => {
      const text = chunk.toString();
      this.emit('log', text);
      if (/secret is no longer valid|InvalidAgentKey/.test(text)) {
        this.update({ status: 'error', error: 'playit ya no reconoce esta app. Volvé a conectar el túnel.' });
      } else if (/over the agent limit/.test(text)) {
        this.update({ status: 'error', error: 'Tu cuenta de playit tiene demasiados programas conectados. Borrá alguno en playit.gg.' });
      }
    };
    proc.stdout.on('data', watch);
    proc.stderr.on('data', watch);
    proc.on('error', (err) => {
      if (this.proc === proc) this.proc = null;
      this.update({ status: 'error', error: `No se pudo iniciar el túnel: ${err.message}` });
    });
    proc.on('close', () => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.update({ status: 'error', error: 'El túnel se cerró solo. Apagá y prendé el server para reconectarlo.' });
    });
  }

  stop() {
    // Al terminar un server compartido vuelve a mostrar la dirección propia.
    if (this.usingShared && !this.proc) {
      this.usingShared = false;
      this.update({ address: null, publicPort: null });
      this.secret().then((own) => own && this.refreshAddress(own)).catch(() => {});
    }
    const proc = this.proc;
    if (!proc) {
      if (this.info.status !== 'linking') this.update({ status: 'off' });
      return Promise.resolve();
    }
    this.proc = null;
    return new Promise((resolve) => {
      const force = setTimeout(() => proc.kill('SIGKILL'), 5000);
      proc.once('close', () => {
        clearTimeout(force);
        this.update({ status: 'off' });
        if (this.usingShared) {
          this.usingShared = false;
          this.update({ address: null, publicPort: null });
          this.secret().then((own) => own && this.refreshAddress(own)).catch(() => {});
        }
        resolve();
      });
      proc.kill();
    });
  }
}

module.exports = { Tunnel };
