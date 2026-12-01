const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { EventEmitter } = require('events');
const { fetchJson, downloadFile, USER_AGENT } = require('./download');

// El túnel es playit.gg: la app corre su agente oficial (playitd), que se
// conecta hacia afuera a los servidores de playit. Los jugadores entran por la
// dirección que da playit, así que no hay que tocar el router y la IP de la
// casa no queda a la vista.

const execFileAsync = promisify(execFile);

const API = 'https://api.playit.gg';
const AGENT_VERSION = 'playit 1.0.12';
const RELEASES = 'https://api.github.com/repos/playit-cloud/playit-agent/releases/latest';
// Puerto del chat de voz (Simple Voice Chat), por UDP.
const VOICE_PORT = 24454;
const DASHBOARD_URL = 'https://playit.gg/account/tunnels';

// Windows: el agente ("playitd") oficial y firmado, en una versión fija que se
// verifica con su hash. Ojo: "playit-windows-….exe" (sin la d) es solo el
// programa de consola, no acepta --secret-path y se cierra al instante: las
// versiones de Bloque hasta la 0.4.11 bajaban ese y el túnel nunca conectaba.
const WINDOWS_TAG = 'v2.0.2';
const WINDOWS_X64 = { file: 'playitd-windows-x86_64-signed.exe', sha256: '6e62da9f56a3bcf72e0c62c29e94609c847cc9b110c460f68b20035525985238' };
const WINDOWS_AGENTS = {
  'win32-x64': WINDOWS_X64,
  'win32-arm64': WINDOWS_X64, // Windows en ARM corre programas x64.
  'win32-ia32': { file: 'playitd-windows-x86-signed.exe', sha256: '612f9ffd2b876e18951dd2c8fb87b2e1dd4f4252b45d1829ad4da88e2253ec88' },
};

// El de Mac viene incluido con la app, compilado desde su código fuente.
const RELEASE_ASSETS = {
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
    // Después del reposo, una conexión vieja puede quedar colgada para siempre.
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json().catch(() => null);
  if (!json) throw new ApiError(`playit respondió algo inesperado (HTTP ${res.status}).`);
  if (json.status === 'success') return json.data;
  const code = typeof json.data === 'string' ? json.data : (json.data && json.data.message) || json.status;
  throw new ApiError(`playit respondió: ${typeof code === 'string' ? code : JSON.stringify(code)}`, code);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Errores que no se arreglan reintentando: hace falta que la persona haga algo.
const PERMANENT = new Set(['InvalidAgentKey', 'RequiresVerifiedAccount', 'RequiresPlayitPremium']);
const RETRY_MS = [2000, 5000, 10000, 20000, 30000, 60000];

// Cada túnel de la app: cómo reconocerlo y cómo crearlo.
const KINDS = {
  java: {
    match: (t) => t.tunnel_type === 'minecraft-java',
    body: { name: 'Minecraft (Bloque)', tunnel_type: 'minecraft-java', port_type: 'tcp' },
  },
  bedrock: {
    match: (t) => t.tunnel_type === 'minecraft-bedrock',
    body: { name: 'Minecraft Bedrock (Bloque)', tunnel_type: 'minecraft-bedrock', port_type: 'udp' },
  },
  // Chat de voz: un túnel UDP común, que se reconoce por el nombre.
  voice: {
    match: (t) => /^Voz \(Bloque\)/i.test(t.name || '') && (t.proto || t.port_type) !== 'tcp',
    body: { name: 'Voz (Bloque)', tunnel_type: null, port_type: 'udp' },
  },
};

class Tunnel extends EventEmitter {
  constructor({ dataDir, binDir, fetchApi }) {
    super();
    this.api = fetchApi || api;
    // Qué conexión se pidió (para volver a conectar sola si se corta).
    this.wanted = null;
    this.run = 0;
    this.attempt = 0;
    this.retryTimer = null;
    this.direct = null;
    this.logTail = [];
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
      // playit | directo | tailscale | propia
      mode: 'playit',
      // Nombre propio (por ejemplo, uno de DuckDNS) que se muestra en vez de la dirección.
      alias: null,
      voiceAddress: null,
      voiceError: null,
      reconnecting: false,
    };
  }

  state() {
    const { alias, ...info } = this.info;
    return { ...info, baseAddress: info.address, alias, address: (info.address && alias) || info.address };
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
    const data = await this.api('/agents/rundata', {}, secret);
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

    await this.api('/claim/setup', { code, agent_type: 'self-managed', version: AGENT_VERSION });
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
      const status = await this.api('/claim/setup', { code: claim.code, agent_type: 'self-managed', version: AGENT_VERSION }).catch(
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
      const res = await this.api('/claim/exchange', { code: claim.code }).catch((err) => {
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
    const win = WINDOWS_AGENTS[key];
    if (win) {
      const file = path.join(this.dir, `${WINDOWS_TAG}-${win.file}`);
      if (fs.existsSync(file)) return file;
      await downloadFile(`https://github.com/playit-cloud/playit-agent/releases/download/${WINDOWS_TAG}/${win.file}`, file, { sha256: win.sha256, onProgress });
      // El programa equivocado que bajaban las versiones viejas.
      await fs.promises.rm(path.join(this.dir, 'playit-windows-x86_64-signed.exe'), { force: true }).catch(() => {});
      return file;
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
  // kind 'java' es el juego de compu (TCP); 'bedrock', el de celular y consola
  // (UDP); 'voice', el chat de voz (UDP).
  async ensureTunnel(secret, port, kind = 'java') {
    const { match } = KINDS[kind];
    let created = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      const data = await this.api('/agents/rundata', {}, secret);
      const tunnel = (data.tunnels || []).find(match);
      if (tunnel) {
        if (tunnel.local_port !== port || tunnel.disabled) {
          await this.api('/tunnels/update', { tunnel_id: tunnel.id, local_ip: '127.0.0.1', local_port: port, agent_id: data.agent_id, enabled: true }, secret);
        }
        return this.tunnelAddress(tunnel);
      }
      const pending = (data.pending || []).some(match);
      // Se crea una sola vez: playit tarda unos segundos en listar el túnel nuevo.
      if (!pending && !created) created = await this.createTunnel(secret, data.agent_id, port, attempt, kind);
      await sleep(2000);
    }
    throw new Error('playit está tardando en asignar la dirección. Probá de nuevo en un minuto.');
  }

  tunnelAddress(tunnel) {
    return { address: tunnel.custom_domain || tunnel.assigned_domain, publicPort: tunnel.port && tunnel.port.from };
  }

  // La dirección del chat de voz si el túnel ya existe (se usa antes de prender
  // el server, porque el plugin la lee al arrancar). null si todavía no hay.
  async lookupVoice(sharedSecret) {
    const secret = sharedSecret || (await this.secret());
    if (!secret) return null;
    const data = await this.api('/agents/rundata', {}, secret);
    const tunnel = (data.tunnels || []).find(KINDS.voice.match);
    if (!tunnel) return null;
    const { address, publicPort } = this.tunnelAddress(tunnel);
    return address && publicPort ? `${address}:${publicPort}` : null;
  }

  // "Cambiar la dirección": borra el túnel de Minecraft de la cuenta. Al
  // conectarse de nuevo, playit asigna una dirección nueva.
  async newAddress(sharedSecret) {
    const secret = sharedSecret || (await this.secret());
    if (!secret) throw new Error('Primero hay que conectar el túnel con tu cuenta de playit.');
    const data = await this.api('/agents/rundata', {}, secret);
    const tunnel = (data.tunnels || []).find(KINDS.java.match);
    if (tunnel) await this.api('/tunnels/delete', { tunnel_id: tunnel.id }, secret);
    this.update({ address: null, publicPort: null });
    if (this.wanted && this.wanted.mode === 'playit') await this.restart();
    return this.state();
  }

  async createTunnel(secret, agentId, port, attempt, kind = 'java') {
    try {
      await this.api(
        '/tunnels/create',
        {
          ...KINDS[kind].body,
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

  // Conecta el server con internet. mode: 'playit' (túnel), 'directo' (abre el
  // puerto en el router con UPnP: sin intermediarios, menos ping), 'tailscale'
  // o 'propia' (la persona ya tiene su dirección). sharedSecret: la clave del
  // túnel de un server compartido, para que la dirección sea siempre la misma.
  async start(port, onProgress, options = {}) {
    const key = JSON.stringify([port, options]);
    if (this.wanted && this.wanted.key === key && ['online', 'starting'].includes(this.info.status)) return this.state();
    clearTimeout(this.retryTimer);
    this.wanted = { key, port, onProgress, options, mode: options.mode || 'playit' };
    this.attempt = 0;
    this.update({ alias: options.alias || null, mode: this.wanted.mode, reconnecting: false });
    return this.connect();
  }

  async connect() {
    const run = ++this.run;
    const { wanted } = this;
    if (!wanted) return this.state();
    this.update({ status: 'starting', error: null, voiceError: null });
    await this.killAgent();
    if (run !== this.run) return this.state();
    try {
      if (wanted.mode === 'playit') await this.connectPlayit(wanted, run);
      else await this.connectOther(wanted, run);
      if (run === this.run) this.attempt = 0;
    } catch (err) {
      if (run !== this.run) return this.state();
      await this.killAgent();
      let message = CREATE_ERRORS[err.code] || err.message;
      if (/fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|aborted due to timeout/i.test(message)) message = 'No hay conexión a internet en este momento.';
      if (err.code === 'InvalidAgentKey' && wanted.options.sharedSecret) {
        message = 'El túnel compartido ya no funciona. Quien compartió el server tiene que volver a conectar su túnel y compartirlo de nuevo.';
      } else if (err.code === 'InvalidAgentKey') {
        await fs.promises.rm(this.secretFile, { force: true });
        this.update({ linked: false });
        message = 'playit ya no reconoce esta app. Volvé a conectar el túnel.';
      }
      if (run !== this.run) return this.state();
      this.update({ status: 'error', error: message });
      if (!PERMANENT.has(err.code) && !err.permanent) this.scheduleRetry();
      throw new Error(message);
    }
    return this.state();
  }

  async connectPlayit(wanted, run) {
    const { port, onProgress } = wanted;
    const { sharedSecret, bedrockPort, voicePort } = wanted.options;
    const secret = sharedSecret || (await this.secret());
    if (!secret) {
      const err = new Error('Primero hay que conectar el túnel con tu cuenta de playit.');
      err.permanent = true;
      throw err;
    }
    this.usingShared = Boolean(sharedSecret);
    let { secretFile } = this;
    if (sharedSecret) {
      secretFile = path.join(this.dir, 'secret-compartido.txt');
      await fs.promises.mkdir(this.dir, { recursive: true });
      await fs.promises.writeFile(secretFile, `${sharedSecret}\n`, { mode: 0o600 });
      this.update({ address: null, publicPort: null });
    }
    const binary = await this.binary(onProgress);
    await this.killOrphan();
    if (run !== this.run) return;
    // El agente arranca primero: playit no deja crear túneles hasta que el
    // agente se conectó al menos una vez e informó su versión.
    this.spawnAgent(binary, secretFile);
    const { address, publicPort } = await this.ensureTunnel(secret, port);
    if (run !== this.run) return;
    if (!this.proc) throw new Error(this.info.error || 'El túnel se cerró al arrancar.');
    this.update({ status: 'online', address, publicPort, error: null, reconnecting: false });
    // Bedrock y la voz van aparte: si fallan, el juego de compu sigue andando.
    if (bedrockPort) {
      this.ensureTunnel(secret, bedrockPort, 'bedrock')
        .then((b) => run === this.run && this.update({ bedrockAddress: b.address, bedrockPort: b.publicPort }))
        .catch((err) => this.update({ bedrockAddress: null, bedrockError: CREATE_ERRORS[err.code] || err.message }));
    } else {
      this.update({ bedrockAddress: null, bedrockPort: null });
    }
    if (voicePort) {
      this.ensureTunnel(secret, voicePort, 'voice')
        .then((v) => run === this.run && this.update({ voiceAddress: v.address && v.publicPort ? `${v.address}:${v.publicPort}` : null, voiceError: null }))
        .catch((err) => this.update({ voiceAddress: null, voiceError: CREATE_ERRORS[err.code] || err.message }));
    } else {
      this.update({ voiceAddress: null });
    }
  }

  async connectOther(wanted, run) {
    const { port } = wanted;
    const { mode } = wanted;
    const fail = (text) => {
      const err = new Error(text);
      err.permanent = true;
      return err;
    };
    let address = null;
    let publicPort = port;
    if (mode === 'propia') {
      // Acepta "nombre.com", "nombre.com:25570" o una IP.
      const own = /^([^:\s]+)(?::(\d+))?$/.exec(wanted.options.ownAddress || '');
      if (!own) throw fail('Escribí tu dirección en "Cómo entran tus amigos".');
      [, address] = own;
      publicPort = Number(own[2]) || 25565;
    } else if (mode === 'tailscale') {
      const status = await require('./tailscale').status();
      if (!status.installed) throw fail('Tailscale no está instalado en esta compu. Bajalo gratis de tailscale.com.');
      if (!status.running || !status.ip) throw new Error('Tailscale está instalado pero no conectado. Abrilo e iniciá sesión.');
      address = status.ip;
    } else {
      const { DirectLink } = require('./direct');
      const ports = [{ port, proto: 'TCP' }];
      if (wanted.options.bedrockPort) ports.push({ port: wanted.options.bedrockPort, proto: 'UDP' });
      if (wanted.options.voicePort) ports.push({ port: wanted.options.voicePort, proto: 'UDP' });
      const link = new DirectLink();
      address = await link.open(ports);
      if (run !== this.run) {
        await link.close();
        return;
      }
      this.direct = link;
    }
    if (run !== this.run) return;
    const full = publicPort && publicPort !== 25565 ? `${address}:${publicPort}` : address;
    this.update({ status: 'online', address: full, publicPort: null, error: null, reconnecting: false, bedrockAddress: wanted.options.bedrockPort ? address : null, bedrockPort: wanted.options.bedrockPort || null, voiceAddress: null });
  }

  // Cada intento espera un poco más, hasta un minuto.
  scheduleRetry() {
    if (!this.wanted) return;
    clearTimeout(this.retryTimer);
    const wait = RETRY_MS[Math.min(this.attempt, RETRY_MS.length - 1)];
    this.attempt++;
    this.update({ reconnecting: true });
    this.retryTimer = setTimeout(() => this.connect().catch(() => {}), wait);
  }

  // Vuelve a conectar lo mismo que estaba (después del reposo o de un corte).
  async restart() {
    if (!this.wanted) return this.state();
    clearTimeout(this.retryTimer);
    this.run++;
    this.attempt = 0;
    await this.killAgent();
    return this.connect();
  }

  pidFile() {
    return path.join(this.dir, 'agente.pid');
  }

  // Si Bloque se cerró de golpe, el agente viejo sigue vivo y pelea con el nuevo
  // por el mismo túnel: se lo cierra antes de abrir otro.
  async killOrphan() {
    const pid = Number(await fs.promises.readFile(this.pidFile(), 'utf8').catch(() => 0));
    if (!pid) return;
    await fs.promises.rm(this.pidFile(), { force: true });
    if (!(await processIs(pid, /playitd/i))) return;
    try {
      process.kill(pid);
      await sleep(800);
    } catch {
      // Ya se había cerrado.
    }
  }

  spawnAgent(binary, secretFile) {
    // El socket de control va en una ruta corta: los sockets de Unix no aceptan
    // rutas largas como la de "Application Support". Uno por cada Bloque abierto.
    const socket =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\bloque-playitd-${process.pid}`
        : path.join('/tmp', `bloque-playitd-${os.userInfo().uid}-${process.pid}.sock`);
    this.logTail = [];
    const proc = spawn(binary, ['--secret-path', secretFile, '--socket-path', socket], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    if (proc.pid) fs.promises.writeFile(this.pidFile(), String(proc.pid)).catch(() => {});

    const watch = (chunk) => {
      const text = chunk.toString();
      this.logTail.push(...text.split(/\r?\n/).filter((l) => l.trim()));
      this.logTail = this.logTail.slice(-20);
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
      if (this.proc !== proc) return;
      this.proc = null;
      const blocked = process.platform === 'win32' && /EACCES|EPERM|UNKNOWN|ENOENT/.test(err.code || '');
      this.update({ status: 'error', error: `No se pudo iniciar el túnel: ${err.message}.${blocked ? ' Puede haberlo bloqueado el antivirus: permití "playitd" en Seguridad de Windows.' : ''}` });
    });
    proc.on('close', (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      const last = this.logTail.filter((l) => /error|fail|denied|unexpected/i.test(l)).slice(-1)[0];
      this.update({ status: 'error', error: `El túnel se cortó${code ? ` (código ${code})` : ''}. Lo estoy reconectando…${last ? ` Detalle: ${last.slice(0, 160)}` : ''}` });
      // Si todavía estaba conectando, connect() se entera solo y reintenta.
      if (this.wanted && this.wanted.mode === 'playit' && this.info.address) {
        this.run++;
        this.scheduleRetry();
      }
    });
  }

  // Cierra el agente (o los puertos abiertos) sin olvidar qué se quería conectar.
  async killAgent() {
    const { proc, direct } = this;
    this.proc = null;
    this.direct = null;
    if (direct) await direct.close().catch(() => {});
    if (!proc || proc.exitCode !== null || proc.signalCode) return;
    await new Promise((resolve) => {
      const force = setTimeout(() => {
        proc.kill('SIGKILL');
        setTimeout(resolve, 1000);
      }, 5000);
      proc.once('close', () => {
        clearTimeout(force);
        resolve();
      });
      proc.kill();
    });
    await fs.promises.rm(this.pidFile(), { force: true }).catch(() => {});
  }

  async stop() {
    clearTimeout(this.retryTimer);
    const wasOther = this.info.mode !== 'playit';
    this.wanted = null;
    this.run++;
    await this.killAgent();
    // Si mientras se cerraba se pidió otra conexión, no se pisa su estado.
    if (this.wanted) return;
    if (this.info.status !== 'linking') this.update({ status: 'off', reconnecting: false, voiceAddress: null, mode: 'playit', alias: null });
    // Al terminar un server compartido (o sin playit) vuelve a mostrar la dirección propia.
    if (this.usingShared || wasOther) {
      this.usingShared = false;
      this.update({ address: null, publicPort: null });
      this.secret().then((own) => own && this.refreshAddress(own)).catch(() => {});
    }
  }
}

// ¿El proceso con ese número sigue vivo y es el programa esperado?
async function processIs(pid, pattern) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const { stdout } =
      process.platform === 'win32'
        ? await execFileAsync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true })
        : await execFileAsync('ps', ['-p', String(pid), '-o', 'command=']);
    return pattern.test(stdout);
  } catch {
    return false;
  }
}

module.exports = { Tunnel, VOICE_PORT, WINDOWS_AGENTS, WINDOWS_TAG, processIs };
