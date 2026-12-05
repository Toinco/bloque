const crypto = require('crypto');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, shell, clipboard, dialog, Notification, Tray, Menu, nativeImage, powerSaveBlocker, powerMonitor } = require('electron');
const { ServerStore } = require('./core/servers');
const { ServerRunner } = require('./core/runner');
const { Tunnel } = require('./core/tunnel');
const { listVersions, SERVER_TYPES, compareMc } = require('./core/versions');
const { pingServer } = require('./core/ping');
const { Players } = require('./core/players');
const { Backups, worldFolders } = require('./core/backups');
const { healthCommands, healthSupported } = require('./core/health');
const { Shared } = require('./core/shared');
const { Settings } = require('./core/settings');
const { Activity } = require('./core/activity');
const { Monitor } = require('./core/monitor');
const { Worlds } = require('./core/world');
const { Updater, runSelfInstall, INSTALL_ENV } = require('./core/updater');
const { GithubAccess } = require('./core/github');
const { Invites } = require('./core/invites');
const { playerStats } = require('./core/stats');
const { diagnose } = require('./core/diagnose');
const disk = require('./core/disk');
const tools = require('./core/tools');
const modpacks = require('./core/modpacks');
const { prepareClient, writeGroupExtras, readGroupExtras } = require('./core/client');
const personal = require('./core/personal');
const { addLocalFiles, checkCompat, search: searchAddons, installDatapack, listDatapacks, removeDatapack, resourcePackInfo, updateAll, supportsAddons } = require('./core/addons');
const texturepacks = require('./core/texturepacks');
const { createFeatures } = require('./features');
const { isProxy } = require('./core/versions');
const applog = require('./core/applog');
// En Windows, sin esto las notificaciones salen como "electron.app.Bloque".
// Es el mismo identificador que usa el acceso directo del instalador.
if (process.platform === 'win32') app.setAppUserModelId('app.bloque.server');
const { Awake } = require('./core/awake');
const { P2P, parseCode } = require('./core/p2p');
const ddns = require('./core/ddns');
const voice = require('./core/voice');
const roles = require('./core/roles');
const { DirectLink, privateIp, publicIp } = require('./core/direct');
const chatwire = require('./core/chatwire');

app.setName('Bloque');
// Para probar sin tocar los servers de verdad: BLOQUE_DATA_DIR=/otra/carpeta npm start
if (process.env.BLOQUE_DATA_DIR) app.setPath('userData', process.env.BLOQUE_DATA_DIR);

// Un solo Bloque abierto por compu. Si quedó en la bandeja y lo abren de nuevo,
// se muestra el que ya estaba: dos a la vez se pelean por el puerto y el túnel.
// Salvo que esta sea la versión nueva abierta solo para instalarse (Windows):
// entonces no abre ventanas, se instala encima de la vieja y la abre.
const selfInstall = process.platform === 'win32' && process.env[INSTALL_ENV];
if (selfInstall) {
  app.whenReady()
    .then(() => runSelfInstall(selfInstall))
    .catch(() => {})
    .then(() => app.exit(0));
}
const onlyOne = !selfInstall && app.requestSingleInstanceLock();
if (!onlyOne && !selfInstall) app.exit(0);
app.on('second-instance', () => {
  if (store) showWindow();
});

// Un error inesperado no tiene que tirar abajo la app (ni el server con ella).
process.on('uncaughtException', (err) => applog.log('error', (err && err.stack) || err));
process.on('unhandledRejection', (err) => applog.log('error', (err && err.stack) || err));

const EXTERNAL_LINKS = {
  eula: 'https://aka.ms/MinecraftEULA',
  playit: 'https://playit.gg/account/tunnels',
  curseforge: 'https://console.curseforge.com/',
  launcher: 'https://www.minecraft.net/download',
  duckdns: 'https://www.duckdns.org/',
  // Ahí está "Share…" en esta compu: da un link para que cada amigo la sume a su Tailscale.
  tailscaleShare: 'https://login.tailscale.com/admin/machines',
};

const SHARED_POLL_MS = 20000;
const UPDATE_CHECK_MS = 10 * 60 * 1000;
const AUTOMATION_MS = 15000;
const MAX_CHAT = 300;

let win = null;
let tray = null;
let store = null;
let runner = null;
let tunnel = null;
let players = null;
let backups = null;
let shared = null;
let settings = null;
let activity = null;
let monitor = null;
let worlds = null;
let updater = null;
let github = null;
let gateWin = null;
let features = null;
let awake = null;
let p2p = null;
let binDir = null;
// Trabajo que sigue al apagar el server (backup y, si es compartido, subirlo).
// La app espera a que termine antes de cerrarse.
let pendingWork = Promise.resolve();
// Lo último que disparó el server al cambiar de estado (por ejemplo, al apagarse).
let stateWork = Promise.resolve();
// Server que se está por prender: todavía trae el mundo o baja Java, así que
// aún no hay proceso.
let startingId = null;
let startWork = Promise.resolve();
let checkRun = 0;
let appQuitting = false;
// Cerrar sin preguntar por el mundo que todavía no le llegó a nadie.
let quitAnyway = false;
// Reinicio en curso (programado, o porque el server se cayó): el server se
// apaga y se vuelve a prender sin soltar el túnel ni el server compartido.
let restarting = null;
const crashTimes = new Map();
// Lo que se sabe del server que está prendido (automatizaciones, pregenerado).
let session = null;
const chats = new Map();
let sharedStatuses = {};

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) return item.address;
    }
  }
  return null;
}

function ramInfo() {
  const totalMb = Math.floor(os.totalmem() / 1024 / 1024);
  // Deja al menos 4 GB para el sistema y para el Minecraft de quien hostea.
  const maxMb = Math.max(2048, Math.floor((totalMb - 4096) / 512) * 512);
  const recommendedMb = Math.min(maxMb, Math.max(2048, Math.floor(totalMb / 4 / 512) * 512));
  return { totalMb, maxMb, recommendedMb };
}

// ---------- Avisos ----------

function notify(title, body, { onClick } = {}) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, silent: false });
  n.on('click', () => {
    showWindow();
    if (onClick) onClick();
  });
  n.show();
}

// Primer nombre de quien usa esta compu ("Thiago (MacBook)" -> "Thiago").
async function myShortName() {
  const me = await shared.me();
  return me.name.replace(/\s*\(.*\)\s*$/, '') || me.name;
}

// Mensajes al canal de Discord del grupo, si cargaron un webhook.
function discord(meta, content) {
  const url = meta && meta.discordWebhook;
  if (!url || !/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(url)) return;
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'Bloque', content: String(content).slice(0, 1900) }),
  }).catch(() => {});
}

// ---------- Túnel y comprobación pública ----------

// Cuando el server y el túnel están arriba, consulta la dirección pública como
// lo haría el juego de un amigo, para confirmar que se puede entrar desde afuera.
function pingableAddress() {
  // Con el puerto explícito la comprobación no depende de que el DNS de esta
  // red resuelva los registros SRV.
  const { baseAddress: domain, publicPort } = tunnel.state();
  return domain && publicPort ? `${domain}:${publicPort}` : domain;
}

// La conexión directa no se puede probar desde adentro de la casa (muchos
// routers no dejan): se le pregunta a una página pública que consulta servers.
async function externalCheck(address) {
  const res = await fetch(`https://api.mcsrvstat.us/3/${encodeURIComponent(address)}`, { headers: { 'User-Agent': 'Bloque' }, signal: AbortSignal.timeout(15000) });
  const data = await res.json();
  if (!data.online) throw new Error('No respondió desde afuera.');
  return { ms: null, motd: ((data.motd && data.motd.clean) || []).join(' ') };
}

async function checkPublicAddress() {
  const run = ++checkRun;
  const address = pingableAddress();
  const direct = tunnel.state().mode === 'directo';
  const { serverId } = runner.state();
  if (!address || !serverId) return;
  const meta = await store.get(serverId).catch(() => null);
  send('tunnel:check', { status: 'checking' });

  let last = { status: 'failed', error: 'No respondió.' };
  // playit tarda cerca de medio minuto en activar el túnel después de conectarse.
  for (let attempt = 0; attempt < 15; attempt++) {
    if (run !== checkRun || runner.state().status !== 'running' || tunnel.state().status !== 'online') return;
    try {
      const result = direct ? await externalCheck(address) : await pingServer(address);
      const ours = meta && (direct || result.motd.includes(meta.name));
      last = { status: ours ? 'ok' : 'unsure', ms: result.ms };
      if (ours) break;
    } catch (err) {
      last = { status: 'failed', error: err.message };
    }
    if (direct && attempt >= 2) break;
    await new Promise((resolve) => setTimeout(resolve, direct ? 20000 : 4000));
  }
  if (run === checkRun) send('tunnel:check', last);
}

function maybeCheck() {
  if (runner.state().status === 'running' && tunnel.state().status === 'online') {
    checkPublicAddress().catch(() => {});
  } else {
    checkRun++;
    send('tunnel:check', { status: 'idle' });
  }
}

// Cómo entran los amigos a este server desde esta compu (Ajustes → Conexión).
// Si el grupo tiene túnel compartido, manda ese: así la dirección es la misma
// la prenda quien la prenda (Tailscale o "directo" dan una por compu).
function connectionOf(meta, sharedSecret) {
  const conn = { mode: 'tailscale', own: '', duckdns: null, ...(meta.connection || {}) };
  return sharedSecret ? { ...conn, mode: 'playit', group: true } : conn;
}

async function startTunnel(meta, sharedSecret) {
  const conn = connectionOf(meta, sharedSecret);
  if (conn.mode === 'playit' && !sharedSecret && !tunnel.state().linked) return;
  const progress = (received, total) => send('install:progress', { step: 'tunnel', received, total });
  const dir = store.dir(meta.id);
  const voicePort = (await voice.installed(dir, meta).catch(() => false)) ? await voice.port(dir, meta) : null;
  await tunnel
    .start(meta.port, progress, {
      mode: conn.mode,
      sharedSecret: conn.mode === 'playit' ? sharedSecret || null : null,
      bedrockPort: meta.bedrock ? tools.BEDROCK_PORT : null,
      voicePort,
      ownAddress: conn.mode === 'propia' ? conn.own : null,
    })
    .catch((err) => applog.log('tunel', err.message));
}

// El chat de voz tiene que saber su dirección pública antes de que arranque el
// server (el plugin la lee una sola vez).
async function prepareVoice(meta, sharedSecret) {
  const dir = store.dir(meta.id);
  if (!(await voice.installed(dir, meta).catch(() => false))) return;
  if (connectionOf(meta, sharedSecret).mode !== 'playit') {
    await voice.setHost(dir, meta, null);
    return;
  }
  const address = await tunnel.lookupVoice(sharedSecret).catch(() => null);
  if (address) await voice.setHost(dir, meta, address);
}

// Cuando playit asigna la dirección de la voz con el server ya prendido (la
// primera vez), se guarda y se reinicia si no hay nadie jugando.
async function onVoiceAddress(address) {
  const { serverId, status, players: online } = runner.state();
  if (!address || !serverId || !runner.proc) return;
  const meta = await store.get(serverId).catch(() => null);
  if (!meta || !(await voice.setHost(store.dir(serverId), meta, address).catch(() => false))) return;
  if (status === 'running' && !online.length) {
    runner.pushLine('El chat de voz ya tiene dirección pública. Reinicio el server para activarlo (no hay nadie jugando).', 'info');
    restartServer(serverId, 'voice').catch(() => {});
  } else {
    runner.pushLine('El chat de voz ya tiene dirección pública. Se activa la próxima vez que reinicies el server.', 'info');
    notify('Chat de voz listo', 'Reiniciá el server cuando puedan para que se escuchen.');
  }
}

// Nombre propio (DuckDNS): apenas hay dirección, se apunta el nombre ahí.
let ddnsDone = '';
async function updateName(state) {
  const { serverId } = runner.state();
  if (state.status !== 'online' || !state.baseAddress || !serverId || !runner.proc) return;
  const meta = await store.get(serverId).catch(() => null);
  const conn = meta && connectionOf(meta);
  if (!conn || !conn.duckdns || !conn.duckdns.domain) return;
  const [host, portText] = state.baseAddress.split(':');
  const port = state.publicPort || Number(portText) || 25565;
  const key = `${serverId}:${host}:${port}:${conn.duckdns.domain}`;
  if (ddnsDone === key) return;
  ddnsDone = key;
  try {
    await ddns.update(conn.duckdns, host);
    tunnel.update({ alias: ddns.aliasFor(conn.duckdns.domain, port) });
  } catch (err) {
    ddnsDone = '';
    applog.log('duckdns', err.message);
    runner.pushLine(`No pude actualizar tu nombre de DuckDNS: ${err.message}`, 'err');
  }
}

// Cada minuto comprueba que se siga pudiendo entrar. Si el túnel dice que está
// conectado pero no deja pasar a nadie (pasa al volver del reposo o al cambiar
// de WiFi), se vuelve a conectar solo.
let publicFails = 0;
async function publicWatch() {
  const t = tunnel.state();
  if (runner.state().status !== 'running' || t.status !== 'online' || t.mode !== 'playit' || !t.baseAddress) {
    publicFails = 0;
    return;
  }
  try {
    await pingServer(pingableAddress());
    publicFails = 0;
  } catch (err) {
    publicFails++;
    applog.log('tunel', `No se pudo entrar desde internet (${publicFails}): ${err.message}`);
    if (publicFails < 3) return;
    publicFails = 0;
    // Sin internet en la casa, reconectar no sirve de nada.
    if (!(await publicIp())) return;
    runner.pushLine('El túnel no dejaba entrar a nadie: lo estoy reconectando.', 'info');
    await tunnel.restart().catch(() => {});
  }
}

// ---------- Reposo de la compu ----------

// La compu no se duerme sola con el server prendido (ni mientras guarda o sube
// el mundo después de apagarlo).
function refreshAwake() {
  if (!awake || !settings) return;
  awake.set(settings.get().keepAwake && (Boolean(runner.proc) || savingWorld > 0));
}
let savingWorld = 0;

function onSleep() {
  applog.log('reposo', 'La compu se va a dormir.');
  if (runner.proc && runner.state().status === 'running') {
    runner.sendCommand('save-all', { echo: false });
    runner.pushLine('La compu se va a dormir: guardé el mundo. Los jugadores se van a desconectar hasta que vuelva.', 'info');
  }
}

async function onWake(ms) {
  applog.log('reposo', `La compu volvió después de ${Math.round(ms / 1000)} s.`);
  const { serverId } = runner.state();
  if (!runner.proc || !serverId) return;
  // Al despertar, el WiFi tarda unos segundos en volver.
  for (let i = 0; i < 12 && !(await publicIp()); i++) await new Promise((r) => setTimeout(r, 3000));
  if (!runner.proc || runner.state().serverId !== serverId) return;
  const meta = await store.get(serverId).catch(() => null);
  if (meta && meta.shared) {
    const [lock, me] = await Promise.all([shared.lockInfo(meta).catch(() => null), shared.me()]);
    if (lock && lock.machineId !== me.id) {
      notify('Otro prendió el server', `${lock.host} prendió ${meta.name} mientras tu compu dormía. Apago el tuyo; tu versión queda guardada en el Historial.`);
      await stopServer();
      return;
    }
    shared.beatNow(serverId);
  }
  runner.pushLine(`La compu estuvo dormida ${ms > 90000 ? `${Math.round(ms / 60000)} minutos` : `${Math.round(ms / 1000)} segundos`}. Reconecto el túnel…`, 'info');
  await tunnel.restart().catch(() => {});
  notify('La compu estaba dormida', 'El server sigue prendido y reconecté el túnel. Para jugar sin cortes, no cierres la tapa.');
}

// ---------- Ciclo de vida del server ----------

// Pone o saca los corazones de vida según el ajuste del server. El marcador
// queda guardado en el mundo, así que solo hace falta mandarlo cuando cambia.
async function applyHealth(meta) {
  if (!healthSupported(meta)) return;
  const on = Boolean(meta.showHealth);
  if (meta.healthApplied === on) return;
  for (const command of healthCommands(meta, on)) runner.sendCommand(command);
  await store.setFlags(meta.id, { healthApplied: on });
}

async function onServerReady(id) {
  const meta = await store.get(id).catch(() => null);
  if (!meta) return;
  await applyHealth(meta).catch(() => {});
  await worlds.applyGamerules(id).catch(() => {});
  monitor.start(id).catch(() => {});
  session = { id, readyAt: Date.now(), emptySince: Date.now(), warned: {}, pregen: session && session.id === id ? session.pregen : null };
  // BlueMap pide aceptar la descarga de texturas la primera vez.
  if (meta.bluemap && (await tools.bluemapAccept(meta, store.dir(id)).catch(() => false))) runner.sendCommand('bluemap reload', { echo: false });
  const wasRestart = restarting && restarting.id === id;
  if (!wasRestart) {
    discord(meta, `🟢 **${meta.name}** está prendido.${tunnel.state().address ? ` Entrá con \`${tunnel.state().address}\`` : ''}`);
  }
  restarting = null;
  features.onReady(id).catch(() => {});
}

async function shouldAutoRestart(id) {
  const meta = await store.get(id).catch(() => null);
  if (!meta || meta.autoRestart === false) return false;
  // Si se cae tres veces en diez minutos, algo anda mal: no insiste más.
  const recent = (crashTimes.get(id) || []).filter((t) => Date.now() - t < 10 * 60 * 1000);
  recent.push(Date.now());
  crashTimes.set(id, recent);
  return recent.length <= 3;
}

// Apaga y vuelve a prender el server sin soltar el túnel ni el compartido.
async function restartServer(id, reason) {
  if (restarting || runner.state().serverId !== id || !runner.proc) return;
  restarting = { id, reason };
  await runner.stop();
}

async function resumeAfterRestart(id) {
  const mine = restarting;
  const reason = mine.reason;
  let own = false;
  try {
    await new Promise((resolve) => setTimeout(resolve, reason === 'crash' ? 5000 : 1500));
    // Mientras esperaba lo apagaron (o lo prendieron a mano).
    if (restarting !== mine) return;
    mine.resumed = true;
    startingId = id;
    own = true;
    const meta = await store.get(id).catch(() => null);
    const prep = meta ? await features.beforeStart(meta) : { trial: null, notes: [] };
    if (meta) await prepareVoice(meta, meta.shared ? await shared.tunnelSecret(meta) : null).catch(() => {});
    if (restarting !== mine) {
      await endSession(id);
      return;
    }
    await runner.start(id, { trial: prep.trial });
    features.afterStart(prep.notes);
    if (meta) activity.log(meta, reason === 'crash' ? 'auto-restart' : 'restart').catch(() => {});
  } catch (err) {
    restarting = null;
    applog.log('server', `No se pudo volver a prender: ${err.message}`);
    await endSession(id);
    notify('Bloque', `No se pudo volver a prender el server: ${err.message}`);
  } finally {
    if (own) startingId = null;
  }
}

// Cierra lo que quedó abierto de un server que se estaba reiniciando y al final
// no se vuelve a prender: suelta el túnel, guarda y sube el mundo.
async function endSession(id) {
  session = null;
  tunnel.stop();
  afterStop(id);
  const meta = await store.get(id).catch(() => null);
  features.onEnded(id, 'stopped').catch(() => {});
  if (!meta) return;
  activity.log(meta, 'stop').catch(() => {});
  discord(meta, `⚫ **${meta.name}** se apagó.`);
}

// ¿Esta compu tiene el server? (prendido, o apagado un momento para reiniciarse)
function hosting(id) {
  return (runner.state().serverId === id && Boolean(runner.proc)) || Boolean(restarting && restarting.id === id);
}

// Al apagar el server queda un backup del mundo, salvo que se haya desactivado.
// Si el server es compartido, después se sube a la carpeta compartida y se
// libera para que lo pueda prender otro.
function afterStop(id) {
  shared.markStopped(id);
  savingWorld++;
  const work = shared
    .exclusive(id, async () => {
      const meta = await store.get(id).catch(() => null);
      // Si ya está prendido de nuevo, se guarda cuando se apague.
      if (!meta || hosting(id)) return;
      if (meta.autoBackup !== false) {
        send('backups:changed', { serverId: id, status: 'working' });
        try {
          const result = await backups.create(id, { auto: true });
          send('backups:changed', { serverId: id, status: 'done', file: result && result.file });
        } catch (err) {
          send('backups:changed', { serverId: id, status: 'failed', error: err.message });
        }
      }
      if (meta.shared) {
        send('shared:changed', { serverId: id, status: 'uploading' });
        try {
          const pushed = await shared.push(await store.get(id), (p) => send('shared:changed', { serverId: id, status: 'uploading', ...p }));
          const delivery = await trackDelivery(pushed).catch(() => null);
          send('shared:changed', { serverId: id, status: 'uploaded', undelivered: Boolean(delivery && !delivery.have.length) });
        } catch (err) {
          send('shared:changed', { serverId: id, status: 'failed', error: err.message });
        } finally {
          await shared.release(meta).catch(() => {});
        }
      }
    })
    .catch((err) => applog.log('guardar', err && err.message))
    .finally(() => {
      savingWorld--;
      refreshAwake();
    });
  pendingWork = Promise.all([pendingWork, work]);
}

// ---------- Mundo que todavía no le llegó a nadie ----------
//
// En el modo directo, el mundo que se guardó al apagar queda solo en esta compu
// hasta que otra del grupo con Bloque abierto lo baje. Si esta se cierra o se
// apaga antes, los demás prenden con la versión anterior (y lo que se jugó
// queda esperando a que esta vuelva). Acá se lleva la cuenta y se avisa.
const undelivered = new Map(); // serverId -> { sharedId, rev, name }

async function trackDelivery(meta) {
  if (!meta || !meta.shared || !meta.shared.p2p || !p2p) return null;
  const entry = { sharedId: meta.shared.sharedId, rev: meta.shared.rev, name: meta.name };
  // Que Syncthing anote ya el estado.json nuevo, antes de preguntar quién lo tiene.
  await p2p.scan(entry.sharedId).catch(() => {});
  const result = await p2p.delivered(entry.sharedId, 'estado.json');
  if (result.have.length) {
    undelivered.delete(meta.id);
    return result;
  }
  undelivered.set(meta.id, entry);
  // Si alguien conectado lo está bajando, no hace falta asustar: se avisa cuando termine.
  if (!result.peers.length) {
    const why = deliveryProblem(result);
    applog.log('directo', `El mundo de ${meta.name} no le llegó a nadie: ${why.log}`);
    notify(why.title, `El mundo de ${meta.name} quedó solo en tu compu. ${why.body} Si la cerrás antes de que le llegue a alguien, los demás van a prender la versión anterior.`);
  }
  send('shared:delivery', deliveryState());
  return result;
}

// Por qué no se conectó nadie: no siempre es que los demás tengan Bloque
// cerrado. Si el modo directo de esta compu no anda, el aviso tiene que decirlo.
function deliveryProblem(result) {
  if (!result.running) {
    return {
      title: 'El modo directo no está andando',
      body: 'En tu compu no arrancó la conexión con el grupo (la sigo intentando). Si tenés antivirus, permití "syncthing", o cerrá y abrí Bloque.',
      log: 'el modo directo no está prendido',
    };
  }
  if (!result.online) {
    return {
      title: 'Tu compu no llega al grupo',
      body: 'El modo directo no puede salir a internet. Revisá la conexión, y si tenés antivirus o firewall, permití "syncthing".',
      log: 'no se puede anunciar en internet',
    };
  }
  return {
    title: 'Dejá Bloque abierto',
    body: 'No encontré ninguna otra compu del grupo conectada. Si tus amigos tienen Bloque abierto, puede que un antivirus o firewall esté bloqueando "syncthing" en alguna de las compus.',
    log: 'ninguna compu del grupo conectada',
  };
}

async function checkDeliveries() {
  for (const [id, entry] of undelivered) {
    const meta = await store.get(id).catch(() => null);
    // Ya hay otra versión más nueva en la compu (alguien más guardó después): esta ya no importa.
    if (!meta || !meta.shared || meta.shared.rev !== entry.rev) {
      undelivered.delete(id);
      continue;
    }
    const result = await p2p.delivered(entry.sharedId, 'estado.json').catch(() => null);
    if (result && result.have.length) {
      undelivered.delete(id);
      const who = result.have.map((n) => n.replace(/\s*\(.*\)$/, '')).join(', ');
      notify('Tu mundo ya llegó al grupo', `${who} ya tiene el mundo de ${entry.name}. Ya podés cerrar Bloque.`);
    }
  }
  send('shared:delivery', deliveryState());
}

function deliveryState() {
  return Object.fromEntries([...undelivered.keys()].map((id) => [id, true]));
}

async function onRunnerState(state) {
  send('runner:state', state);
  updateTray();
  refreshAwake();
  const ended = state.status === 'stopped' || state.status === 'crashed';
  if (state.status === 'running') onServerReady(state.serverId);
  // Sin identificador, es uno que no llegó a prender: no hay nada que guardar.
  if (ended && !state.serverId) {
    maybeCheck();
    return;
  }
  if (ended) {
    monitor.stop();
    if (state.status === 'crashed') applog.log('server', `Se cayó ${state.serverId}: ${runner.crashReason || 'sin motivo conocido'}`);
    const meta = await store.get(state.serverId).catch(() => null);
    if (!(restarting && restarting.id === state.serverId && !restarting.resumed)) features.onEnded(state.serverId, state.status).catch(() => {});
    // Se cayó el server que se estaba volviendo a prender: cuenta como una caída
    // más (y después de tres seguidas, ya no insiste).
    if (restarting && restarting.resumed) restarting = null;
    if (state.status === 'crashed' && !restarting && (await shouldAutoRestart(state.serverId))) {
      restarting = { id: state.serverId, reason: 'crash' };
      if (meta) {
        activity.log(meta, 'crash').catch(() => {});
        discord(meta, `⚠️ **${meta.name}** se cerró con un error. Lo vuelvo a prender…`);
        notify('El server se cayó', runner.crashReason ? `${meta.name}: ${runner.crashReason} Lo estoy volviendo a prender.` : `${meta.name} se cerró con un error. Bloque lo está volviendo a prender.`);
      }
    }
    if (restarting && restarting.id === state.serverId) {
      startWork = resumeAfterRestart(state.serverId);
    } else {
      session = null;
      tunnel.stop();
      afterStop(state.serverId);
      if (meta) {
        const crashed = state.status === 'crashed';
        activity.log(meta, crashed ? 'crash' : 'stop').catch(() => {});
        discord(meta, crashed ? `🔴 **${meta.name}** se cerró con un error.` : `⚫ **${meta.name}** se apagó.`);
        if (crashed) notify('El server se cerró', runner.crashReason ? `${meta.name}: ${runner.crashReason}` : `${meta.name} se cerró con un error. Mirá la consola o tocá "Diagnosticar".`);
      }
    }
  }
  maybeCheck();
}

// Reinicio programado, apagado por inactividad y heartbeat con jugadores.
async function automationTick() {
  const state = runner.state();
  if (!session || state.status !== 'running' || state.serverId !== session.id || restarting) return;
  const meta = await store.get(session.id).catch(() => null);
  if (!meta) return;
  const now = Date.now();

  // Apagado automático si no hay nadie por X minutos.
  if (state.players.length) session.emptySince = now;
  const idle = Number(meta.idleStopMinutes) || 0;
  if (idle > 0 && !state.players.length && now - session.emptySince >= idle * 60000) {
    session.idleStopped = true;
    activity.log(meta, 'idle-stop', { minutes: idle }).catch(() => {});
    notify('Server apagado', `${meta.name} se apagó solo porque no había nadie hace ${idle} minutos.`);
    runner.stop();
    return;
  }

  // Reinicio programado cada X horas, con aviso en el chat.
  const hours = Number(meta.restartEveryHours) || 0;
  if (hours > 0) {
    const due = session.readyAt + hours * 3600000;
    const left = due - now;
    const warn = (key, text) => {
      if (session.warned[key]) return;
      session.warned[key] = true;
      sayToAll(meta, text);
    };
    if (left <= 5 * 60000 && left > 60000) warn('5', 'El server se reinicia en 5 minutos.');
    if (left <= 60000 && left > 0) warn('1', 'El server se reinicia en 1 minuto. Guardá lo que estés haciendo.');
    if (left <= 0) {
      sayToAll(meta, 'Reiniciando…');
      restartServer(meta.id, 'scheduled');
    }
  }
}

// Mensaje a todos los jugadores, en amarillo si la versión lo permite.
function sayToAll(meta, text) {
  if (!runner.proc) return;
  const json = JSON.stringify({ text: `[Bloque] ${text}`, color: 'yellow' });
  const modern = !meta.releaseTime || Date.parse(meta.releaseTime) >= Date.parse('2014-09-02');
  runner.sendCommand(modern ? `tellraw @a ${json}` : `say ${text}`, { echo: false });
}

function pushChat(id, entry, { relay = true } = {}) {
  const list = chats.get(id) || [];
  list.push(entry);
  if (list.length > MAX_CHAT) list.shift();
  chats.set(id, list);
  send('chat:message', { serverId: id, ...entry });
  if (relay && isRunning(id)) relayChat(id, entry);
}

// ---------- Chat entre los Bloque del grupo ----------
// Solo la compu que tiene el server prendido puede escribir en el juego. Las
// demás le mandan lo que escriben por chatwire, y ella les devuelve el chat.

const chatListeners = new Map(); // id del server → { sharedId, listener }
const chatOutbox = new Map(); // id del server → { entries, timer }
const chatSeen = new Map(); // id del server → claves de lo que ya se mostró
const saysDone = new Set();
const saysWaiting = new Map(); // id del mensaje → resolve

const chatKey = (e) => `${e.system || ''}|${e.name || ''}|${e.text || ''}|${e.at}`;

function relayChat(id, entry) {
  const wire = chatListeners.get(id);
  if (!wire) return;
  const box = chatOutbox.get(id) || { entries: [], timer: null };
  box.entries.push(entry);
  chatOutbox.set(id, box);
  // Se juntan los de un segundo y medio en un solo envío: ntfy tiene un límite por día.
  if (box.timer) return;
  box.timer = setTimeout(async () => {
    chatOutbox.delete(id);
    const me = await shared.me();
    chatwire.send(wire.sharedId, { t: 'log', from: me.id, entries: box.entries.slice(-40) }).catch((err) => applog.log('chat', err.message));
  }, 1500);
}

function refreshChatListeners(sharedServers) {
  const wanted = new Map(sharedServers.filter((m) => m.shared.sharedId).map((m) => [m.id, m.shared.sharedId]));
  for (const [id, wire] of chatListeners) {
    if (wanted.get(id) === wire.sharedId) continue;
    wire.listener.stop();
    chatListeners.delete(id);
  }
  for (const [id, sharedId] of wanted) {
    if (chatListeners.has(id)) continue;
    const listener = new chatwire.ChatListener(sharedId);
    listener.on('message', (msg) => onWireChat(id, msg).catch((err) => applog.log('chat', err.message)));
    listener.start();
    chatListeners.set(id, { sharedId, listener });
  }
}

async function onWireChat(id, msg) {
  const me = await shared.me();
  if (msg.from === me.id) return;
  if (msg.t === 'say') {
    // Uno viejo (de antes de abrir Bloque) ya no se pone en el juego.
    if (msg.old || saysDone.has(msg.id) || !isRunning(id) || runner.state().status !== 'running') return;
    saysDone.add(msg.id);
    const meta = await store.get(id);
    await deliverSay(meta, msg.name, msg.text, msg.id);
    return;
  }
  if (msg.t === 'log') {
    if (isRunning(id)) return;
    const seen = chatSeen.get(id) || new Set((chats.get(id) || []).map(chatKey));
    chatSeen.set(id, seen);
    for (const entry of msg.entries) {
      if (entry.sayId && saysWaiting.has(entry.sayId)) saysWaiting.get(entry.sayId)();
      const key = chatKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      if (seen.size > 2000) chatSeen.set(id, new Set([...seen].slice(-1000)));
      pushChat(id, entry, { relay: false });
    }
  }
}

// Pone en el juego un mensaje escrito en Bloque (en esta compu o en la de un amigo).
async function deliverSay(meta, name, text, sayId) {
  const filtered = features.filterOut(meta, text);
  const modern = !meta.releaseTime || Date.parse(meta.releaseTime) >= Date.parse('2014-09-02');
  if (modern) {
    runner.sendCommand(`tellraw @a ${JSON.stringify([{ text: `<${name}> `, color: 'aqua' }, { text: filtered, color: 'white' }])}`, { echo: false });
  } else {
    runner.sendCommand(`say <${name}> ${filtered}`, { echo: false });
  }
  pushChat(meta.id, { name, text: filtered, at: new Date().toISOString(), fromApp: true, ...(sayId ? { sayId } : {}) });
  const bot = features && features.botSay;
  if (bot) bot(meta, `**${name}** (desde Bloque): ${filtered}`);
}

// Desde la compu de un amigo: se lo manda a la que lo tiene prendido y espera
// a que vuelva en el chat.
async function sayRemote(meta, host, name, text) {
  const wire = chatListeners.get(meta.id);
  if (!wire) throw new Error('Todavía no hay conexión con el chat del grupo. Probá de nuevo en unos segundos.');
  const me = await shared.me();
  const id = crypto.randomUUID();
  const arrived = new Promise((resolve) => saysWaiting.set(id, resolve));
  try {
    await chatwire.send(wire.sharedId, { t: 'say', id, from: me.id, name, text, at: new Date().toISOString() });
    const ok = await Promise.race([arrived.then(() => true), new Promise((r) => setTimeout(() => r(false), 20000))]);
    if (!ok) {
      const who = String(host).replace(/\s*\(.*\)\s*$/, '') || 'la compu que lo tiene prendido';
      throw new Error(`El mensaje no le llegó a ${who}. Puede que su Bloque todavía no se haya actualizado (se actualiza solo) o que no tenga internet.`);
    }
  } finally {
    saysWaiting.delete(id);
  }
}

// ---------- Servers compartidos: quién lo prendió, quién entró ----------

// Apenas llega a esta compu el aviso de que otro lo prendió o apagó, se
// actualiza: sin esperar a la próxima vuelta de pollShared (cada 20 s).
const sharedWatchers = new Map();
let watchTimer = null;
function watchSharedFolders(folders) {
  for (const [folder, watcher] of sharedWatchers) {
    if (!folders.includes(folder)) {
      watcher.close();
      sharedWatchers.delete(folder);
    }
  }
  for (const folder of folders) {
    if (sharedWatchers.has(folder) || !fs.existsSync(folder)) continue;
    try {
      const watcher = fs.watch(folder, (event, name) => {
        if (name && name !== 'prendido.json') return;
        clearTimeout(watchTimer);
        watchTimer = setTimeout(() => pollShared().catch(() => {}), 500);
      });
      watcher.on('error', () => {
        watcher.close();
        sharedWatchers.delete(folder);
      });
      sharedWatchers.set(folder, watcher);
    } catch {
      // Sin aviso del sistema, queda la revisión de cada 20 segundos.
    }
  }
}

let incomingTimer = null;
const INCOMING_POLL_MS = 3000;

async function pollShared() {
  const servers = await store.list().catch(() => []);
  const sharedServers = servers.filter((s) => s.shared);
  watchSharedFolders(sharedServers.map((s) => s.shared.folder));
  const next = {};
  const folders = [];
  for (const meta of sharedServers) {
    const status = await shared.status(meta).catch(() => null);
    if (!status) continue;
    next[meta.id] = status;
    // Entre compus directas no se comparte la app: se actualiza desde GitHub.
    if (status.available && !meta.shared.p2p) folders.push(meta.shared.folder);
    const before = sharedStatuses[meta.id];
    if (!before || !settings.get().notifyShared) continue;
    const otherNow = status.host && !status.hostIsMe ? status.host : null;
    const otherBefore = before.host && !before.hostIsMe ? before.host : null;
    if (otherNow && otherNow !== otherBefore) {
      notify(`${otherNow.replace(/\s*\(.*\)$/, '')} prendió el server`, `${meta.name} está prendido. Podés entrar a jugar.`, { onClick: () => send('select:server', meta.id) });
    } else if (!otherNow && otherBefore) {
      notify('Server apagado', `${otherBefore.replace(/\s*\(.*\)$/, '')} apagó ${meta.name}.`);
    }
    if (otherNow && settings.get().notifyJoins) {
      const was = new Set(before.players || []);
      for (const name of status.players || []) {
        if (!was.has(name)) notify(`${name} entró a ${meta.name}`, `Lo tiene prendido ${otherNow.replace(/\s*\(.*\)$/, '')}.`);
      }
    }
  }
  sharedStatuses = next;
  send('shared:statuses', next);
  refreshChatListeners(sharedServers);
  updateTray();
  // Mientras llega la copia de otra compu, la barra se actualiza seguido.
  if (!incomingTimer && Object.values(next).some((st) => st && st.incoming && !st.incoming.ready)) {
    incomingTimer = setTimeout(() => {
      incomingTimer = null;
      pollShared().catch(() => {});
    }, INCOMING_POLL_MS);
  }
  return folders;
}

let lastUpdateCheck = 0;
const published = new Set();
async function sharedLoop() {
  const folders = await pollShared().catch(() => []);
  if (undelivered.size) await checkDeliveries().catch(() => {});
  await features.slowTick(folders).catch(() => {});
  // Comparte esta versión de la app y busca versiones más nuevas de los demás.
  for (const folder of folders) {
    if (published.has(folder)) continue;
    published.add(folder);
    updater.publishSelf(folder).catch(() => {});
  }
  if (Date.now() - lastUpdateCheck > UPDATE_CHECK_MS) {
    lastUpdateCheck = Date.now();
    const before = updater.available && updater.available.version;
    // Si el dueño borró este código, Bloque se cierra (con el server apagado).
    if (gateEnabled()) {
      const access = await github.check().catch(() => null);
      if (access) setAdmin(access.admin);
      if (access && access.ok && shared) shared.setInvitedName(access.name);
      if (access && access.reason === 'denied' && !runner.proc) {
        notify('Bloque', 'Tu código de invitación ya no está habilitado.');
        quitAnyway = true;
        app.quit();
        return;
      }
    }
    const found = await updater.check(folders).catch(() => null);
    send('update:state', found);
    if (found && found.version !== before) {
      notify('Hay una versión nueva de Bloque', found.github ? `Salió la ${found.version}. Abrí Bloque para instalarla.` : `La ${found.version} la compartió ${found.by}. Abrí Bloque para instalarla.`);
      if (settings.get().autoInstallUpdates && !runner.proc) installUpdate().catch(() => {});
    }
  }
}

async function installUpdate() {
  if (runner.proc) throw new Error('Apagá el server antes de actualizar Bloque.');
  const info = await updater.install();
  // La versión nueva se abre sola enseguida y sigue pasando el mundo: no se pregunta.
  quitAnyway = true;
  setTimeout(() => app.quit(), 500);
  return info;
}

// ---------- Cambios en servers compartidos ----------

// Los cambios a un server compartido apagado se hacen tomándolo un momento:
// se trae lo último, se cambia y se sube.
async function mutate(id, change) {
  const meta = await store.get(id);
  if (!meta.shared || hosting(id)) return change();
  return shared.withSession(id, change);
}

async function pickFolder(title) {
  const result = await dialog.showOpenDialog(win, { title, properties: ['openDirectory', 'createDirectory'] });
  return result.canceled ? null : result.filePaths[0];
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      roles.requireAllowed(channel, args, isAdmin());
      return { ok: true, value: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  });
}

function isRunning(id) {
  return runner.state().serverId === id && Boolean(runner.proc);
}

function requireStopped(id, what) {
  if (hosting(id) || startingId === id) throw new Error(`Apagá el server para ${what}.`);
}

// Dirección para entrar al server: la del túnel prendido, la del túnel compartido o la propia.
async function addressFor(meta) {
  const t = tunnel.state();
  if (isRunning(meta.id) && t.address) return t.address;
  if (meta.shared) {
    const status = sharedStatuses[meta.id] || (await shared.status(meta).catch(() => null));
    if (status && status.address && (status.hasTunnel || (status.host && !status.hostIsMe))) return status.address;
  }
  const conn = connectionOf(meta);
  if (conn.mode === 'propia') return conn.own;
  if (conn.mode !== 'playit') return conn.duckdns ? ddns.aliasFor(conn.duckdns.domain, meta.port) : null;
  return t.address || null;
}

function registerIpc() {
  handle('app:info', async () => ({
    ram: ramInfo(),
    types: SERVER_TYPES,
    lanAddress: lanAddress(),
    platform: process.platform,
    version: app.getVersion(),
    machine: await shared.me(),
    templates: Object.fromEntries(Object.entries(tools.TEMPLATES).map(([k, t]) => [k, { label: t.label, text: t.text, type: t.type }])),
  }));

  handle('settings:get', () => settings.get());
  handle('settings:set', async (patch) => {
    const values = await settings.set(patch);
    updateTray();
    return values;
  });

  handle('versions:list', (type) => listVersions(type));

  handle('servers:list', async () => (await store.list()).map((meta) => ({ ...meta, skins: store.hasSkins(meta) })));
  handle('servers:create', async (options) => {
    const meta = await store.create(options, (progress) => send('install:progress', progress));
    let warnings = [];
    if (options.template) {
      send('install:progress', { step: 'template' });
      ({ warnings } = await tools.applyTemplate(store, meta.id, options.template));
    }
    activity.log(meta, 'create').catch(() => {});
    return { ...(await store.get(meta.id)), warnings };
  });
  handle('servers:update', (id, patch) => mutate(id, () => store.update(id, patch)));
  // La memoria es de cada compu (no se comparte con el grupo).
  handle('servers:setRam', (id, ramMb) => store.update(id, { ramMb: Number(ramMb) }));
  handle('servers:acceptEula', (id) => store.acceptEula(id));
  handle('servers:delete', async (id) => {
    requireStopped(id, 'borrarlo');
    // Va a la papelera, así el mundo se puede recuperar si fue un error.
    const doomed = await store.get(id).catch(() => null);
    if (doomed && doomed.shared && doomed.shared.p2p) {
      await p2p.leave(doomed.shared.sharedId);
      await shell.trashItem(p2p.folder(doomed.shared.sharedId)).catch(() => {});
    }
    await shell.trashItem(store.dir(id));
  });
  handle('servers:openFolder', async (id, sub) => {
    const folders = { mods: 'mods', plugins: 'plugins', config: 'config', logs: 'logs' };
    const dir = folders[sub] ? path.join(store.dir(id), folders[sub]) : store.dir(id);
    await fs.promises.mkdir(dir, { recursive: true });
    const error = await shell.openPath(dir);
    if (error) throw new Error(error);
  });

  // Automatizaciones y avisos de cada server.
  handle('servers:setAutomation', (id, patch) =>
    mutate(id, async () => {
      const allowed = {};
      if (patch.autoRestart !== undefined) allowed.autoRestart = Boolean(patch.autoRestart);
      if (patch.restartEveryHours !== undefined) allowed.restartEveryHours = Math.max(0, Math.min(48, Number(patch.restartEveryHours) || 0));
      if (patch.idleStopMinutes !== undefined) allowed.idleStopMinutes = Math.max(0, Math.min(720, Number(patch.idleStopMinutes) || 0));
      if (patch.discordWebhook !== undefined) {
        const url = String(patch.discordWebhook || '').trim();
        if (url && !/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(url)) throw new Error('Ese no parece un webhook de Discord. Se copia desde Ajustes del canal → Integraciones → Webhooks.');
        allowed.discordWebhook = url;
      }
      return store.setFlags(id, allowed);
    }),
  );
  handle('servers:testDiscord', async (id) => {
    const meta = await store.get(id);
    if (!meta.discordWebhook) throw new Error('Primero pegá el webhook de Discord y guardalo.');
    discord(meta, `👋 Bloque está conectado a este canal. Acá vas a ver cuando se prenda o se apague **${meta.name}** y quién entra.`);
  });

  handle('servers:installSkins', (id) => mutate(id, () => store.installSkins(id)));

  // Cambiar la versión de Minecraft.
  handle('servers:checkVersion', async (id, mcVersion) => {
    const meta = await store.get(id);
    return {
      downgrade: compareMc(meta.mcVersion, mcVersion) < 0,
      addons: await checkCompat(meta, mcVersion),
    };
  });
  handle('servers:changeVersion', async (id, mcVersion) => {
    requireStopped(id, 'cambiar la versión');
    return mutate(id, async () => {
      const meta = await store.get(id);
      if ((await worldFolders(store.dir(id)).catch(() => [])).length) {
        send('install:progress', { step: 'backup' });
        await backups.create(id, { label: 'antes-de-cambiar-version' });
      }
      const result = await store.changeVersion(id, mcVersion, (progress) => send('install:progress', progress));
      activity.log(meta, 'version', { from: meta.mcVersion, to: mcVersion }).catch(() => {});
      return result;
    });
  });
  handle('servers:changeType', async (id, type) => {
    requireStopped(id, 'cambiar el tipo de server');
    return mutate(id, async () => {
      const meta = await store.get(id);
      if ((await worldFolders(store.dir(id)).catch(() => [])).length) {
        send('install:progress', { step: 'backup' });
        await backups.create(id, { label: 'antes-de-cambiar-tipo' });
      }
      const result = await store.changeType(id, type, (progress) => send('install:progress', progress));
      activity.log(meta, 'type', { from: meta.type, to: type }).catch(() => {});
      return result;
    });
  });
  handle('servers:optimize', (id) => mutate(id, () => tools.optimize(store, id)));

  // Mundo
  handle('world:get', (id) => worlds.getSettings(id));
  handle('world:set', (id, patch) => mutate(id, () => worlds.setSettings(id, patch)));
  handle('worlds:list', (id) => worlds.list(id));
  handle('worlds:create', (id, options) => mutate(id, () => worlds.create(id, options)));
  handle('worlds:switch', (id, name) => mutate(id, () => worlds.switchTo(id, name)));
  handle('worlds:delete', async (id, name) => {
    requireStopped(id, 'borrar un mundo');
    return mutate(id, async () => {
      if (name === (await store.worldName(id))) throw new Error('No se puede borrar el mundo que está en uso. Cambiá a otro primero.');
      for (const part of await worlds.parts(id, name)) await shell.trashItem(path.join(store.dir(id), part));
      return worlds.list(id);
    });
  });
  handle('world:saves', () => worlds.listSaves());
  handle('world:import', async (id, { source, savePath, asNew, name }) => {
    requireStopped(id, 'importar un mundo');
    let from = savePath;
    if (source === 'folder') from = await pickFolder('Elegí la carpeta del mundo (la que tiene el archivo level.dat)');
    if (source === 'zip') {
      const result = await dialog.showOpenDialog(win, { title: 'Elegí el .zip del mundo', properties: ['openFile'], filters: [{ name: 'Mundo comprimido', extensions: ['zip'] }] });
      from = result.canceled ? null : result.filePaths[0];
    }
    if (!from) return null;
    return mutate(id, async () => {
      const meta = await store.get(id);
      if (!asNew && (await worldFolders(store.dir(id)).catch(() => [])).length) {
        send('install:progress', { step: 'backup' });
        await backups.create(id, { label: 'antes-de-importar' });
      }
      const result = await worlds.import(id, from, { asNew, name });
      await store.setFlags(id, { healthApplied: null });
      activity.log(meta, 'import', { world: result.name }).catch(() => {});
      return result;
    });
  });
  handle('world:export', async (id, { toSaves }) => {
    let zipPath = null;
    if (!toSaves) {
      const meta = await store.get(id);
      const result = await dialog.showSaveDialog(win, { title: 'Guardar el mundo', defaultPath: `${meta.name}.zip`, filters: [{ name: 'Mundo comprimido', extensions: ['zip'] }] });
      if (result.canceled) return null;
      zipPath = result.filePath;
    }
    const pause = {
      before: () => backups.pauseSaving(),
      after: async () => runner.proc && runner.sendCommand('save-on', { echo: false }),
    };
    return worlds.export(id, { toSaves, zipPath }, pause);
  });

  // Pregenerar con Chunky
  handle('pregen:start', async (id, radius) => {
    const meta = await store.get(id);
    if (!tools.chunkySupported(meta)) throw new Error('Pregenerar necesita un server Paper, Fabric, Forge o NeoForge (usa el mod Chunky).');
    const { installed } = await mutate(id, () => tools.ensureAddon(store, id, 'chunky', 'Chunky'));
    if (installed || !isRunning(id)) return { needsRestart: isRunning(id), installed, needsStart: !isRunning(id) };
    for (const command of tools.pregenCommands(radius)) runner.sendCommand(command);
    if (session) session.pregen = { status: 'running', percent: 0 };
    send('pregen:state', { serverId: id, status: 'running', percent: 0 });
    activity.log(meta, 'pregen', { radius }).catch(() => {});
    return { started: true };
  });
  handle('pregen:pause', () => runner.sendCommand('chunky pause'));
  handle('pregen:continue', () => runner.sendCommand('chunky continue'));
  handle('pregen:state', () => (session && session.pregen) || null);

  // Mapa con BlueMap
  handle('map:info', async (id) => {
    const meta = await store.get(id);
    const supported = supportsAddons(meta);
    const installed = Boolean(meta.bluemap);
    const port = installed ? await tools.bluemapPort(meta, store.dir(id)) : 8100;
    return { supported, installed, port, running: isRunning(id) && runner.state().status === 'running', lan: lanAddress() };
  });
  handle('map:install', (id) =>
    mutate(id, async () => {
      await tools.ensureAddon(store, id, 'bluemap', 'BlueMap');
      return store.setFlags(id, { bluemap: true });
    }),
  );

  // Bedrock
  handle('bedrock:install', async (id) => {
    const meta = await mutate(id, () => tools.installBedrock(store, id));
    activity.log(meta, 'bedrock').catch(() => {});
    return meta;
  });

  handle('players:get', (id) => players.get(id));
  handle('players:add', (id, name) =>
    mutate(id, async () => {
      const result = await players.add(id, name);
      // Quién lo invitó: el que lo agregó a la lista desde Bloque.
      const meta = await store.get(id);
      const key = String(name).trim().toLowerCase();
      if (!(meta.invitedBy || {})[key]) await store.setFlags(id, { invitedBy: { ...(meta.invitedBy || {}), [key]: await myShortName() } });
      return result;
    }),
  );
  handle('players:remove', (id, name) => mutate(id, () => players.remove(id, name)));
  handle('players:setWhitelist', (id, on) => mutate(id, () => players.setWhitelist(id, on)));
  handle('players:setAdmin', (id, name, on) => mutate(id, () => players.setAdmin(id, name, on)));
  handle('players:setRole', (id, name, role) => mutate(id, () => players.setRole(id, name, role)));
  handle('players:stats', (id) => playerStats(store, id));

  handle('addons:search', (id, query, kind) => store.get(id).then((meta) => searchAddons(meta, query, kind)));
  handle('addons:list', (id) => store.listAddons(id));
  handle('addons:install', (id, project, title) => mutate(id, () => store.installAddon(id, project, title)));
  handle('addons:remove', (id, file) => mutate(id, () => store.removeAddon(id, file)));
  // Mods, plugins o datapacks que la persona ya tiene en la compu: los elige
  // en una ventana o los arrastra a la pestaña (paths llega con las rutas).
  handle('addons:addFiles', async (id, kind, paths) => {
    kind = kind === 'datapack' ? 'datapack' : 'addon';
    let files = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && path.isAbsolute(p)) : null;
    if (!files) {
      const result = await dialog.showOpenDialog(win, {
        title: kind === 'datapack' ? 'Elegí los datapacks (.zip)' : 'Elegí los mods o plugins (.jar)',
        properties: ['openFile', 'multiSelections'],
        filters: [kind === 'datapack' ? { name: 'Datapacks', extensions: ['zip'] } : { name: 'Mods o plugins', extensions: ['jar'] }],
      });
      if (result.canceled || !result.filePaths.length) return null;
      files = result.filePaths;
    }
    if (!files.length) return { added: [], skipped: [] };
    return mutate(id, async () => {
      const meta = await store.get(id);
      const worldDir = kind === 'datapack' ? await store.worldDir(id) : null;
      const result = await addLocalFiles({ serverDir: store.dir(id), worldDir, meta, kind, files });
      if (kind === 'datapack' && result.added.length && isRunning(id) && runner.state().status === 'running') runner.sendCommand('reload');
      return result;
    });
  });
  handle('addons:updateAll', (id) =>
    mutate(id, async () => {
      const meta = await store.get(id);
      const result = await updateAll(store.dir(id), meta);
      await store.setFlags(id, { addons: result.addons });
      return { updated: result.updated, current: result.current, missing: result.missing };
    }),
  );

  handle('datapacks:list', async (id) => listDatapacks(await store.worldDir(id)));
  handle('datapacks:install', (id, project) =>
    mutate(id, async () => {
      const file = await installDatapack(await store.worldDir(id), await store.get(id), project);
      if (isRunning(id) && runner.state().status === 'running') runner.sendCommand('reload');
      return file;
    }),
  );
  handle('datapacks:remove', (id, name) =>
    mutate(id, async () => {
      await removeDatapack(await store.worldDir(id), name);
      if (isRunning(id) && runner.state().status === 'running') runner.sendCommand('reload');
    }),
  );

  // what: { add: { id, title } }, { remove: id } o { required: true/false }.
  handle('resourcepack:change', (id, what) =>
    mutate(id, async () => {
      const meta = await store.get(id);
      const updated = await texturepacks.change(store, meta, what || {}, { binDir, lookup: (project) => resourcePackInfo(meta, project) });
      return { needsRestart: isRunning(id) && texturepacks.needsRestart(store.dir(id), updated, runner.state().startedAt) };
    }),
  );

  handle('modpacks:search', (source, query) => (source === 'curseforge' ? modpacks.searchCurseforge(settings.get().curseforgeKey, query) : modpacks.searchModrinth(query)));
  handle('modpacks:install', async (source, options) => {
    const progress = (p) => send('install:progress', p);
    const result =
      source === 'curseforge'
        ? await modpacks.installCurseforge(store, settings.get().curseforgeKey, options, progress)
        : await modpacks.installModrinth(store, options, progress);
    activity.log(result.meta, 'create', { modpack: options.title || null }).catch(() => {});
    return result;
  });

  handle('backups:list', (id) => backups.list(id));
  handle('backups:create', async (id) => {
    const result = await backups.create(id);
    store.get(id).then((meta) => activity.log(meta, 'backup')).catch(() => {});
    return result;
  });
  handle('backups:restore', async (id, file) => {
    requireStopped(id, 'restaurar un backup');
    return mutate(id, async () => {
      await backups.restore(id, file);
      // El mundo restaurado puede tener o no los corazones: se vuelven a aplicar.
      await store.setFlags(id, { healthApplied: null });
      store.get(id).then((meta) => activity.log(meta, 'restore', { file })).catch(() => {});
    });
  });
  handle('backups:open', async (id) => {
    const dir = backups.dir(id);
    await fs.promises.mkdir(dir, { recursive: true });
    const error = await shell.openPath(dir);
    if (error) throw new Error(error);
  });

  handle('servers:setFlags', async (id, flags) => {
    const allowed = {};
    if (flags.autoBackup !== undefined) allowed.autoBackup = Boolean(flags.autoBackup);
    if (flags.showHealth !== undefined) allowed.showHealth = Boolean(flags.showHealth);
    const save = () => store.setFlags(id, allowed);
    // La vida viaja con el server compartido; el backup automático es de cada compu.
    const meta = allowed.showHealth !== undefined ? await mutate(id, save) : await save();
    if (allowed.showHealth !== undefined && runner.state().serverId === id && runner.state().status === 'running') {
      await applyHealth(meta);
    }
    return meta;
  });

  handle('server:state', () => ({ ...runner.state(), lines: runner.lines }));
  handle('server:start', (id) => startServer(id));
  handle('server:stop', () => stopServer());
  handle('server:restart', () => {
    const { serverId } = runner.state();
    if (!serverId || !runner.proc) throw new Error('El server no está prendido.');
    return restartServer(serverId, 'manual');
  });
  handle('server:command', (text) => runner.sendCommand(text));

  // Chat
  handle('chat:list', (id) => chats.get(id) || []);
  handle('chat:send', async (text, id) => {
    const clean = String(text || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
    if (!clean) return;
    const { serverId, status } = runner.state();
    const target = id || serverId;
    const name = await myShortName();
    if (target && target === serverId && status === 'running') {
      await deliverSay(await store.get(serverId), name, clean);
      return;
    }
    const meta = target ? await store.get(target).catch(() => null) : null;
    const other = meta && meta.shared && sharedStatuses[meta.id];
    if (other && other.host && !other.hostIsMe) return sayRemote(meta, other.host, name, clean);
    throw new Error('El server tiene que estar prendido para escribir en el chat.');
  });

  // Rendimiento
  handle('monitor:snapshot', () => monitor.snapshot());
  handle('monitor:lag', () => monitor.diagnoseLag());

  // Diagnóstico y espacio
  handle('diagnose:run', (id) => diagnose({ store, runner, tunnel, shared, id }));
  handle('diagnose:fix', async (id, fix) => {
    if (!fix) return null;
    if (fix.kind === 'ram') return mutate(id, () => store.update(id, { ramMb: fix.ramMb }));
    if (fix.kind === 'props') return mutate(id, () => store.setProps(id, fix.props));
    if (fix.kind === 'update-build') {
      requireStopped(id, 'actualizarlo');
      return mutate(id, () => store.updateBuild(id, (p) => send('install:progress', p)));
    }
    if (fix.kind === 'command') return runner.sendCommand(fix.command);
    if (fix.kind === 'retry-tunnel') return retryTunnel();
    if (fix.kind === 'reinstall-java') {
      const dir = path.join(store.dataDir, 'java');
      for (const name of await fs.promises.readdir(dir).catch(() => [])) {
        if (name.startsWith(`${fix.major === 16 ? 17 : fix.major}-`)) await fs.promises.rm(path.join(dir, name), { recursive: true, force: true });
      }
      return require('./core/java').ensureJava(store.dataDir, fix.major, (received, total) => send('install:progress', { step: 'java', received, total }));
    }
    if (fix.kind === 'open-crash') {
      const error = await shell.openPath(path.join(store.dir(id), 'crash-reports', path.basename(fix.file)));
      if (error) throw new Error(error);
    }
    return null;
  });
  handle('disk:usage', () => disk.usage(store, backups));
  handle('disk:clean', (what) => disk.clean(store, backups, what || {}));

  // Historial
  handle('activity:list', async (id) => activity.list(await store.get(id)));

  // Amigos
  handle('client:prepare', async (id, extras) => {
    const meta = await store.get(id);
    const result = await prepareClient({
      meta,
      serverDir: store.dir(id),
      dataDir: store.dataDir,
      address: await addressFor(meta),
      extras: { ...(extras || {}), personal: await personal.list(store.dataDir, id) },
      onProgress: (p) => send('install:progress', p),
    });
    if (extras && extras.forGroup && meta.shared) {
      const me = await shared.me();
      await writeGroupExtras(meta.shared.folder, extras, { by: await myShortName(), machineId: me.id }).catch((err) => applog.log('extras', err.message));
    }
    activity.log(meta, 'client').catch(() => {});
    return result;
  });

  // "Solo para mí": mods, texturas y shaders del juego propio. Se guardan en
  // esta compu y se instalan al tocar "Preparar mi Minecraft".
  handle('personal:list', async (id) => {
    const meta = await store.get(id);
    return { items: await personal.list(store.dataDir, id), mods: Boolean(personal.modLoader(meta)), shaders: personal.shadersSupported(meta) };
  });
  handle('personal:search', async (id, query, kind) => personal.search(await store.get(id), query, kind));
  handle('personal:add', async (id, item) => personal.add(store.dataDir, await store.get(id), item));
  handle('personal:remove', (id, project) => personal.remove(store.dataDir, id, String(project || '')));
  // "Para todos": los extras que se le recomiendan a todo el grupo (solo admins).
  handle('client:groupExtras', async (id, extras) => {
    const meta = await store.get(id);
    if (!meta.shared) throw new Error('Este server no está compartido con un grupo.');
    const me = await shared.me();
    await writeGroupExtras(meta.shared.folder, extras || {}, { by: await myShortName(), machineId: me.id });
    return readGroupExtras(meta.shared.folder);
  });

  handle('tunnel:state', () => tunnel.state());
  handle('tunnel:link', async () => {
    const url = await tunnel.startLink();
    await shell.openExternal(url);
    return url;
  });
  handle('tunnel:cancelLink', () => tunnel.cancelLink());
  handle('tunnel:unlink', () => tunnel.unlink());
  handle('tunnel:retry', () => retryTunnel());

  // Conexión: cómo entran los amigos, nombre propio, puerto.
  handle('connection:set', async (id, patch) => {
    const meta = await store.get(id);
    const conn = connectionOf(meta);
    if (patch.mode !== undefined) {
      if (!['playit', 'directo', 'tailscale', 'propia'].includes(patch.mode)) throw new Error('Forma de conexión inválida.');
      conn.mode = patch.mode;
    }
    if (patch.own !== undefined) {
      const own = String(patch.own).trim().replace(/^https?:\/\//, '');
      if (own && !/^[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/.test(own)) throw new Error('Escribí la dirección así: miserver.com o 190.1.2.3:25565.');
      conn.own = own;
    }
    if (conn.mode === 'propia' && !conn.own) throw new Error('Escribí la dirección por la que entran tus amigos.');
    if (patch.duckdns !== undefined) {
      const domain = ddns.cleanDomain(patch.duckdns && patch.duckdns.domain);
      if (!patch.duckdns || !String(patch.duckdns.domain || '').trim()) conn.duckdns = null;
      else if (!domain) throw new Error('Ese nombre de DuckDNS no es válido: solo letras, números y guiones.');
      else {
        // Sin escribir el token de nuevo, se mantiene el que estaba.
        const token = String(patch.duckdns.token || '').trim() || (conn.duckdns && conn.duckdns.token) || '';
        if (!ddns.validToken(token)) throw new Error('Pegá el token que aparece arriba en duckdns.org (tiene 36 letras y números con guiones).');
        conn.duckdns = { domain, token };
      }
      ddnsDone = '';
    }
    if (patch.port !== undefined && Number(patch.port) !== meta.port) {
      requireStopped(id, 'cambiar el puerto');
      const port = Number(patch.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('El puerto va de 1024 a 65535 (el normal es 25565).');
      await mutate(id, async () => {
        await store.setProps(id, { 'server-port': port });
        await store.setFlags(id, { port });
      });
    }
    const saved = await store.setFlags(id, { connection: conn });
    if (isRunning(id)) {
      await tunnel.stop();
      startTunnel(saved, saved.shared ? await shared.tunnelSecret(saved) : null);
    }
    return saved;
  });
  // ¿Se puede entrar directo a esta casa? (Solo mira, no abre nada.)
  handle('connection:probe', async () => {
    const link = new DirectLink();
    const mine = await publicIp();
    try {
      await link.locate();
    } catch (err) {
      return { ok: false, text: err.message };
    }
    const external = await link.externalIp();
    if (privateIp(external) || (mine && external !== mine)) return { ok: false, text: 'Tu proveedor de internet usa CGNAT: no se puede entrar directo. Usá playit o Tailscale.' };
    return { ok: true, text: 'Tu router deja entrar directo: es la opción con menos ping.' };
  });
  handle('connection:newAddress', async (id) => {
    const meta = await store.get(id);
    return tunnel.newAddress(meta.shared ? await shared.tunnelSecret(meta) : null);
  });
  handle('app:log', async () => {
    if (applog.path() && fs.existsSync(applog.path())) await shell.showItemInFolder(applog.path());
  });

  handle('shared:status', async (id) => shared.status(await store.get(id)));
  handle('shared:statuses', () => sharedStatuses);
  handle('shared:delivery', () => deliveryState());
  handle('shared:share', async (id, { includeTunnel } = {}) => {
    requireStopped(id, 'compartirlo');
    const folder = await pickFolder('Elegí una carpeta vacía dentro de Google Drive, Dropbox, OneDrive o iCloud Drive');
    if (!folder) return null;
    const own = includeTunnel ? await tunnel.secret() : null;
    const meta = await shared.share(id, folder, { tunnelSecret: own, address: own ? tunnel.state().address : null });
    activity.log(meta, 'share').catch(() => {});
    pollShared().catch(() => {});
    return meta;
  });
  // Pasa el túnel de playit de esta compu al grupo: desde ahí todos usan la
  // misma dirección, sin importar quién lo prenda.
  handle('shared:shareTunnel', async (id) => {
    const meta = await store.get(id);
    if (!meta.shared) throw new Error('Este server no es compartido.');
    const secret = await tunnel.secret();
    if (!secret) throw new Error('Primero conectá tu cuenta de playit: elegí "Túnel de playit", guardá y prendé el server una vez.');
    await shared.setTunnel(meta, secret);
    if (isRunning(id)) {
      await tunnel.stop();
      startTunnel(meta, secret);
    }
    pollShared().catch(() => {});
    return shared.status(meta);
  });
  // Vuelve atrás: el grupo deja de tener túnel y cada uno usa lo que eligió en
  // "Cómo entran tus amigos" (Tailscale por defecto).
  handle('shared:unshareTunnel', async (id) => {
    const meta = await store.get(id);
    if (!meta.shared) throw new Error('Este server no es compartido.');
    await shared.clearTunnel(meta);
    if (isRunning(id)) {
      await tunnel.stop();
      startTunnel(meta, null);
    }
    pollShared().catch(() => {});
    return shared.status(meta);
  });
  handle('shared:join', async () => {
    const folder = await pickFolder('Elegí la carpeta del server que te compartieron');
    if (!folder) return null;
    const meta = await shared.join(folder);
    activity.log(meta, 'join-shared').catch(() => {});
    pollShared().catch(() => {});
    return meta;
  });
  // Sin carpeta en la nube: directo entre las compus.
  handle('shared:shareDirect', async (id, { includeTunnel } = {}) => {
    requireStopped(id, 'compartirlo');
    const before = await store.get(id);
    if (before.shared && before.shared.p2p) throw new Error('Este server ya se comparte directo.');
    await p2p.start((received, total) => send('install:progress', { step: 'p2p', received, total }));
    let meta;
    if (before.shared) {
      // Pasa el grupo de la carpeta de antes a la de Bloque. La vieja no se toca.
      const status = await shared.status(before);
      if (!status || !status.available) throw new Error('No encuentro la carpeta compartida de ahora en esta compu.');
      if (status.host && !status.hostIsMe) throw new Error(`Lo tiene prendido ${status.host}. Pasalo cuando lo apague.`);
      if (status.savingBy) throw new Error(`${status.savingBy} está subiendo el mundo. Pasalo cuando termine.`);
      await shared.pull(before);
      const { sharedId, folder } = before.shared;
      const target = p2p.folder(sharedId);
      if (fs.existsSync(path.join(target, 'bloque-compartido.json'))) throw new Error('Ya hay una copia directa de este grupo en esta compu.');
      await fs.promises.cp(folder, target, { recursive: true, mode: fs.constants.COPYFILE_FICLONE, filter: (src) => !['bloque-app', 'prendido.json', '.DS_Store'].includes(path.basename(src)) });
      const fresh = await store.get(id);
      meta = await store.setFlags(id, { shared: { ...fresh.shared, folder: target, p2p: true } });
      await p2p.create(sharedId, meta.name);
    } else {
      const sharedId = require('crypto').randomUUID();
      const target = p2p.folder(sharedId);
      await fs.promises.mkdir(target, { recursive: true });
      const own = includeTunnel ? await tunnel.secret() : null;
      meta = await shared.share(id, target, { tunnelSecret: own, address: own ? tunnel.state().baseAddress : null, sharedId, p2p: true });
      await p2p.create(sharedId, meta.name);
    }
    activity.log(meta, 'share').catch(() => {});
    pollShared().catch(() => {});
    return meta;
  });
  handle('p2p:state', () => p2p.state());
  handle('p2p:invite', async (id) => {
    const meta = await store.get(id);
    return p2p.invite(meta.shared && meta.shared.sharedId);
  });
  handle('p2p:cancel', async (sharedId) => {
    const group = p2p.data.groups[sharedId];
    if (!group || group.joined) throw new Error('Ese grupo ya está sumado.');
    await p2p.leave(sharedId);
    await shell.trashItem(p2p.folder(sharedId)).catch(() => {});
    send('p2p:state', p2p.state());
  });
  handle('shared:joinByCode', async (code) => {
    const direct = parseCode(code);
    if (direct) {
      const already = (await store.list()).find((s) => s.shared && s.shared.sharedId === direct.sharedId);
      if (already) throw new Error(`Ya tenés este server: "${already.name}".`);
      await p2p.join(code, (received, total) => send('install:progress', { step: 'p2p', received, total }));
      return { pending: true };
    }
    const meta = await shared.joinByCode(code);
    activity.log(meta, 'join-shared').catch(() => {});
    pollShared().catch(() => {});
    return meta;
  });
  handle('shared:versions', async (id) => shared.versions(await store.get(id)));
  handle('shared:restoreVersion', async (id, name) => {
    requireStopped(id, 'volver a otra versión');
    await shared.restoreVersion(id, name);
    activity.log(await store.get(id), 'shared-restore', { version: name }).catch(() => {});
  });

  handle('update:state', () => updater.available);

  // Invitados: en la compu del dueño (permiso en GitHub) y en la de cada admin
  // (con la llave que le deja el dueño, ver invites.js).
  const invites = new Invites({ github });
  handle('invites:state', async () => {
    if (!isAdmin()) return { admin: false, list: [] };
    const acc = await invites.access().catch(() => null);
    if (acc && acc.needsCode) return { admin: false, needsCode: true, list: [] };
    if (!acc || !acc.token) return { admin: false, list: [] };
    return { admin: true, list: await invites.list() };
  });
  // Un admin que entró con una versión anterior de Bloque pone su código una vez.
  handle('invites:unlock', async (code) => {
    await github.rememberCode(String(code || ''));
    await invites.access({ fresh: true });
    return true;
  });
  handle('role:get', () => ({ admin: isAdmin() }));
  handle('invites:add', (name) => invites.add(name));
  handle('invites:setAdmin', (name, on) => invites.setAdmin(name, on));
  handle('invites:remove', (name) => invites.remove(name));
  handle('update:install', () => installUpdate());

  handle('open:external', async (key) => {
    const state = tunnel.state();
    const url = key === 'claim' ? state.claimUrl : EXTERNAL_LINKS[key];
    if (!url) throw new Error('Enlace desconocido.');
    await shell.openExternal(url);
  });
  handle('clipboard:copy', (text) => clipboard.writeText(String(text)));
}

async function retryTunnel() {
  const { serverId } = runner.state();
  if (!serverId || !runner.proc) throw new Error('Prendé el server para conectar el túnel.');
  const meta = await store.get(serverId);
  const sharedSecret = meta.shared ? await shared.tunnelSecret(meta) : null;
  await tunnel.stop();
  await startTunnel(meta, sharedSecret);
  if (tunnel.state().status === 'error') throw new Error(tunnel.state().error);
}

function startServer(id) {
  if (startingId) return Promise.reject(new Error(startingId === id ? 'Ese server ya se está prendiendo.' : 'Ya se está prendiendo otro server.'));
  if (runner.proc) return Promise.reject(new Error(runner.state().serverId === id ? 'Ese server ya está prendido.' : 'Ya hay otro server prendido. Apagalo primero.'));
  startingId = id;
  // Uno que se estaba reiniciando queda apagado del todo (si es otro).
  const gap = restarting;
  restarting = null;
  const work = (async () => {
    if (gap && gap.id !== id) await endSession(gap.id);
    await stateWork;
    // Si recién se apagó, primero termina de guardarse (y de subirse).
    const waiting = savingWorld > 0;
    if (waiting) send('shared:changed', { serverId: id, status: 'saving' });
    try {
      await shared.exclusive(id, () => launchServer(id));
    } finally {
      if (waiting) send('shared:changed', { serverId: id, status: 'ready' });
    }
  })().finally(() => {
    startingId = null;
  });
  startWork = work.catch(() => {});
  return work;
}

async function launchServer(id) {
  let meta = await store.get(id);
  if (!meta.shared) {
    const prep = await prepareStart(meta);
    await runner.start(id, { trial: prep.trial }).catch((err) => startFailed(meta, err));
    features.afterStart(prep.notes);
    startTunnel(meta);
  } else {
    // Server compartido: se toma, se trae lo último y recién ahí se prende.
    let alone = false;
    const pulled = {};
    if (meta.shared.p2p) {
      const live = await p2p.prepare(meta.shared.sharedId);
      alone = live.members > 1 && !live.peers;
      // Si la compu que tiene lo último no está, se prende con lo de esta.
      pulled.offline = !live.receiving;
    }
    await shared.acquire(meta);
    try {
      send('shared:changed', { serverId: id, status: 'downloading' });
      meta = await shared.pull(meta, (p) => send('shared:changed', { serverId: id, status: 'downloading', ...p }), pulled);
      send('shared:changed', { serverId: id, status: 'ready' });
      const prep = await prepareStart(meta);
      await runner.start(id, { trial: prep.trial }).catch((err) => startFailed(meta, err));
      features.afterStart(prep.notes);
      shared.startHeartbeat(meta, () => ({ players: runner.state().players }));
      if (pulled.usedLocal) {
        const who = pulled.usedLocal.savedBy ? pulled.usedLocal.savedBy.replace(/\s*\(.*\)$/, '') : 'otra persona';
        runner.pushLine(`La última versión la guardó ${who}, pero su compu no está conectada y no llegó a pasarla. Prendí con la versión de esta compu. No se pierde nada: al apagar queda como la del grupo la que tenga más tiempo de juego, y la otra en el Historial.`, 'info');
        notify('Prendí con la versión de esta compu', `La última la tiene ${who} y su compu no está conectada. Las dos quedan guardadas.`);
      } else if (alone) runner.pushLine('Ninguna otra compu del grupo está conectada: uso la última versión que hay en esta. Si alguien jugó después, queda como la del grupo la que tenga más tiempo de juego, y la otra en el Historial.', 'info');
    } catch (err) {
      await shared.release(meta).catch(() => {});
      send('shared:changed', { serverId: id, status: 'ready' });
      throw err;
    }
    startTunnel(meta, await shared.tunnelSecret(meta));
  }
  chats.set(id, []);
  activity.log(meta, 'start').catch(() => {});
}

async function prepareStart(meta) {
  const prep = await features.beforeStart(meta);
  await prepareVoice(meta, meta.shared ? await shared.tunnelSecret(meta) : null).catch(() => {});
  return prep;
}

// Si la puerta de una red no llega a prender, sus servers no quedan prendidos.
async function startFailed(meta, err) {
  if (isProxy(meta)) await features.stopNetwork(meta).catch(() => {});
  throw err;
}

async function stopServer() {
  const gap = restarting;
  restarting = null;
  // Se estaba reiniciando: no hay proceso que cerrar, pero sí mundo que guardar.
  if (gap && !runner.proc) {
    if (!gap.resumed) await endSession(gap.id);
    return;
  }
  await runner.stop();
}

// ---------- Ventana, bandeja y menú ----------

// Tamaño de letra (accesibilidad): agranda toda la interfaz de forma pareja.
function applyZoom() {
  if (win && !win.isDestroyed() && settings) win.webContents.setZoomFactor(Number(settings.get().fontScale) || 1);
}

function showWindow() {
  if (!win) createWindow();
  else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 900,
    minHeight: 580,
    backgroundColor: '#14171c',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.on('did-finish-load', applyZoom);
  // Si la ventana se rompe, se vuelve a cargar: el server sigue prendido igual.
  win.webContents.on('render-process-gone', (_e, details) => {
    applog.log('ventana', `Se cerró la ventana: ${details.reason}`);
    if (!appQuitting && details.reason !== 'clean-exit') setTimeout(() => win && !win.isDestroyed() && win.webContents.reload(), 1000);
  });
  // La ventana solo muestra la interfaz de la app: cualquier enlace o intento
  // de navegar a otro lado se bloquea. (El mapa va en un iframe y navega solo adentro.)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  // Al cerrar la ventana, la app sigue en la barra de menú (si está activado).
  win.on('close', (event) => {
    if (appQuitting || !settings.get().keepInTray) return;
    event.preventDefault();
    win.hide();
    if (!settings.get().trayHintShown) {
      settings.set({ trayHintShown: true }).catch(() => {});
      notify('Bloque sigue abierto', `Lo encontrás en ${process.platform === 'darwin' ? 'la barra de menú, arriba a la derecha' : 'la bandeja, abajo a la derecha'}. Desde ahí lo podés prender, apagar o cerrar.`);
    }
  });
  win.on('closed', () => {
    win = null;
  });

  if (process.env.BLOQUE_UI_TEST) {
    // Solo para pruebas (npm run test:ui): corre las pruebas en la ventana y cierra.
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        let result;
        try {
          result = await win.webContents.executeJavaScript(fs.readFileSync(process.env.BLOQUE_UI_TEST, 'utf8'));
        } catch (err) {
          result = { passed: 0, failed: 1, log: [`Las pruebas no pudieron correr: ${err.message}`] };
        }
        if (process.env.BLOQUE_SCREENSHOT) await fs.promises.writeFile(process.env.BLOQUE_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
        process.stdout.write(`${JSON.stringify(result)}\n`);
        appQuitting = true;
        app.exit(result.failed ? 1 : 0);
      }, 2500);
    });
  } else if (process.env.BLOQUE_SCREENSHOT) {
    // Solo para pruebas: guarda una captura de la ventana y cierra.
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        if (process.env.BLOQUE_SCREENSHOT_JS) {
          await win.webContents.executeJavaScript(process.env.BLOQUE_SCREENSHOT_JS).catch(() => {});
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        const image = await win.webContents.capturePage();
        await fs.promises.writeFile(process.env.BLOQUE_SCREENSHOT, image.toPNG());
        appQuitting = true;
        app.quit();
      }, Number(process.env.BLOQUE_SCREENSHOT_DELAY || 2500));
    });
  }
}

function trayImage() {
  const assets = path.join(__dirname, 'assets');
  const image = nativeImage.createFromPath(path.join(assets, process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'));
  if (process.platform === 'darwin') image.setTemplateImage(true);
  return image;
}

async function updateTray() {
  if (!tray || tray.isDestroyed()) return;
  const servers = await store.list().catch(() => []);
  const state = runner.state();
  const items = [];
  const running = servers.find((s) => s.id === state.serverId && runner.proc);
  if (running) {
    const label = { starting: 'Prendiendo…', running: 'Prendido', stopping: 'Apagando…' }[state.status] || state.status;
    items.push({ label: `${running.name}: ${label}`, enabled: false });
    if (state.status === 'running') items.push({ label: `Jugando: ${state.players.length ? state.players.join(', ') : 'nadie'}`, enabled: false });
    const address = tunnel.state().address;
    if (address) items.push({ label: `Copiar dirección (${address})`, click: () => clipboard.writeText(address) });
    items.push({ label: 'Apagar', click: () => stopServer().catch(() => {}), enabled: state.status !== 'stopping' });
    items.push({ label: 'Reiniciar', click: () => restartServer(running.id, 'manual').catch(() => {}), enabled: state.status === 'running' });
    items.push({ type: 'separator' });
  }
  const others = servers.filter((s) => !running || s.id !== running.id);
  if (others.length) {
    items.push({ label: running ? 'Otros servers' : 'Prender', enabled: false });
    for (const s of others) {
      const status = sharedStatuses[s.id];
      const elsewhere = status && status.host && !status.hostIsMe;
      items.push({
        label: elsewhere ? `${s.name} (lo prendió ${status.host.replace(/\s*\(.*\)$/, '')})` : s.name,
        enabled: !running && !elsewhere && s.eulaAccepted,
        click: () => startServer(s.id).catch((err) => notify('No se pudo prender', err.message)),
      });
    }
    items.push({ type: 'separator' });
  }
  items.push({ label: 'Abrir Bloque', click: showWindow });
  items.push({
    label: 'Salir',
    click: () => {
      appQuitting = true;
      app.quit();
    },
  });
  tray.setContextMenu(Menu.buildFromTemplate(items));
  tray.setToolTip(running ? `Bloque: ${running.name} ${state.status === 'running' ? 'prendido' : '…'}` : 'Bloque');
  if (process.platform === 'darwin') tray.setTitle(running && state.status === 'running' ? ` ${state.players.length}` : '');
}

function createTray() {
  tray = new Tray(trayImage());
  tray.on('click', () => {
    if (process.platform === 'win32') showWindow();
  });
  updateTray();
}

// Menú de la app con atajos de teclado. Cada atajo se lo pasa a la ventana.
function buildMenu() {
  const shortcut = (name) => () => {
    showWindow();
    send('shortcut', name);
  };
  const template = [
    ...(process.platform === 'darwin'
      ? [
          {
            label: 'Bloque',
            submenu: [
              { role: 'about', label: 'Acerca de Bloque' },
              { type: 'separator' },
              { label: 'Ajustes de la app…', accelerator: 'CmdOrCtrl+,', click: shortcut('app-settings') },
              { type: 'separator' },
              { role: 'hide', label: 'Ocultar Bloque' },
              { role: 'hideOthers', label: 'Ocultar otros' },
              { type: 'separator' },
              { role: 'quit', label: 'Salir de Bloque' },
            ],
          },
        ]
      : []),
    {
      label: 'Server',
      submenu: [
        { label: 'Nuevo server…', accelerator: 'CmdOrCtrl+N', click: shortcut('new') },
        { label: 'Prender / apagar', accelerator: 'CmdOrCtrl+Shift+P', click: shortcut('power') },
        { label: 'Reiniciar', accelerator: 'CmdOrCtrl+Shift+R', click: shortcut('restart') },
        { type: 'separator' },
        { label: 'Copiar dirección', accelerator: 'CmdOrCtrl+Shift+C', click: shortcut('copy') },
        { label: 'Escribir un comando', accelerator: 'CmdOrCtrl+K', click: shortcut('command') },
        { label: 'Buscar en la consola', accelerator: 'CmdOrCtrl+F', click: shortcut('find') },
        { label: 'Diagnosticar', accelerator: 'CmdOrCtrl+D', click: shortcut('diagnose') },
        { type: 'separator' },
        { label: 'Server anterior', accelerator: 'CmdOrCtrl+Up', click: shortcut('prev-server') },
        { label: 'Server siguiente', accelerator: 'CmdOrCtrl+Down', click: shortcut('next-server') },
        ...(process.platform !== 'darwin' ? [{ type: 'separator' }, { label: 'Ajustes de la app…', accelerator: 'Ctrl+,', click: shortcut('app-settings') }] : []),
      ],
    },
    { label: 'Edición', submenu: [{ role: 'undo', label: 'Deshacer' }, { role: 'redo', label: 'Rehacer' }, { type: 'separator' }, { role: 'cut', label: 'Cortar' }, { role: 'copy', label: 'Copiar' }, { role: 'paste', label: 'Pegar' }, { role: 'selectAll', label: 'Seleccionar todo' }] },
    {
      label: 'Ver',
      submenu: [
        ...['Consola', 'Chat', 'Jugadores', 'Grupo', 'Mundo', 'Mods', 'Rendimiento', 'Historial', 'Ajustes'].map((label, i) => ({
          label,
          accelerator: `CmdOrCtrl+${i + 1}`,
          click: shortcut(`tab-${i + 1}`),
        })),
        { type: 'separator' },
        { label: 'Atajos de teclado', accelerator: 'CmdOrCtrl+/', click: shortcut('help') },
        { role: 'togglefullscreen', label: 'Pantalla completa' },
        ...(app.isPackaged ? [] : [{ role: 'toggleDevTools', label: 'Herramientas de desarrollo' }, { role: 'reload', label: 'Recargar' }]),
      ],
    },
    { label: 'Ventana', submenu: [{ role: 'minimize', label: 'Minimizar' }, { role: 'close', label: 'Cerrar ventana' }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- Entrada: solo cuentas de GitHub con acceso al repo ----------

// En desarrollo (npm start) no se pide, salvo con BLOQUE_GATE=1 para probarla.
function gateEnabled() {
  return github.configured() && (app.isPackaged || process.env.BLOQUE_GATE === '1');
}

// ¿Quien usa esta compu es admin? Lo dice su código de invitación. En desarrollo
// sí, salvo con BLOQUE_ROLE=miembro para probar cómo lo ve un amigo.
let adminByCode = false;

function isAdmin() {
  if (!gateEnabled()) return app.isPackaged || process.env.BLOQUE_ROLE !== 'miembro';
  return adminByCode;
}

function setAdmin(on) {
  const next = Boolean(on);
  if (next === adminByCode) return;
  adminByCode = next;
  applog.log('rol', next ? 'admin' : 'miembro');
  send('role:changed', { admin: isAdmin() });
}

// Muestra la pantalla de entrada hasta que pongan un código de invitación válido.
// Devuelve false si la persona cerró la ventana sin entrar.
async function passGate() {
  if (!gateEnabled()) return true;
  let status = await github.check();
  if (status.ok) {
    setAdmin(status.admin);
    if (status && status.ok && shared) shared.setInvitedName(status.name);
    return true;
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      ipcMain.removeHandler('gate:status');
      ipcMain.removeHandler('gate:enter');
      resolve(ok);
    };
    ipcMain.handle('gate:status', () => status);
    ipcMain.handle('gate:enter', async (_e, code) => {
      status = await github.check({ code: String(code || '') });
      if (status.ok) {
        setAdmin(status.admin);
        if (status && status.ok && shared) shared.setInvitedName(status.name);
        finish(true);
      }
      return status;
    });
    gateWin = new BrowserWindow({
      width: 460,
      height: 420,
      resizable: false,
      title: 'Bloque',
      backgroundColor: '#101318',
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
      webPreferences: { preload: path.join(__dirname, 'gate-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    gateWin.setMenuBarVisibility(false);
    gateWin.loadFile(path.join(__dirname, '..', 'renderer', 'gate.html'));
    gateWin.on('closed', () => {
      gateWin = null;
      finish(false);
    });
  });
}

app.whenReady().then(async () => {
  if (!onlyOne) return;
  const dataDir = app.getPath('userData');
  applog.init(dataDir);
  applog.log('app', `Bloque ${app.getVersion()} en ${process.platform}-${process.arch}`);
  github = new GithubAccess({ dataDir });
  if (!(await passGate())) {
    app.exit(0);
    return;
  }
  binDir = app.isPackaged ? path.join(process.resourcesPath, 'bin') : path.join(__dirname, '..', '..', 'bin');
  if (process.platform === 'darwin' && !app.isPackaged) app.dock.setIcon(path.join(__dirname, 'assets', 'icon.png'));
  store = new ServerStore(dataDir);
  runner = new ServerRunner(store);
  tunnel = new Tunnel({ dataDir, binDir });
  players = new Players(store, runner);
  backups = new Backups(store, runner);
  shared = new Shared(store, dataDir);
  settings = new Settings(dataDir);
  activity = new Activity(dataDir, () => shared.me());
  monitor = new Monitor(runner, store);
  worlds = new Worlds(store, runner);
  updater = new Updater({ app, dataDir, settings, machine: () => shared.me(), github });
  await settings.load();
  shared.hosting = hosting;
  p2p = new P2P({ dataDir, machine: () => shared.me() });
  await p2p.load();
  shared.p2p = p2p;
  p2p.on('state', (state) => send('p2p:state', state));
  p2p.on('member', ({ sharedId, name }) => {
    store.list().then((list) => {
      const meta = list.find((s) => s.shared && s.shared.sharedId === sharedId);
      notify(`${name} se sumó al grupo`, meta ? meta.name : 'Bloque');
    });
  });
  let joining = false;
  p2p.on('ready', async (sharedId) => {
    if (joining) return;
    joining = true;
    try {
      const meta = await shared.join(p2p.folder(sharedId), { p2p: true });
      await p2p.markJoined(sharedId, meta.name);
      activity.log(meta, 'join-shared').catch(() => {});
      send('p2p:joined', { serverId: meta.id, name: meta.name });
      notify('Ya tenés el server', `${meta.name} está listo: lo podés prender cuando quieras.`);
    } catch (err) {
      applog.log('directo', `Todavía no se pudo sumar: ${err.message}`);
    } finally {
      joining = false;
    }
  });
  await tunnel.init();
  awake = new Awake({ powerSaveBlocker, powerMonitor });
  awake.on('sleep', onSleep);
  awake.on('wake', (ms) => onWake(ms).catch(() => {}));
  features = createFeatures({
    store,
    runner,
    tunnel,
    players,
    backups,
    shared,
    settings,
    activity,
    monitor,
    worlds,
    binDir,
    chats,
    send,
    notify,
    mutate,
    isRunning,
    isStarting: () => Boolean(startingId) || Boolean(restarting),
    requireStopped,
    startServer,
    stopServer,
    sayToAll,
    discord,
    pushChat,
    lanAddress,
    startTunnel,
    sharedStatuses: () => sharedStatuses,
  });

  runner.on('line', (line) => {
    send('runner:line', line);
    features.onLine(line).catch(() => {});
    const progress = tools.parseChunky(line.text);
    if (progress && session) {
      session.pregen = { ...(session.pregen || {}), ...progress };
      send('pregen:state', { serverId: session.id, ...session.pregen });
      if (progress.status === 'done') store.get(session.id).then((meta) => notify('Mundo pregenerado', `Terminó de generar el mundo de ${meta.name}.`)).catch(() => {});
    }
  });
  runner.on('state', (state) => {
    stateWork = Promise.all([stateWork, onRunnerState(state).catch((err) => applog.log('server', err && err.message))]);
  });
  runner.on('join', async (name) => {
    const { serverId } = runner.state();
    const meta = await store.get(serverId).catch(() => null);
    if (!meta) return;
    players.onJoin(serverId, name).catch(() => {});
    pushChat(serverId, { system: 'join', name, at: new Date().toISOString() });
    activity.log(meta, 'player-join', { player: name }).catch(() => {});
    discord(meta, `➕ **${name}** entró a ${meta.name}.`);
    if (settings.get().notifyJoins && (!win || !win.isFocused())) notify(`${name} entró al server`, meta.name);
    send('sound', 'join');
    if (meta.shared) shared.beatNow(serverId);
    features.onJoin(meta, name).catch(() => {});
  });
  runner.on('leave', async (name) => {
    const { serverId } = runner.state();
    const meta = await store.get(serverId).catch(() => null);
    if (!meta) return;
    pushChat(serverId, { system: 'leave', name, at: new Date().toISOString() });
    activity.log(meta, 'player-leave', { player: name }).catch(() => {});
    discord(meta, `➖ **${name}** salió de ${meta.name}.`);
    if (meta.shared) shared.beatNow(serverId);
    features.onLeave(meta, name);
  });
  runner.on('chat', async (message) => {
    const { serverId } = runner.state();
    if (!serverId) return;
    pushChat(serverId, message);
    const meta = await store.get(serverId).catch(() => null);
    if (meta) features.onChat(meta, message).catch(() => {});
  });
  monitor.on('sample', (sample) => {
    send('monitor:sample', sample);
    features.onSample(sample);
  });

  let lastTunnel = '';
  let lastVoice = null;
  tunnel.on('log', (text) => {
    if (/error|warn|fail/i.test(text)) applog.log('playit', text.trim());
  });
  tunnel.on('state', async (state) => {
    send('tunnel:state', state);
    // Solo vuelve a comprobar cuando cambia algo que importa.
    const key = [state.mode, state.status, state.baseAddress, state.publicPort].join('|');
    if (key !== lastTunnel) {
      lastTunnel = key;
      applog.log('tunel', `${state.mode}: ${state.status}${state.error ? ` (${state.error})` : ''}`);
      maybeCheck();
    }
    updateTray();
    updateName(state).catch(() => {});
    if (state.voiceAddress !== lastVoice) {
      lastVoice = state.voiceAddress;
      onVoiceAddress(state.voiceAddress).catch(() => {});
    }
    // Guarda la dirección del túnel compartido para mostrarla aunque esté apagado.
    const { serverId } = runner.state();
    if (state.status === 'online' && state.address && serverId && runner.proc) {
      const meta = await store.get(serverId).catch(() => null);
      // Solo la del túnel del grupo: la de Tailscale o la propia es de esta compu.
      if (meta && meta.shared && state.mode === 'playit' && (await shared.tunnelSecret(meta))) {
        shared.setAddress(meta, state.address, state.bedrockAddress ? `${state.bedrockAddress}:${state.bedrockPort}` : undefined).catch(() => {});
      }
    }
  });
  // Si el túnel se vincula con el server ya prendido, se conecta en el momento.
  let wasLinked = tunnel.state().linked;
  tunnel.on('state', async (state) => {
    const justLinked = state.linked && !wasLinked;
    wasLinked = state.linked;
    const running = runner.state();
    if (justLinked && running.serverId && runner.proc) {
      const meta = await store.get(running.serverId);
      if (!meta.shared || !(await shared.tunnelSecret(meta))) startTunnel(meta);
    }
  });
  settings.on('change', (values) => {
    send('settings:changed', values);
    applyZoom();
    refreshAwake();
  });

  registerIpc();
  features.register(handle);
  features.startup().catch(() => {});
  if (Object.keys(p2p.data.groups).length) p2p.start().catch((err) => applog.log('directo', err.message));
  setInterval(() => features.tick().catch(() => {}), AUTOMATION_MS);
  buildMenu();
  createWindow();
  if (gateWin) gateWin.destroy();
  createTray();
  setInterval(() => automationTick().catch(() => {}), AUTOMATION_MS);
  setInterval(() => publicWatch().catch(() => {}), 60000);
  sharedLoop().catch(() => {});
  setInterval(() => sharedLoop().catch(() => {}), SHARED_POLL_MS);
  app.on('activate', showWindow);
});

// Antes de salir, deja que el server guarde el mundo y se cierre bien.
let quitting = false;
app.on('before-quit', (event) => {
  // El mundo de la última partida todavía no le llegó a nadie: si se cierra
  // ahora, los demás prenden la versión anterior. Se pregunta una vez.
  if (!quitting && !quitAnyway && undelivered.size && !runner.proc) {
    event.preventDefault();
    const names = [...undelivered.values()].map((e) => e.name).join(', ');
    const options = {
      type: 'warning',
      buttons: ['Dejar Bloque abierto', 'Cerrar igual'],
      defaultId: 0,
      cancelId: 0,
      message: 'Tu mundo todavía no le llegó a nadie',
      detail: `Lo que jugaron en ${names} está guardado solo en esta compu. Si cerrás Bloque, tus amigos van a prender la versión anterior hasta que lo vuelvas a abrir mientras ellos también lo tienen abierto.\n\nDejalo abierto (y la compu prendida) hasta que otra compu del grupo abra Bloque: te aviso cuando le llegue.`,
    };
    (win && !win.isDestroyed() && win.isVisible() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))
      .then(({ response }) => {
        if (response !== 1) {
          appQuitting = false;
          return;
        }
        quitAnyway = true;
        app.quit();
      })
      .catch(() => {});
    return;
  }
  appQuitting = true;
  if (quitting || !runner || (!runner.proc && !startingId && !restarting && !tunnel.proc && !tunnel.direct && !savingWorld && !(p2p && p2p.proc) && !backups.busy.size && !(features && features.pool.state().length))) {
    if (features && !quitting) features.shutdown().catch(() => {});
    return;
  }
  event.preventDefault();
  quitting = true;
  // Si justo se estaba prendiendo, se espera un poco para poder cerrarlo bien.
  stopServer()
    .catch(() => {})
    .then(() => Promise.race([startWork, new Promise((resolve) => setTimeout(resolve, 30000))]))
    .then(() => Promise.allSettled([stopServer(), tunnel.stop(), features ? features.shutdown() : null]))
    // Recién después de apagarse empieza el backup y la subida.
    .then(() => stateWork)
    .then(() => pendingWork)
    .then(() => p2p && p2p.flush())
    .catch(() => {})
    .then(() => p2p && p2p.stop())
    .catch(() => {})
    .then(() => app.quit());
});

app.on('window-all-closed', () => {
  if (!win) return; // la pantalla de entrada maneja su propio cierre
  if (!settings || !settings.get().keepInTray || appQuitting) app.quit();
});
