const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { ensureJava } = require('./java');
const { downloadFile } = require('./download');
const { JAR_FILE } = require('./servers');

const MAX_LOG_LINES = 2000;
const STOP_TIMEOUT_MS = 30000;

// Parámetros de recolección de basura recomendados para servers de Minecraft
// (los "flags de Aikar"), que evitan los tirones cada vez que Java libera memoria.
const GC_FLAGS = [
  '-XX:+IgnoreUnrecognizedVMOptions',
  '-XX:+UseG1GC',
  '-XX:+ParallelRefProcEnabled',
  '-XX:MaxGCPauseMillis=200',
  '-XX:+UnlockExperimentalVMOptions',
  '-XX:+DisableExplicitGC',
  '-XX:G1NewSizePercent=30',
  '-XX:G1MaxNewSizePercent=40',
  '-XX:G1HeapRegionSize=8M',
  '-XX:G1ReservePercent=20',
  '-XX:G1HeapWastePercent=5',
  '-XX:G1MixedGCCountTarget=4',
  '-XX:InitiatingHeapOccupancyPercent=15',
  '-XX:G1MixedGCLiveThresholdPercent=90',
  '-XX:G1RSetUpdatingPauseTimePercent=5',
  '-XX:SurvivorRatio=32',
  '-XX:+PerfDisableSharedMem',
  '-XX:MaxTenuringThreshold=1',
];

// Las versiones de Minecraft anteriores a la 1.18.1 traen la falla "Log4Shell",
// que deja ejecutar código en el server con solo mandar un mensaje de chat.
// Mojang publicó estas configuraciones para taparla según la época de la versión.
const LOG4J_FIXES = [
  { from: '2013-10-01', until: '2017-06-02', file: 'log4j2_17-111.xml', sha1: '4bb89a97a66f350bc9f73b3ca8509632682aea2e' },
  { from: '2017-06-02', until: '2021-06-08', file: 'log4j2_112-116.xml', sha1: '02937d122c86ce73319ef9975b58896fc1b491d1' },
];

async function log4jArgs(meta, dir) {
  const args = ['-Dlog4j2.formatMsgNoLookups=true'];
  // Paper ya corrigió la falla en sus propias versiones y usa su propia
  // configuración de consola, así que ahí no se pisa.
  if (meta.type === 'paper' || !meta.releaseTime) return args;
  const released = Date.parse(meta.releaseTime);
  const fix = LOG4J_FIXES.find((f) => released >= Date.parse(f.from) && released < Date.parse(f.until));
  if (!fix) return args;
  const dest = path.join(dir, fix.file);
  if (!fs.existsSync(dest)) {
    await downloadFile(`https://launcher.mojang.com/v1/objects/${fix.sha1}/${fix.file}`, dest, { sha1: fix.sha1 });
  }
  args.push(`-Dlog4j.configurationFile=${fix.file}`);
  return args;
}

// Cómo se arranca el server: con un .jar, o (Forge y NeoForge modernos) con el
// archivo de argumentos que deja su instalador.
function launchArgs(meta) {
  const launch = meta.launch || {};
  if (launch.unixArgs) return [`@${process.platform === 'win32' ? launch.winArgs : launch.unixArgs}`, 'nogui'];
  return ['-jar', launch.jar || JAR_FILE, 'nogui'];
}

function portIsFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, '0.0.0.0');
  });
}

// Maneja el proceso del server que está prendido. Solo corre uno a la vez,
// porque todos comparten el mismo puerto y el mismo túnel.
class ServerRunner extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.proc = null;
    this.serverId = null;
    this.status = 'stopped';
    this.lines = [];
    this.players = new Set();
    this.stopTimer = null;
  }

  state() {
    return { serverId: this.serverId, status: this.status, players: [...this.players].sort() };
  }

  setStatus(status) {
    this.status = status;
    this.emit('state', this.state());
  }

  pushLine(text, kind = 'out') {
    const line = { text, kind };
    this.lines.push(line);
    if (this.lines.length > MAX_LOG_LINES) this.lines.shift();
    this.emit('line', line);
  }

  async start(id) {
    if (this.proc) {
      throw new Error(this.serverId === id ? 'Ese server ya está prendido.' : 'Ya hay otro server prendido. Apagalo primero.');
    }
    const meta = await this.store.get(id);
    if (!meta.eulaAccepted) throw new Error('Primero hay que aceptar el EULA de Minecraft.');
    if (!(await portIsFree(meta.port))) {
      throw new Error(`El puerto ${meta.port} ya está en uso. ¿Hay otro server de Minecraft abierto en esta compu?`);
    }

    const dir = this.store.dir(id);
    this.serverId = id;
    this.lines = [];
    this.players.clear();
    this.setStatus('starting');

    try {
      const java = await ensureJava(this.store.dataDir, meta.javaMajor);
      const startMb = Math.min(1024, meta.ramMb);
      const args = [
        `-Xms${startMb}M`,
        `-Xmx${meta.ramMb}M`,
        ...(meta.javaMajor >= 11 ? GC_FLAGS : ['-XX:+UseG1GC']),
        ...(await log4jArgs(meta, dir)),
        '-Dfile.encoding=UTF-8',
        ...launchArgs(meta),
      ];
      this.pushLine(`Prendiendo ${meta.name} (${meta.type} ${meta.mcVersion}, ${meta.ramMb} MB de RAM)...`, 'info');
      this.proc = spawn(java, args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      this.serverId = null;
      this.setStatus('stopped');
      throw err;
    }

    const proc = this.proc;
    let stopRequested = false;
    proc.stopRequested = () => {
      stopRequested = true;
    };

    const attach = (stream, kind) => {
      let buffer = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        buffer += chunk;
        const parts = buffer.split(/\r?\n/);
        buffer = parts.pop();
        for (const text of parts) this.handleLine(text, kind);
      });
      stream.on('end', () => {
        if (buffer) this.handleLine(buffer, kind);
      });
    };
    attach(proc.stdout, 'out');
    attach(proc.stderr, 'err');

    proc.on('error', (err) => {
      this.pushLine(`No se pudo iniciar Java: ${err.message}`, 'err');
    });
    proc.on('close', (code) => {
      clearTimeout(this.stopTimer);
      this.proc = null;
      this.players.clear();
      const crashed = !stopRequested && code !== 0;
      this.pushLine(
        crashed ? `El server se cerró solo (código ${code}). Revisá los mensajes de arriba.` : 'Server apagado.',
        crashed ? 'err' : 'info',
      );
      this.setStatus(crashed ? 'crashed' : 'stopped');
    });
  }

  handleLine(text, kind) {
    this.pushLine(text, kind);
    if (this.status === 'starting' && /Done \(\d/.test(text)) {
      this.setStatus('running');
      return;
    }
    const joined = /\]:? ([^\s<>[\]]+) joined the game$/.exec(text);
    const left = /\]:? ([^\s<>[\]]+) left the game$/.exec(text);
    if (joined) this.players.add(joined[1]);
    else if (left) this.players.delete(left[1]);
    if (joined || left) this.emit('state', this.state());
  }

  // Espera a que el server escriba una línea que coincida (por ejemplo, la
  // confirmación de que guardó el mundo).
  waitForLine(pattern, timeoutMs) {
    return new Promise((resolve, reject) => {
      const onLine = (line) => {
        if (!pattern.test(line.text)) return;
        cleanup();
        resolve(line.text);
      };
      const onState = (state) => {
        if (state.status !== 'stopped' && state.status !== 'crashed') return;
        cleanup();
        reject(new Error('El server se apagó antes de terminar.'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('El server no confirmó que guardó el mundo.'));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.off('line', onLine);
        this.off('state', onState);
      };
      this.on('line', onLine);
      this.on('state', onState);
    });
  }

  sendCommand(command) {
    if (!this.proc) throw new Error('El server no está prendido.');
    const clean = String(command).replace(/[\r\n]+/g, ' ').replace(/^\//, '').trim();
    if (!clean) return;
    this.pushLine(`> ${clean}`, 'in');
    this.proc.stdin.write(`${clean}\n`);
  }

  // Le pide al server que guarde el mundo y se cierre. Si no responde en un
  // rato, lo cierra a la fuerza.
  stop() {
    if (!this.proc) return Promise.resolve();
    const proc = this.proc;
    proc.stopRequested();
    if (this.status !== 'stopping') {
      this.setStatus('stopping');
      proc.stdin.write('stop\n');
      this.stopTimer = setTimeout(() => proc.kill(), STOP_TIMEOUT_MS);
    }
    return new Promise((resolve) => proc.once('close', resolve));
  }
}

module.exports = { ServerRunner, launchArgs };
