const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { ensureJava } = require('./java');
const { downloadFile } = require('./download');
const { JAR_FILE } = require('./servers');
const { isPaperLike } = require('./versions');
const { processIs } = require('./tunnel');

const MAX_LOG_LINES = 2000;
let quietCounter = 0;
// Guardar un mundo grande puede tardar más de un minuto: cerrarlo a la fuerza
// antes de que termine es perder lo último que hicieron los jugadores.
const STOP_TIMEOUT_MS = 150000;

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
  if (isPaperLike(meta) || !meta.releaseTime) return args;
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

// Recolector de basura ZGC: pausas casi nulas, a cambio de un poco más de
// memoria y procesador. Rinde en compus con varios núcleos y memoria de sobra.
const ZGC_FLAGS = ['-XX:+IgnoreUnrecognizedVMOptions', '-XX:+UseZGC', '-XX:+ZGenerational', '-XX:+DisableExplicitGC', '-XX:+PerfDisableSharedMem'];

// Qué Java y qué recolector usa el server: el que eligió la prueba automática
// (javaOverride), el que se está probando ahora (trial) o el normal.
function javaChoice(meta, trial) {
  let pick = trial || meta.javaOverride || null;
  // Un amigo pudo haber cambiado la versión del juego: con un Java más viejo que
  // el que pide, el server no arranca.
  if (pick && pick.major && pick.major < (meta.javaMajor === 16 ? 17 : meta.javaMajor)) pick = null;
  const major = pick && pick.major ? pick.major : meta.javaMajor;
  const gc = pick && pick.gc ? pick.gc : 'g1';
  return { major, gc };
}

function gcFlags(major, gc) {
  if (gc === 'zgc' && major >= 21) return ZGC_FLAGS;
  return major >= 11 ? GC_FLAGS : ['-XX:+UseG1GC'];
}

// Parámetros de Java propios de cada server (por ejemplo, los que pone la
// optimización automática). Solo se aceptan opciones -X y -D.
function extraJavaArgs(meta) {
  return (Array.isArray(meta.javaArgs) ? meta.javaArgs : []).filter((a) => /^-(X|D)[\w.:+=-]+$/.test(a));
}

// Mensajes de chat de los jugadores, con o sin la marca "[Not Secure]" de las
// versiones nuevas cuando el server no verifica los mensajes.
function parseChat(text) {
  const match = /\]:? (?:\[Not Secure\] )?<([A-Za-z0-9_.]{1,17})> (.*)$/.exec(text);
  if (match) return { name: match[1], text: match[2], at: new Date().toISOString() };
  const server = /\]:? \[(Server|Rcon)\] (.*)$/.exec(text);
  if (server) return { name: null, text: server[2], at: new Date().toISOString() };
  return null;
}

function portIsFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, '0.0.0.0');
  });
}

// Por qué se cayó, en palabras simples, según lo último que escribió.
const CRASH_CAUSES = [
  [/OutOfMemoryError|Terminating due to java\.lang\.OutOfMemory/i, 'se quedó sin memoria. Dale más RAM en Ajustes o sacá algún mod o plugin.'],
  [/There is insufficient memory for the Java Runtime/i, 'la compu no tiene memoria libre. Cerrá programas o bajá la RAM del server.'],
  [/FAILED TO BIND TO PORT|Address already in use/i, 'el puerto ya lo usa otro programa.'],
  [/UnsupportedClassVersionError/i, 'un mod o plugin necesita una versión más nueva de Java.'],
  [/Incompatible mods found|Mod resolution failed|Missing or unsupported mandatory dependencies|ModResolutionException/i, 'hay mods incompatibles o a los que les falta otro mod. Tocá "Revisar mods".'],
  [/A single server tick took|server has stopped responding/i, 'se quedó trabado más de un minuto (pasa al volver del reposo o con un mod muy pesado).'],
  [/No space left on device|not enough space on the disk/i, 'no queda espacio en el disco.'],
  [/Failed to load (datapacks|registries)/i, 'un datapack no anda con esta versión de Minecraft.'],
  [/session\.lock|already locked|is locked by another/i, 'el mundo está abierto en otro programa (¿quedó otro server prendido?).'],
];

function crashReason(lines) {
  const text = lines.slice(-250).map((l) => l.text).join('\n');
  const found = CRASH_CAUSES.find(([re]) => re.test(text));
  return found ? found[1] : null;
}

// Si Bloque se cerró de golpe, el Java del server puede haber quedado prendido
// solo: ocupa el puerto y el mundo, y no deja volver a prender. Se lo cierra
// (guardando el mundo) antes de empezar.
async function closeOrphan(dataDir) {
  const file = path.join(dataDir, 'server.pid');
  const data = await fs.promises.readFile(file, 'utf8').then(JSON.parse).catch(() => null);
  if (!data || !data.pid) return false;
  const alive = () => processIs(data.pid, /java/i);
  const ours = await alive();
  if (ours) {
    try {
      process.kill(data.pid); // En Mac y Linux, Java guarda el mundo antes de cerrarse.
    } catch {
      // Ya se cerró.
    }
    for (let i = 0; i < 90 && (await alive()); i++) await new Promise((r) => setTimeout(r, 1000));
  }
  await fs.promises.rm(file, { force: true });
  return ours;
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
    this.startedAt = null;
    // Líneas que el server escribe como respuesta a comandos que manda la app
    // por su cuenta (por ejemplo, para medir el rendimiento): no se muestran.
    this.quiet = [];
  }

  state() {
    return { serverId: this.serverId, status: this.status, players: [...this.players].sort(), startedAt: this.startedAt, java: this.java || null };
  }

  pid() {
    return this.proc ? this.proc.pid : null;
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

  // options.trial: { major, gc } para probar otra configuración de Java.
  async start(id, options = {}) {
    if (this.proc) {
      throw new Error(this.serverId === id ? 'Ese server ya está prendido.' : 'Ya hay otro server prendido. Apagalo primero.');
    }
    const meta = await this.store.get(id);
    await closeOrphan(this.store.dataDir).catch(() => {});
    if (!meta.eulaAccepted) throw new Error('Primero hay que aceptar el EULA de Minecraft.');
    if (!(await portIsFree(meta.port))) {
      throw new Error(`El puerto ${meta.port} ya está en uso. ¿Hay otro server de Minecraft abierto en esta compu?`);
    }

    const dir = this.store.dir(id);
    this.serverId = id;
    this.lines = [];
    this.players.clear();
    this.quiet = [];
    this.startedAt = new Date().toISOString();
    this.java = javaChoice(meta, options.trial);
    this.setStatus('starting');

    try {
      const { major, gc } = this.java;
      const java = await ensureJava(this.store.dataDir, major);
      const startMb = Math.min(1024, meta.ramMb);
      const args = [
        `-Xms${startMb}M`,
        `-Xmx${meta.ramMb}M`,
        ...gcFlags(major, gc),
        ...extraJavaArgs(meta),
        ...(await log4jArgs(meta, dir)),
        // Sin memoria, Java queda "vivo" pero roto: mejor que se cierre y Bloque lo reinicie.
        '-XX:+ExitOnOutOfMemoryError',
        '-Dfile.encoding=UTF-8',
        ...launchArgs(meta),
      ];
      const javaNote = major !== meta.javaMajor || gc !== 'g1' ? `, Java ${major}${gc === 'zgc' ? ' con ZGC' : ''}` : '';
      this.pushLine(`Prendiendo ${meta.name} (${meta.type} ${meta.mcVersion}, ${meta.ramMb} MB de RAM${javaNote})...`, 'info');
      this.proc = spawn(java, args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.crashReason = null;
      if (this.proc.pid) fs.promises.writeFile(path.join(this.store.dataDir, 'server.pid'), JSON.stringify({ pid: this.proc.pid, id })).catch(() => {});
      // Si el server se cierra justo cuando se le manda un comando, escribir
      // falla con EPIPE: se ignora en vez de tirar abajo la app.
      this.proc.stdin.on('error', () => {});
    } catch (err) {
      this.serverId = null;
      this.startedAt = null;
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
      this.quiet = [];
      fs.promises.rm(path.join(this.store.dataDir, 'server.pid'), { force: true }).catch(() => {});
      const crashed = !stopRequested && code !== 0;
      this.crashReason = crashed ? crashReason(this.lines) : null;
      this.pushLine(
        crashed ? `El server se cerró solo (código ${code})${this.crashReason ? `: ${this.crashReason}` : '. Revisá los mensajes de arriba.'}` : 'Server apagado.',
        crashed ? 'err' : 'info',
      );
      this.setStatus(crashed ? 'crashed' : 'stopped');
    });
  }

  handleLine(text, kind) {
    const quiet = this.takeQuiet(text);
    if (quiet) {
      this.emit('quiet', { text, tag: quiet.tag });
      return;
    }
    this.pushLine(text, kind);
    if (this.status === 'starting' && /Done \(\d/.test(text)) {
      this.setStatus('running');
      return;
    }
    // Velocity (la red de servers) avisa distinto cuando alguien entra o sale.
    // Desde el principio de la línea: escribir "]: Fulano joined the game" en el
    // chat no puede hacer aparecer a nadie. Paper 26 les pone "System chat: " adelante.
    const joined = /^(?:\[[^\]]*\] ?)+:? (?:System chat: )?([^\s<>[\]]+) joined the game$/.exec(text) || /\[connected player\] ([^\s(]+) \([^)]*\) has connected/.exec(text);
    const left = /^(?:\[[^\]]*\] ?)+:? (?:System chat: )?([^\s<>[\]]+) left the game$/.exec(text) || /\[connected player\] ([^\s(]+) \([^)]*\) has disconnected/.exec(text);
    if (joined) this.players.add(joined[1]);
    else if (left) this.players.delete(left[1]);
    if (joined || left) {
      this.emit('state', this.state());
      this.emit(joined ? 'join' : 'leave', (joined || left)[1]);
      return;
    }
    const chat = parseChat(text);
    if (chat) this.emit('chat', chat);
  }

  // Busca si la línea es la respuesta a un comando silencioso.
  takeQuiet(text) {
    const now = Date.now();
    this.quiet = this.quiet.filter((q) => q.until > now);
    const index = this.quiet.findIndex((q) => q.pattern.test(text));
    if (index === -1) return null;
    const [entry] = this.quiet.splice(index, 1);
    if (entry.lines > 1) this.quiet.push({ ...entry, lines: entry.lines - 1 });
    return entry;
  }

  // Manda un comando sin mostrarlo en la consola, y esconde las respuestas que
  // coinciden con el patrón. Devuelve las líneas de respuesta.
  quietCommand(command, pattern, { lines = 1, timeoutMs = 4000 } = {}) {
    if (!this.proc || this.status !== 'running') return Promise.resolve([]);
    const tag = `q${++quietCounter}`;
    const collected = [];
    return new Promise((resolve) => {
      const entry = { pattern, lines, until: Date.now() + timeoutMs, tag };
      const onQuiet = (line) => {
        if (line.tag !== tag || !pattern.test(line.text)) return;
        collected.push(line.text);
        if (collected.length >= lines) finish();
      };
      const finish = () => {
        clearTimeout(timer);
        this.off('quiet', onQuiet);
        resolve(collected);
      };
      const timer = setTimeout(finish, timeoutMs);
      this.on('quiet', onQuiet);
      this.quiet.push(entry);
      this.proc.stdin.write(`${String(command).replace(/[\r\n]+/g, ' ')}\n`);
    });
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

  sendCommand(command, { echo = true } = {}) {
    if (!this.proc) throw new Error('El server no está prendido.');
    const clean = String(command).replace(/[\r\n]+/g, ' ').replace(/^\//, '').trim();
    if (!clean) return;
    if (echo) this.pushLine(`> ${clean}`, 'in');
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

module.exports = { crashReason, closeOrphan, ServerRunner, launchArgs, parseChat, portIsFree, javaChoice, gcFlags, extraJavaArgs, log4jArgs };
