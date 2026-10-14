const os = require('os');
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, shell, clipboard, dialog } = require('electron');
const { ServerStore } = require('./core/servers');
const { ServerRunner } = require('./core/runner');
const { Tunnel } = require('./core/tunnel');
const { listVersions, SERVER_TYPES } = require('./core/versions');
const { pingServer } = require('./core/ping');
const { Players } = require('./core/players');
const { Backups } = require('./core/backups');
const { healthCommands, healthSupported } = require('./core/health');
const { Shared } = require('./core/shared');

const EXTERNAL_LINKS = {
  eula: 'https://aka.ms/MinecraftEULA',
  playit: 'https://playit.gg/account/tunnels',
};

let win = null;
let store = null;
let runner = null;
let tunnel = null;
let players = null;
let backups = null;
let shared = null;
// Trabajo que sigue al apagar el server (backup y, si es compartido, subirlo).
// La app espera a que termine antes de cerrarse.
let pendingWork = Promise.resolve();
let checkRun = 0;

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

// Cuando el server y el túnel están arriba, consulta la dirección pública como
// lo haría el juego de un amigo, para confirmar que se puede entrar desde afuera.
async function checkPublicAddress() {
  const run = ++checkRun;
  // Con el puerto explícito la comprobación no depende de que el DNS de esta
  // red resuelva los registros SRV.
  const { address: domain, publicPort } = tunnel.state();
  const address = domain && publicPort ? `${domain}:${publicPort}` : domain;
  const { serverId } = runner.state();
  if (!address || !serverId) return;
  const meta = await store.get(serverId).catch(() => null);
  send('tunnel:check', { status: 'checking' });

  let last = { status: 'failed', error: 'No respondió.' };
  // playit tarda cerca de medio minuto en activar el túnel después de conectarse.
  for (let attempt = 0; attempt < 15; attempt++) {
    if (run !== checkRun || runner.state().status !== 'running' || tunnel.state().status !== 'online') return;
    try {
      const result = await pingServer(address);
      const ours = meta && result.motd.includes(meta.name);
      last = { status: ours ? 'ok' : 'unsure', ms: result.ms };
      if (ours) break;
    } catch (err) {
      last = { status: 'failed', error: err.message };
    }
    await new Promise((resolve) => setTimeout(resolve, 4000));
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
  if (meta) await applyHealth(meta).catch(() => {});
}

// Al apagar el server queda un backup del mundo, salvo que se haya desactivado.
// Si el server es compartido, después se sube a la carpeta compartida y se
// libera para que lo pueda prender otro.
function afterStop(id) {
  pendingWork = pendingWork
    .then(async () => {
      const meta = await store.get(id).catch(() => null);
      if (!meta) return;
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
          await shared.push(await store.get(id));
          send('shared:changed', { serverId: id, status: 'uploaded' });
        } catch (err) {
          send('shared:changed', { serverId: id, status: 'failed', error: err.message });
        } finally {
          await shared.release(meta).catch(() => {});
        }
      }
    })
    .catch(() => {});
}

// Los cambios a un server compartido apagado se hacen tomándolo un momento:
// se trae lo último, se cambia y se sube.
async function mutate(id, change) {
  const meta = await store.get(id);
  const hostingHere = runner.state().serverId === id && runner.proc;
  if (!meta.shared || hostingHere) return change();
  return shared.withSession(id, change);
}

function startTunnel(meta, sharedSecret) {
  if (!sharedSecret && !tunnel.state().linked) return;
  const progress = (received, total) => send('install:progress', { step: 'tunnel', received, total });
  tunnel.start(meta.port, progress, { sharedSecret }).catch(() => {});
}

async function pickFolder(title) {
  const result = await dialog.showOpenDialog(win, { title, properties: ['openDirectory', 'createDirectory'] });
  return result.canceled ? null : result.filePaths[0];
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return { ok: true, value: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  });
}

function registerIpc() {
  handle('app:info', () => ({
    ram: ramInfo(),
    types: SERVER_TYPES,
    lanAddress: lanAddress(),
    platform: process.platform,
  }));

  handle('versions:list', (type) => listVersions(type));

  handle('servers:list', async () => (await store.list()).map((meta) => ({ ...meta, skins: store.hasSkins(meta) })));
  handle('servers:create', (options) => store.create(options, (progress) => send('install:progress', progress)));
  handle('servers:update', (id, patch) => mutate(id, () => store.update(id, patch)));
  handle('servers:acceptEula', (id) => store.acceptEula(id));
  handle('servers:delete', async (id) => {
    if (runner.state().serverId === id && runner.proc) throw new Error('Apagá el server antes de borrarlo.');
    // Va a la papelera, así el mundo se puede recuperar si fue un error.
    await shell.trashItem(store.dir(id));
  });
  handle('servers:openFolder', async (id, sub) => {
    const folders = { mods: 'mods', plugins: 'plugins' };
    const dir = folders[sub] ? path.join(store.dir(id), folders[sub]) : store.dir(id);
    await fs.promises.mkdir(dir, { recursive: true });
    const error = await shell.openPath(dir);
    if (error) throw new Error(error);
  });

  handle('servers:installSkins', (id) => mutate(id, () => store.installSkins(id)));

  handle('players:get', (id) => players.get(id));
  handle('players:add', (id, name) => mutate(id, () => players.add(id, name)));
  handle('players:remove', (id, name) => mutate(id, () => players.remove(id, name)));
  handle('players:setWhitelist', (id, on) => mutate(id, () => players.setWhitelist(id, on)));
  handle('players:setAdmin', (id, name, on) => mutate(id, () => players.setAdmin(id, name, on)));

  handle('addons:search', (id, query) => store.searchAddons(id, query));
  handle('addons:list', (id) => store.listAddons(id));
  handle('addons:install', (id, project, title) => mutate(id, () => store.installAddon(id, project, title)));
  handle('addons:remove', (id, file) => mutate(id, () => store.removeAddon(id, file)));

  handle('backups:list', (id) => backups.list(id));
  handle('backups:create', (id) => backups.create(id));
  handle('backups:restore', (id, file) =>
    mutate(id, async () => {
      await backups.restore(id, file);
      // El mundo restaurado puede tener o no los corazones: se vuelven a aplicar.
      await store.setFlags(id, { healthApplied: null });
    }),
  );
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
  handle('server:start', async (id) => {
    let meta = await store.get(id);
    if (!meta.shared) {
      await runner.start(id);
      startTunnel(meta);
      return;
    }
    // Server compartido: se toma, se trae lo último y recién ahí se prende.
    await shared.acquire(meta);
    try {
      send('shared:changed', { serverId: id, status: 'downloading' });
      meta = await shared.pull(meta);
      send('shared:changed', { serverId: id, status: 'ready' });
      await runner.start(id);
      shared.startHeartbeat(meta);
    } catch (err) {
      await shared.release(meta).catch(() => {});
      send('shared:changed', { serverId: id, status: 'ready' });
      throw err;
    }
    startTunnel(meta, await shared.tunnelSecret(meta));
  });
  handle('server:stop', () => runner.stop());
  handle('server:command', (text) => runner.sendCommand(text));

  handle('tunnel:state', () => tunnel.state());
  handle('tunnel:link', async () => {
    const url = await tunnel.startLink();
    await shell.openExternal(url);
    return url;
  });
  handle('tunnel:cancelLink', () => tunnel.cancelLink());
  handle('tunnel:unlink', () => tunnel.unlink());
  handle('tunnel:retry', async () => {
    const { serverId } = runner.state();
    if (!serverId || !runner.proc) throw new Error('Prendé el server para conectar el túnel.');
    const meta = await store.get(serverId);
    const sharedSecret = meta.shared ? await shared.tunnelSecret(meta) : null;
    await tunnel.stop();
    await tunnel.start(meta.port, undefined, { sharedSecret });
  });

  handle('shared:status', async (id) => shared.status(await store.get(id)));
  handle('shared:share', async (id, { includeTunnel } = {}) => {
    if (runner.state().serverId === id && runner.proc) throw new Error('Apagá el server antes de compartirlo.');
    const folder = await pickFolder('Elegí una carpeta vacía dentro de Google Drive, Dropbox, OneDrive o iCloud Drive');
    if (!folder) return null;
    const own = includeTunnel ? await tunnel.secret() : null;
    return shared.share(id, folder, { tunnelSecret: own, address: own ? tunnel.state().address : null });
  });
  handle('shared:join', async () => {
    const folder = await pickFolder('Elegí la carpeta del server que te compartieron');
    if (!folder) return null;
    return shared.join(folder);
  });

  handle('open:external', async (key) => {
    const state = tunnel.state();
    const url = key === 'claim' ? state.claimUrl : EXTERNAL_LINKS[key];
    if (!url) throw new Error('Enlace desconocido.');
    await shell.openExternal(url);
  });
  handle('clipboard:copy', (text) => clipboard.writeText(String(text)));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 740,
    minWidth: 860,
    minHeight: 560,
    backgroundColor: '#14171c',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // La ventana solo muestra la interfaz de la app: cualquier enlace o intento
  // de navegar a otro lado se bloquea.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.on('closed', () => {
    win = null;
  });
}

app.whenReady().then(async () => {
  const dataDir = app.getPath('userData');
  const binDir = app.isPackaged ? path.join(process.resourcesPath, 'bin') : path.join(__dirname, '..', '..', 'bin');
  store = new ServerStore(dataDir);
  runner = new ServerRunner(store);
  tunnel = new Tunnel({ dataDir, binDir });
  players = new Players(store, runner);
  backups = new Backups(store, runner);
  shared = new Shared(store, dataDir);
  await tunnel.init();

  runner.on('line', (line) => send('runner:line', line));
  runner.on('state', (state) => {
    send('runner:state', state);
    if (state.status === 'stopped' || state.status === 'crashed') tunnel.stop();
    if (state.status === 'running') onServerReady(state.serverId);
    if (state.status === 'stopped' || state.status === 'crashed') afterStop(state.serverId);
    maybeCheck();
  });
  tunnel.on('state', async (state) => {
    send('tunnel:state', state);
    maybeCheck();
    // Guarda la dirección del túnel compartido para mostrarla aunque esté apagado.
    const { serverId } = runner.state();
    if (state.status === 'online' && state.address && serverId && runner.proc) {
      const meta = await store.get(serverId).catch(() => null);
      if (meta && meta.shared) shared.setAddress(meta, state.address).catch(() => {});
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

  registerIpc();
  createWindow();
  app.on('activate', () => {
    if (!win) createWindow();
  });
});

// Antes de salir, deja que el server guarde el mundo y se cierre bien.
let quitting = false;
app.on('before-quit', (event) => {
  if (quitting || !runner || (!runner.proc && !tunnel.proc && !backups.busy.size)) return;
  event.preventDefault();
  quitting = true;
  Promise.allSettled([runner.stop(), tunnel.stop()])
    .then(() => pendingWork)
    .then(() => app.quit());
});

app.on('window-all-closed', () => app.quit());
