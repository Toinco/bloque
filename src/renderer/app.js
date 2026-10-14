const api = window.bloque;
const { blockIcon, landscape, face } = window.pixels;
const $ = (id) => document.getElementById(id);

const STATUS_LABELS = {
  stopped: 'Apagado',
  starting: 'Prendiendo…',
  running: 'Prendido',
  stopping: 'Apagando…',
  crashed: 'Se cerró con error',
};
const MAX_CONSOLE_LINES = 2000;
const SHARED_POLL_MS = 20000;

// Tipos de server en el orden en que se ofrecen al crear uno.
const TYPE_INFO = [
  { type: 'paper', text: 'Vanilla más rápido, con plugins.', tag: 'Recomendado' },
  { type: 'vanilla', text: 'El oficial de Mojang, sin cambios.' },
  { type: 'fabric', text: 'Mods livianos y modernos.' },
  { type: 'forge', text: 'El clásico de los modpacks grandes.' },
  { type: 'neoforge', text: 'Forge moderno, para mods nuevos.' },
];

const state = {
  info: null,
  servers: [],
  selectedId: null,
  runner: { serverId: null, status: 'stopped', players: [] },
  tunnel: { linked: false, status: 'off', address: null, claimUrl: null, error: null },
  check: { status: 'idle' },
  shared: {},
  versions: {},
  creating: false,
};

const selected = () => state.servers.find((s) => s.id === state.selectedId) || null;
const isActive = (server) =>
  Boolean(server) && state.runner.serverId === server.id && !['stopped', 'crashed'].includes(state.runner.status);
const gb = (mb) => `${(mb / 1024).toLocaleString('es', { maximumFractionDigits: 1 })} GB`;
const typeLabel = (type) => (state.info.types[type] ? state.info.types[type].label : type);
const isPaper = (server) => server.type === 'paper';
const sharedStatus = (server) => (server && server.shared ? state.shared[server.id] || null : null);
// Otra compu tiene prendido este server compartido.
const hostedElsewhere = (server) => {
  const s = sharedStatus(server);
  return Boolean(s && s.host && !s.hostIsMe && !isActive(server));
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function img(src, className) {
  const node = el('img', className);
  node.alt = '';
  node.src = src;
  return node;
}

function timeAgo(iso) {
  if (!iso) return '';
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (minutes < 1) return 'recién';
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `hace ${hours} h`;
  const days = Math.round(hours / 24);
  return `hace ${days} día${days === 1 ? '' : 's'}`;
}

let toastTimer = null;
function toast(message, bad = false) {
  const node = $('toast');
  node.textContent = message;
  node.classList.toggle('bad', bad);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, bad ? 7000 : 2800);
}

async function run(action) {
  try {
    return await action();
  } catch (err) {
    toast(err.message, true);
    return undefined;
  }
}

// Pantalla de espera para tareas largas (compartir, sincronizar).
function busy(text) {
  $('busy-text').textContent = text || '';
  $('busy').hidden = !text;
}

// Con un server compartido apagado, cada cambio trae lo último de la carpeta
// compartida y lo vuelve a subir: puede tardar unos segundos.
async function sharedCall(server, ...args) {
  const slow = server && server.shared && !isActive(server);
  if (slow) busy('Sincronizando con la carpeta compartida…');
  try {
    return await api.call(...args);
  } finally {
    if (slow) busy(null);
  }
}

// ---------- Barra lateral ----------

function renderSidebar() {
  $('server-list').replaceChildren(
    ...state.servers.map((server) => {
      const item = el('button', `server-item${server.id === state.selectedId ? ' active' : ''}`);
      const status = state.runner.serverId === server.id ? state.runner.status : 'stopped';
      const iconBox = el('span', 'server-item-icon');
      iconBox.append(img(blockIcon(server.type, server.id), 'pixel'));
      const dot = el('span', 'dot');
      if (status === 'running') dot.classList.add('on');
      else if (status === 'starting' || status === 'stopping') dot.classList.add('busy');
      else if (hostedElsewhere(server)) dot.classList.add('other');
      else dot.hidden = true;
      iconBox.append(dot);

      const text = el('span', 'server-item-text');
      text.append(el('span', 'server-item-name', server.name));
      const sub = el('span', 'server-item-sub', `${typeLabel(server.type)} ${server.mcVersion}`);
      if (server.shared) sub.append(el('span', 'shared-mark', ' · compartido'));
      text.append(sub);
      item.append(iconBox, text);
      item.addEventListener('click', () => selectServer(server.id));
      return item;
    }),
  );

  const t = state.tunnel;
  const dot = $('tunnel-dot');
  dot.className = `dot${t.status === 'online' ? ' on' : t.status === 'starting' || t.status === 'linking' ? ' busy' : t.status === 'error' ? ' bad' : ''}`;
  $('tunnel-summary').textContent = !t.linked
    ? 'Túnel sin conectar'
    : t.status === 'online'
      ? 'Túnel activo'
      : t.status === 'starting'
        ? 'Conectando túnel…'
        : t.status === 'error'
          ? 'Túnel con problemas'
          : 'Túnel listo';
}

// ---------- Vista del server ----------

let lastScene = '';

function renderServer() {
  const server = selected();
  $('empty').hidden = Boolean(server);
  $('server').hidden = !server;
  if (!server) return;

  const mine = state.runner.serverId === server.id;
  const status = mine ? state.runner.status : 'stopped';
  const running = mine && status === 'running';
  const otherBusy = !mine && isActive(state.servers.find((s) => s.id === state.runner.serverId));
  const elsewhere = hostedElsewhere(server);
  const shared = sharedStatus(server);

  // De día cuando está prendido, de noche cuando está apagado.
  const sceneKey = `${server.id}:${running || elsewhere}`;
  if (sceneKey !== lastScene) {
    lastScene = sceneKey;
    $('hero-scene').src = landscape(server.id, { day: running || elsewhere });
    $('hero-icon').src = blockIcon(server.type, server.id);
  }

  $('server-name').textContent = server.name;
  $('tab-mods-label').textContent = isPaper(server) ? 'Plugins' : 'Mods';

  const chips = [
    [`${typeLabel(server.type)} ${server.mcVersion}`, ''],
    [`${gb(server.ramMb)} RAM`, ''],
    [server.onlineMode ? 'Solo premium' : 'Acepta no premium', server.onlineMode ? '' : 'gold'],
  ];
  if (server.shared) chips.push(['Compartido', 'diamond']);
  $('server-chips').replaceChildren(...chips.map(([text, tone]) => el('span', `chip${tone ? ` ${tone}` : ''}`, text)));

  const pill = $('status-pill');
  if (elsewhere) {
    pill.textContent = `Lo prendió ${shared.host}`;
    pill.className = 'pill other';
  } else {
    pill.textContent = STATUS_LABELS[status];
    pill.className = `pill${status === 'running' ? ' running' : status === 'crashed' ? ' crashed' : status !== 'stopped' ? ' busy' : ''}`;
  }

  const power = $('power');
  const on = status === 'starting' || status === 'running' || status === 'stopping';
  power.textContent = on ? 'Apagar' : 'Prender';
  power.className = `mc-btn big ${on ? 'mc-red' : 'mc-green'}`;
  power.disabled = status === 'stopping' || otherBusy || elsewhere;
  power.title = otherBusy ? 'Ya hay otro server prendido. Apagalo primero.' : elsewhere ? `Lo tiene prendido ${shared.host}.` : '';

  renderStats(server, { mine, status, running, elsewhere });
  renderSharedBanner(server);
  $('command-input').disabled = !mine || !on;
  renderAddress(server, running);
  $('delete-server').disabled = isActive(server);
  $('unlink-tunnel').hidden = !state.tunnel.linked;
}

function setStat(id, value, sub, tone = '') {
  const node = $(id);
  node.textContent = value;
  node.className = `stat-value${tone ? ` ${tone}` : ''}`;
  $(`${id}-sub`).textContent = sub || '';
}

function renderStats(server, { running, elsewhere }) {
  const players = running ? state.runner.players : [];
  setStat('stat-players', running ? String(players.length) : '—', running ? players.join(', ') || 'Nadie todavía' : elsewhere ? 'En otra compu' : 'Apagado', running && players.length ? 'good' : '');

  const t = state.tunnel;
  const shared = sharedStatus(server);
  const sharedTunnel = Boolean(shared && shared.hasTunnel);
  if (!t.linked && !sharedTunnel) setStat('stat-tunnel', 'Sin conectar', 'Conectalo abajo', 'bad');
  else if (running && t.status === 'online') setStat('stat-tunnel', 'Activo', sharedTunnel ? 'Túnel compartido' : 'playit.gg', 'good');
  else if (running && t.status === 'starting') setStat('stat-tunnel', 'Conectando', 'Un momento…', 'mid');
  else if (t.status === 'error' && running) setStat('stat-tunnel', 'Con problemas', 'Mirá abajo', 'bad');
  else setStat('stat-tunnel', 'Listo', sharedTunnel ? 'Túnel compartido' : 'Se activa al prender');

  const c = state.check;
  if (running && c.status === 'ok') {
    setStat('stat-ping', `${c.ms} ms`, c.ms < 80 ? 'Muy bueno' : c.ms < 160 ? 'Jugable' : 'Se va a notar', c.ms < 80 ? 'good' : c.ms < 160 ? 'mid' : 'bad');
  } else if (running && (c.status === 'checking' || c.status === 'idle') && t.status !== 'off') {
    setStat('stat-ping', '…', 'Midiendo');
  } else {
    setStat('stat-ping', '—', running ? 'Sin medir' : '');
  }

  if (server.shared) {
    $('stat-world-label').textContent = 'Mundo';
    if (shared && shared.available === false) setStat('stat-world', 'Sin carpeta', 'Revisá Google Drive', 'bad');
    else if (shared && shared.savedBy) setStat('stat-world', timeAgo(shared.savedAt), `Guardado por ${shared.savedBy}`);
    else setStat('stat-world', '—', 'Compartido');
  } else {
    $('stat-world-label').textContent = 'Memoria';
    setStat('stat-world', gb(server.ramMb), `de ${gb(state.info.ram.totalMb)} de esta compu`);
  }
}

function renderSharedBanner(server) {
  const banner = $('shared-banner');
  const shared = sharedStatus(server);
  if (!server.shared || !shared) {
    banner.hidden = true;
    return;
  }
  let text = '';
  let warn = false;
  if (shared.available === false) {
    text = 'No encuentro la carpeta compartida en esta compu. Abrí Google Drive (o la app que la sincroniza) y esperá a que termine.';
    warn = true;
  } else if (isActive(server)) {
    text = 'Lo tenés prendido vos. Cuando lo apagues, el mundo se sube a la carpeta compartida para los demás.';
  } else if (shared.host && !shared.hostIsMe) {
    text = `${shared.host} lo tiene prendido ahora. Podés entrar a jugar con la dirección de abajo.`;
  } else if (!shared.upToDate && shared.savedBy) {
    text = `Hay una versión más nueva guardada por ${shared.savedBy} (${timeAgo(shared.savedAt)}). Se baja sola cuando lo prendas.`;
  } else {
    text = `Server compartido. Lo puede prender cualquiera que tenga la carpeta${shared.savedBy ? `; la última vez lo guardó ${shared.savedBy}, ${timeAgo(shared.savedAt)}` : ''}.`;
  }
  $('shared-text').textContent = text;
  banner.classList.toggle('warn', warn);
  banner.hidden = false;
}

// Qué dirección mostrar: la del túnel compartido (si lo hay) o la propia.
function addressFor(server, running) {
  const t = state.tunnel;
  const shared = sharedStatus(server);
  const sharedTunnel = Boolean(shared && shared.hasTunnel);
  if (running) return { address: t.address, port: t.publicPort, live: t.status === 'online' && Boolean(t.address), sharedTunnel };
  if (sharedTunnel) return { address: shared.address, port: null, live: hostedElsewhere(server), sharedTunnel };
  return { address: t.address, port: t.publicPort, live: false, sharedTunnel };
}

function renderAddress(server, running) {
  const t = state.tunnel;
  const linking = t.status === 'linking';
  const info = addressFor(server, running);
  const needsLink = !t.linked && !info.sharedTunnel;
  $('address-unlinked').hidden = !needsLink || linking;
  $('address-linking').hidden = !linking;
  $('address-ready').hidden = needsLink || linking;

  const error = $('tunnel-error');
  const showError = Boolean(t.error) && (running || needsLink);
  error.hidden = !showError;
  error.textContent = showError ? t.error : '';
  $('tunnel-help').hidden = !(running && ((t.error && t.status === 'error') || (t.status === 'online' && state.check.status === 'failed')));

  if (!needsLink && !linking) {
    const text = $('address-text');
    text.textContent = info.address || (running && t.status === 'starting' ? 'Pidiendo dirección…' : 'Aparece cuando prendas el server');
    text.classList.toggle('dim', !info.live);
    $('copy-address').disabled = !info.address;

    const check = $('address-check');
    const c = state.check;
    let message = '';
    let tone = '';
    if (!running) {
      if (hostedElsewhere(server)) {
        message = 'El server está prendido en otra compu: con esta dirección podés entrar vos también.';
        tone = 'ok';
      } else if (info.address) {
        message = server.shared && !info.sharedTunnel
          ? 'Cada uno usa su propio túnel: la dirección depende de quién lo prenda.'
          : 'Tus amigos van a poder entrar cuando el server esté prendido.';
      }
    } else if (!info.live) {
      message = t.status === 'starting' ? 'Conectando el túnel…' : '';
    } else if (c.status === 'checking' || c.status === 'idle') {
      message = 'Activando el túnel y comprobando que se pueda entrar desde internet. Tarda cerca de medio minuto…';
    } else if (c.status === 'ok') {
      message = '✓ Se puede entrar desde internet.';
      tone = 'ok';
    } else if (c.status === 'unsure') {
      message = `La dirección responde (${c.ms} ms), pero no pude confirmar que sea este server.`;
      tone = 'bad';
    } else {
      message = `No pude entrar desde internet (${c.error}). Tocá "Reintentar" o apagá y prendé el server.`;
      tone = 'bad';
    }
    check.textContent = message;
    check.className = `check${tone ? ` ${tone}` : ''}`;
  }

  const lan = state.info.lanAddress;
  const hints = ['Vos, desde esta compu, entrás con: localhost'];
  if (lan) hints.push(`Alguien en tu mismo WiFi: ${lan}`);
  if (info.address && info.port) hints.push(`Si a un amigo no le conecta, que pruebe con ${info.address}:${info.port}`);
  $('local-hint').textContent = running ? hints.join(' · ') : '';
}

// ---------- Consola ----------

function lineKind(line) {
  if (line.kind !== 'out') return line.kind;
  if (/\b(ERROR|FATAL|SEVERE)\b|Exception/.test(line.text)) return 'err';
  if (/\bWARN(ING)?\b/.test(line.text)) return 'warn';
  if (/ (joined|left) the game$/.test(line.text)) return 'join';
  return 'out';
}

function appendLine(line) {
  const box = $('console');
  const empty = box.querySelector('.console-empty');
  if (empty) empty.remove();
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.append(el('div', `line ${lineKind(line)}`, line.text));
  while (box.childElementCount > MAX_CONSOLE_LINES) box.firstElementChild.remove();
  if (stick) box.scrollTop = box.scrollHeight;
}

function resetConsole(lines) {
  const box = $('console');
  box.replaceChildren();
  if (!lines.length) {
    box.append(el('div', 'console-empty', 'Acá vas a ver lo que pasa en el server cuando lo prendas.'));
    return;
  }
  lines.forEach(appendLine);
  box.scrollTop = box.scrollHeight;
}

// ---------- Ajustes ----------

function setupRamSlider(slider, valueEl, hintEl, valueMb) {
  const { totalMb, maxMb } = state.info.ram;
  slider.min = 1024;
  slider.max = maxMb;
  slider.value = Math.min(maxMb, valueMb);
  const refresh = () => {
    const mb = Number(slider.value);
    valueEl.textContent = gb(mb);
    hintEl.textContent =
      mb > totalMb / 2
        ? `Es más de la mitad de la memoria de esta compu (${gb(totalMb)}). Si además jugás acá, puede ir lento.`
        : `Esta compu tiene ${gb(totalMb)}. Para vanilla con amigos alcanzan 2 a 4 GB; con muchos mods, 6 o más.`;
  };
  slider.oninput = refresh;
  refresh();
}

function fillSettings(server) {
  $('set-name').value = server.name;
  setupRamSlider($('set-ram'), $('set-ram-value'), $('set-ram-hint'), server.ramMb);
  $('set-offline').checked = !server.onlineMode;
  $('settings-saved').textContent = '';
  renderShareCard(server);
}

function renderShareCard(server) {
  $('share-off').hidden = Boolean(server.shared);
  $('share-on').hidden = !server.shared;
  if (server.shared) {
    $('share-folder').textContent = `Carpeta compartida: ${server.shared.folder}`;
  } else {
    const linked = state.tunnel.linked;
    $('share-tunnel').disabled = !linked;
    if (!linked) $('share-tunnel').checked = false;
    $('share-tunnel-hint').textContent = linked
      ? 'La dirección para entrar es siempre la misma, lo prenda quien lo prenda. Quienes tengan la carpeta pueden usar tu túnel de playit.'
      : 'Conectá primero tu túnel para poder compartirlo. Si no, cada uno usa el suyo y la dirección cambia según quién lo prenda.';
  }
}

function showTab(name) {
  document.querySelectorAll('.tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.tab === name));
  for (const tab of ['console', 'people', 'mods', 'backups', 'settings']) $(`tab-${tab}`).hidden = name !== tab;
  if (name === 'people') loadPeople();
  if (name === 'mods') loadMods();
  if (name === 'backups') loadBackups();
}

function currentTab() {
  const active = document.querySelector('.tab.active');
  return active ? active.dataset.tab : 'console';
}

async function setFlags(flags) {
  const server = selected();
  if (!server) return false;
  const ok = await run(async () => {
    await sharedCall(server, 'servers:setFlags', server.id, flags);
    return true;
  });
  await reloadServers();
  render();
  return Boolean(ok);
}

// ---------- Mods y plugins ----------

let mods = { installed: [], results: [], query: null, busy: false, searched: false };

function emptyRow(text) {
  return el('div', 'list-empty', text);
}

async function loadMods() {
  const server = selected();
  if (!server) return;
  const vanilla = server.type === 'vanilla';
  $('mods-vanilla').hidden = !vanilla;
  $('mods-body').hidden = vanilla;
  if (vanilla) return;
  const installed = await run(() => api.call('addons:list', server.id));
  if (state.selectedId !== server.id) return;
  mods.installed = installed || [];
  renderMods();
  if (!mods.searched) searchMods('');
}

function renderMods() {
  const server = selected();
  if (!server || server.type === 'vanilla') return;
  const word = isPaper(server) ? 'plugins' : 'mods';
  $('mods-installed-title').textContent = `${isPaper(server) ? 'Plugins' : 'Mods'} instalados`;
  $('mods-query').placeholder = `Buscar ${word} gratis en Modrinth (por ejemplo: ${isPaper(server) ? 'essentials' : 'waystones'})`;
  $('mods-note').textContent = isActive(server)
    ? `Los cambios en los ${word} se aplican cuando apagás y prendés el server.`
    : isPaper(server)
      ? 'Los plugins solo se instalan en el server: tus amigos no tienen que instalar nada.'
      : `Los mods marcados con "Tus amigos también lo necesitan" se instalan además en el Minecraft de cada jugador, con ${typeLabel(server.type)}.`;

  const installedProjects = new Set(mods.installed.map((m) => m.project).filter(Boolean));
  $('mods-installed').replaceChildren(
    ...(mods.installed.length
      ? mods.installed.map((item) => {
          const row = el('div', 'item');
          row.append(img(blockIcon(server.type, item.file), 'pixel avatar'), el('span', 'item-name', item.title));
          const remove = el('button', 'btn btn-ghost', 'Quitar');
          remove.disabled = mods.busy;
          remove.addEventListener('click', () => removeMod(item));
          row.append(remove);
          return row;
        })
      : [emptyRow(`Todavía no hay ${word} instalados.`)]),
  );

  if (mods.results === null) {
    $('mods-results').replaceChildren(emptyRow('Buscando…'));
    return;
  }
  $('mods-results').replaceChildren(
    ...(mods.results.length
      ? mods.results.map((addon) => {
          const row = el('div', 'item');
          const icon = el('img', 'addon-icon');
          icon.alt = '';
          if (addon.icon && addon.icon.startsWith('https://cdn.modrinth.com/')) icon.src = addon.icon;
          const text = el('div', 'addon-text');
          text.append(el('span', 'addon-title', addon.title), el('span', 'addon-desc', addon.description));
          row.append(icon, text);
          if (addon.clientRequired) row.append(el('span', 'badge warn', 'Tus amigos también lo necesitan'));
          const has = installedProjects.has(addon.id) || installedProjects.has(addon.slug);
          const button = el('button', has ? 'btn btn-ghost' : 'mc-btn mc-green', has ? 'Instalado' : 'Instalar');
          button.disabled = has || mods.busy;
          button.addEventListener('click', () => installMod(addon));
          row.append(button);
          return row;
        })
      : [emptyRow(mods.query ? 'No encontré nada compatible con esta versión.' : 'No hay resultados.')]),
  );
}

async function searchMods(query) {
  const server = selected();
  if (!server) return;
  mods.query = query;
  mods.results = null;
  mods.searched = true;
  renderMods();
  const results = await run(() => api.call('addons:search', server.id, query));
  if (state.selectedId !== server.id || mods.query !== query) return;
  mods.results = results || [];
  renderMods();
}

async function installMod(addon) {
  const server = selected();
  if (!server || mods.busy) return;
  mods.busy = true;
  renderMods();
  const ok = await run(async () => {
    await sharedCall(server, 'addons:install', server.id, addon.id, addon.title);
    return true;
  });
  mods.busy = false;
  if (ok) toast(`${addon.title} instalado${isActive(server) ? '. Reiniciá el server para usarlo.' : '.'}`);
  await reloadServers();
  await loadMods();
}

async function removeMod(item) {
  const server = selected();
  if (!server || mods.busy) return;
  mods.busy = true;
  renderMods();
  await run(() => sharedCall(server, 'addons:remove', server.id, item.file));
  mods.busy = false;
  await reloadServers();
  await loadMods();
}

// ---------- Backups ----------

let backupList = [];
let backupBusy = false;

function formatSize(bytes) {
  return bytes >= 1024 * 1024 * 1024 ? `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 / 1024))} MB`;
}

async function loadBackups() {
  const server = selected();
  if (!server) return;
  const list = await run(() => api.call('backups:list', server.id));
  if (state.selectedId !== server.id) return;
  backupList = list || [];
  renderBackups();
}

function renderBackups() {
  const server = selected();
  if (!server) return;
  $('backup-auto').checked = server.autoBackup !== false;
  $('backup-now').disabled = backupBusy;
  $('backup-list').replaceChildren(
    ...(backupList.length
      ? backupList.map((backup) => {
          const row = el('div', 'item');
          row.append(
            img(blockIcon('vanilla', backup.file), 'pixel avatar'),
            el('span', 'item-name', new Date(backup.createdAt).toLocaleString('es', { dateStyle: 'medium', timeStyle: 'short' })),
          );
          if (backup.auto) row.append(el('span', 'badge', 'Automático'));
          row.append(el('span', 'muted small', formatSize(backup.size)));
          const restore = el('button', 'btn', 'Restaurar');
          restore.disabled = backupBusy;
          restore.addEventListener('click', () => restoreBackup(backup));
          row.append(restore);
          return row;
        })
      : [emptyRow('Todavía no hay backups. Se hace uno solo cada vez que apagás el server.')]),
  );
}

async function createBackup() {
  const server = selected();
  if (!server || backupBusy) return;
  backupBusy = true;
  $('backup-status').textContent = 'Guardando el mundo…';
  renderBackups();
  const ok = await run(async () => {
    await api.call('backups:create', server.id);
    return true;
  });
  backupBusy = false;
  $('backup-status').textContent = ok ? 'Backup listo.' : '';
  await loadBackups();
}

async function restoreBackup(backup) {
  const server = selected();
  if (!server || backupBusy) return;
  if (isActive(server)) {
    toast('Apagá el server antes de restaurar un backup.', true);
    return;
  }
  const when = new Date(backup.createdAt).toLocaleString('es', { dateStyle: 'medium', timeStyle: 'short' });
  const ok = await confirmDialog({
    title: '¿Restaurar este backup?',
    text: `El mundo vuelve a como estaba el ${when}. Antes, la app guarda el mundo actual como otro backup, así no perdés nada.${
      server.shared ? ' Como el server es compartido, el mundo restaurado se sube para todos.' : ''
    }`,
    okLabel: 'Restaurar',
  });
  if (!ok) return;
  backupBusy = true;
  $('backup-status').textContent = 'Restaurando…';
  renderBackups();
  const done = await run(async () => {
    await sharedCall(server, 'backups:restore', server.id, backup.file);
    return true;
  });
  backupBusy = false;
  $('backup-status').textContent = done ? 'Mundo restaurado.' : '';
  await loadBackups();
}

// ---------- Jugadores ----------

let people = { whitelistOn: false, players: [] };
let peopleBusy = false;

async function loadPeople() {
  const server = selected();
  if (!server) return;
  const result = await run(() => api.call('players:get', server.id));
  if (result && state.selectedId === server.id) {
    people = result;
    renderPeople();
  }
}

function renderPeople() {
  const server = selected();
  if (!server) return;
  const online = new Set(state.runner.serverId === server.id ? state.runner.players.map((n) => n.toLowerCase()) : []);
  const elsewhere = hostedElsewhere(server);
  const lock = $('people-lock');
  lock.hidden = !elsewhere;
  lock.textContent = elsewhere ? `${sharedStatus(server).host} tiene el server prendido. Los cambios acá se pueden hacer cuando lo apague.` : '';

  $('wl-toggle').checked = people.whitelistOn;
  $('wl-toggle').disabled = peopleBusy || elsewhere;

  const list = $('wl-list');
  if (!people.players.length) {
    list.replaceChildren(
      emptyRow(
        people.whitelistOn
          ? 'La lista está vacía: así no puede entrar nadie, ni vos. Agregá tu nombre y el de tus amigos.'
          : 'Todavía no agregaste a nadie.',
      ),
    );
  } else {
    list.replaceChildren(
      ...people.players.map((player) => {
        const row = el('div', 'item');
        row.append(img(face(player.name), 'pixel avatar'), el('span', 'item-name', player.name));
        if (online.has(player.name.toLowerCase())) row.append(el('span', 'badge on', 'Jugando'));
        if (player.admin) row.append(el('span', 'badge gold', 'Admin'));
        if (people.whitelistOn && !player.listed) row.append(el('span', 'badge warn', 'No está en la lista'));

        const admin = el('button', 'btn btn-ghost', player.admin ? 'Quitar admin' : 'Hacer admin');
        admin.title = 'Los admins pueden usar todos los comandos del server.';
        admin.disabled = peopleBusy || elsewhere;
        admin.addEventListener('click', () => changePeople('players:setAdmin', player.name, !player.admin));
        row.append(admin);

        const list = el('button', 'btn btn-ghost', player.listed ? 'Quitar' : 'Agregar a la lista');
        list.disabled = peopleBusy || elsewhere;
        list.addEventListener('click', () => changePeople(player.listed ? 'players:remove' : 'players:add', player.name));
        row.append(list);
        return row;
      }),
    );
  }

  const healthOk = !server.releaseTime || Date.parse(server.releaseTime) >= Date.parse('2013-03-13T00:00:00Z');
  $('health-row').hidden = !healthOk;
  $('health-toggle').checked = Boolean(server.showHealth);
  $('health-toggle').disabled = peopleBusy || elsewhere;

  const button = $('skins-install');
  $('skins-card').hidden = server.onlineMode && !server.skins;
  if (server.type === 'vanilla') {
    $('skins-text').textContent =
      'En un server no premium las skins no se ven, porque el server no consulta a Mojang. Vanilla no acepta el plugin que lo arregla: para tener skins, usá Paper, Fabric, Forge o NeoForge, o dejá entrar solo cuentas premium.';
    button.hidden = true;
    $('skins-status').textContent = '';
  } else {
    $('skins-text').textContent =
      'En un server no premium las skins no se ven, porque el server no consulta a Mojang. SkinsRestorer (gratis) las busca por el nombre de cada jugador, y con /skin cada uno puede elegir otra.';
    button.hidden = server.skins;
    button.disabled = peopleBusy || elsewhere;
    $('skins-status').textContent = server.skins
      ? isActive(server)
        ? '✓ Instalado. Apagá y prendé el server para que se active.'
        : '✓ Instalado.'
      : '';
  }
}

async function changePeople(action, ...args) {
  const server = selected();
  if (!server || peopleBusy) return false;
  peopleBusy = true;
  renderPeople();
  const result = await run(() => sharedCall(server, action, server.id, ...args));
  peopleBusy = false;
  if (result) people = result;
  renderPeople();
  return Boolean(result);
}

async function installSkins() {
  const server = selected();
  if (!server || peopleBusy) return;
  peopleBusy = true;
  renderPeople();
  $('skins-status').textContent = 'Descargando SkinsRestorer…';
  const ok = await run(async () => {
    await sharedCall(server, 'servers:installSkins', server.id);
    return true;
  });
  peopleBusy = false;
  if (ok) await reloadServers();
  renderPeople();
}

// ---------- Servers compartidos ----------

async function refreshShared(id) {
  const server = state.servers.find((s) => s.id === id);
  if (!server || !server.shared) return;
  const status = await api.call('shared:status', id).catch(() => null);
  if (status) state.shared[id] = status;
}

async function refreshAllShared() {
  await Promise.all(state.servers.filter((s) => s.shared).map((s) => refreshShared(s.id)));
  render();
  if (currentTab() === 'people') renderPeople();
}

async function shareServer() {
  const server = selected();
  if (!server) return;
  if (isActive(server)) {
    toast('Apagá el server antes de compartirlo.', true);
    return;
  }
  const includeTunnel = $('share-tunnel').checked;
  const ok = await confirmDialog({
    title: 'Compartir el server',
    text:
      'Elegí una carpeta vacía dentro de Google Drive, Dropbox, OneDrive o iCloud Drive. La app copia ahí el server. ' +
      'Después compartí esa carpeta con tus amigos desde Google Drive (o la app que uses), y que ellos toquen "Unirme a uno compartido" en Bloque.',
    okLabel: 'Elegir carpeta',
    tone: 'green',
  });
  if (!ok) return;
  busy('Copiando el server a la carpeta compartida…');
  const result = await run(() => api.call('shared:share', server.id, { includeTunnel }));
  busy(null);
  if (!result) return;
  toast('Server compartido. Ahora compartí la carpeta con tus amigos.');
  await reloadServers();
  await refreshShared(server.id);
  fillSettings(selected());
  render();
}

async function joinShared() {
  busy('Bajando el server compartido…');
  const meta = await run(() => api.call('shared:join'));
  busy(null);
  if (!meta) return;
  await reloadServers();
  await refreshShared(meta.id);
  await selectServer(meta.id);
  toast(`Te uniste a "${meta.name}". Ya lo podés prender cuando quieras.`);
}

// ---------- Selección ----------

async function selectServer(id) {
  if (state.selectedId !== id) {
    mods = { installed: [], results: [], query: null, busy: false, searched: false };
    backupList = [];
  }
  state.selectedId = id;
  const server = selected();
  if (server) {
    fillSettings(server);
    const mine = state.runner.serverId === id;
    const snapshot = mine ? await run(() => api.call('server:state')) : null;
    resetConsole(snapshot ? snapshot.lines : []);
    if (server.shared) refreshShared(id).then(render);
  }
  showTab('console');
  render();
}

function render() {
  renderSidebar();
  renderServer();
}

async function reloadServers() {
  state.servers = (await run(() => api.call('servers:list'))) || [];
  if (!selected()) state.selectedId = state.servers.length ? state.servers[0].id : null;
}

// ---------- Diálogos ----------

function confirmDialog({ title, text, okLabel, tone = 'red' }) {
  return new Promise((resolve) => {
    $('confirm-title').textContent = title;
    $('confirm-text').textContent = text;
    $('confirm-ok').textContent = okLabel;
    $('confirm-ok').className = `mc-btn ${tone === 'green' ? 'mc-green' : 'mc-red'}`;
    $('modal-confirm').hidden = false;
    const close = (answer) => {
      $('modal-confirm').hidden = true;
      $('confirm-ok').onclick = null;
      $('confirm-cancel').onclick = null;
      resolve(answer);
    };
    $('confirm-ok').onclick = () => close(true);
    $('confirm-cancel').onclick = () => close(false);
  });
}

function askEula() {
  return new Promise((resolve) => {
    $('modal-eula').hidden = false;
    const close = (answer) => {
      $('modal-eula').hidden = true;
      resolve(answer);
    };
    $('eula-accept').onclick = () => close(true);
    $('eula-cancel').onclick = () => close(false);
  });
}

// ---------- Crear server ----------

function buildTypeCards() {
  $('type-grid').replaceChildren(
    ...TYPE_INFO.map((info, index) => {
      const card = el('label', 'type-card');
      const radio = el('input');
      radio.type = 'radio';
      radio.name = 'type';
      radio.value = info.type;
      radio.checked = index === 0;
      radio.addEventListener('change', () => {
        showCreateError('');
        fillVersions();
      });
      card.append(radio, img(blockIcon(info.type, 'tipo'), 'pixel'), el('strong', '', typeLabel(info.type)), el('span', 'muted small', info.text));
      if (info.tag) card.append(el('span', 'type-tag', info.tag));
      return card;
    }),
  );
}

const selectedType = () => document.querySelector('input[name="type"]:checked').value;

async function fillVersions() {
  const type = selectedType();
  const select = $('new-version');
  if (!state.versions[type]) {
    select.replaceChildren(new Option('Cargando versiones…', ''));
    select.disabled = true;
    try {
      state.versions[type] = await api.call('versions:list', type);
    } catch (err) {
      select.replaceChildren(new Option('No pude cargar las versiones', ''));
      showCreateError(`${err.message}. Revisá tu conexión a internet.`);
      return;
    }
  }
  if (selectedType() !== type) return;
  const showAll = $('new-snapshots').checked;
  const versions = state.versions[type].filter((v) => showAll || v.stable);
  select.replaceChildren(...versions.map((v) => new Option(v.stable ? v.id : `${v.id} (snapshot)`, v.id)));
  select.disabled = false;
}

function showCreateError(message) {
  const node = $('create-error');
  node.textContent = message || '';
  node.hidden = !message;
}

function setCreating(creating) {
  state.creating = creating;
  $('create-fields').hidden = creating;
  $('create-progress').hidden = !creating;
  $('create-submit').disabled = creating;
  $('create-cancel').disabled = creating;
}

function openCreate() {
  $('new-name').value = '';
  $('new-offline').checked = false;
  showCreateError('');
  setCreating(false);
  setupRamSlider($('new-ram'), $('new-ram-value'), $('new-ram-hint'), state.info.ram.recommendedMb);
  $('modal-create').hidden = false;
  $('new-name').focus();
  fillVersions();
}

const PROGRESS_LABELS = {
  resolve: 'Buscando la descarga…',
  jar: 'Descargando Minecraft',
  java: 'Descargando Java',
  install: 'Instalando el cargador de mods (puede tardar un par de minutos)…',
  tunnel: 'Descargando el túnel',
};

function showProgress(progress) {
  const label = PROGRESS_LABELS[progress.step] || 'Trabajando…';
  const bar = $('progress-bar');
  if (progress.total) {
    const percent = Math.min(100, Math.round((progress.received / progress.total) * 100));
    bar.classList.remove('indeterminate');
    bar.style.width = `${percent}%`;
    $('progress-label').textContent = `${label}… ${percent}%`;
  } else {
    bar.style.width = '';
    bar.classList.add('indeterminate');
    $('progress-label').textContent = label.endsWith('…') ? label : `${label}…`;
  }
}

async function submitCreate(event) {
  event.preventDefault();
  if (state.creating) return;
  const options = {
    name: $('new-name').value.trim() || 'Mi server',
    type: selectedType(),
    mcVersion: $('new-version').value,
    ramMb: Number($('new-ram').value),
    onlineMode: !$('new-offline').checked,
  };
  if (!options.mcVersion) {
    showCreateError('Elegí una versión de Minecraft.');
    return;
  }
  showCreateError('');
  setCreating(true);
  $('progress-icon').src = blockIcon(options.type, 'tipo');
  showProgress({ step: 'resolve' });
  try {
    const server = await api.call('servers:create', options);
    $('modal-create').hidden = true;
    await reloadServers();
    await selectServer(server.id);
  } catch (err) {
    showCreateError(err.message);
  } finally {
    setCreating(false);
  }
}

// ---------- Acciones ----------

async function togglePower() {
  const server = selected();
  if (!server) return;
  if (isActive(server)) {
    await run(() => api.call('server:stop'));
    return;
  }
  if (!server.eulaAccepted) {
    if (!(await askEula())) return;
    const updated = await run(() => api.call('servers:acceptEula', server.id));
    if (!updated) return;
    await reloadServers();
  }
  resetConsole([]);
  showTab('console');
  await run(() => api.call('server:start', server.id));
  if (server.shared) refreshShared(server.id).then(render);
}

async function saveSettings() {
  const server = selected();
  if (!server) return;
  const patch = {
    name: $('set-name').value,
    ramMb: Number($('set-ram').value),
    onlineMode: !$('set-offline').checked,
  };
  const updated = await run(() => sharedCall(server, 'servers:update', server.id, patch));
  if (!updated) return;
  await reloadServers();
  render();
  $('settings-saved').textContent = isActive(server) ? 'Guardado. Se aplica cuando lo apagues y lo prendas de nuevo.' : 'Guardado.';
}

async function deleteServer() {
  const server = selected();
  if (!server) return;
  const ok = await confirmDialog({
    title: `¿Borrar "${server.name}"?`,
    text: server.shared
      ? 'Se saca de esta compu. La carpeta compartida no se toca: tus amigos lo siguen teniendo y te podés volver a unir cuando quieras.'
      : 'El server y su mundo van a la papelera. Los podés recuperar desde ahí mientras no la vacíes.',
    okLabel: server.shared ? 'Sacar de esta compu' : 'Mover a la papelera',
  });
  if (!ok) return;
  const done = await run(async () => {
    await api.call('servers:delete', server.id);
    return true;
  });
  if (!done) return;
  await reloadServers();
  await selectServer(state.selectedId);
}

async function unlinkTunnel() {
  const ok = await confirmDialog({
    title: '¿Desconectar el túnel?',
    text: 'Tus amigos no van a poder entrar hasta que lo conectes otra vez. La dirección puede cambiar.',
    okLabel: 'Desconectar',
  });
  if (ok) await run(() => api.call('tunnel:unlink'));
}

function bindEvents() {
  $('new-server').addEventListener('click', openCreate);
  $('empty-new').addEventListener('click', openCreate);
  $('join-shared').addEventListener('click', joinShared);
  $('empty-join').addEventListener('click', joinShared);
  $('create-cancel').addEventListener('click', () => {
    $('modal-create').hidden = true;
  });
  $('create-form').addEventListener('submit', submitCreate);
  $('new-snapshots').addEventListener('change', fillVersions);

  $('power').addEventListener('click', togglePower);
  document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => showTab(tab.dataset.tab)));

  $('command-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('command-input');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    await run(() => api.call('server:command', text));
  });

  $('link-tunnel').addEventListener('click', () => run(() => api.call('tunnel:link')));
  $('reopen-claim').addEventListener('click', () => run(() => api.call('open:external', 'claim')));
  $('cancel-link').addEventListener('click', () => run(() => api.call('tunnel:cancelLink')));
  $('unlink-tunnel').addEventListener('click', unlinkTunnel);
  $('retry-tunnel').addEventListener('click', () => run(() => api.call('tunnel:retry')));
  $('open-playit').addEventListener('click', () => run(() => api.call('open:external', 'playit')));
  $('copy-address').addEventListener('click', async () => {
    const server = selected();
    const info = server && addressFor(server, isActive(server) && state.runner.status === 'running');
    if (!info || !info.address) return;
    await run(() => api.call('clipboard:copy', info.address));
    toast('Dirección copiada');
  });

  $('wl-toggle').addEventListener('change', (event) => changePeople('players:setWhitelist', event.target.checked));
  $('wl-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('wl-name');
    const name = input.value.trim();
    if (!name) return;
    if (await changePeople('players:add', name)) input.value = '';
  });
  $('skins-install').addEventListener('click', installSkins);
  $('health-toggle').addEventListener('change', async (event) => {
    const on = event.target.checked;
    if (await setFlags({ showHealth: on })) {
      const server = selected();
      toast(on ? (isActive(server) ? 'Listo: ya se ve la vida.' : 'Listo: se activa cuando prendas el server.') : 'Vida oculta.');
    }
    renderPeople();
  });

  $('mods-search').addEventListener('submit', (event) => {
    event.preventDefault();
    searchMods($('mods-query').value.trim());
  });
  $('mods-folder').addEventListener('click', () => {
    const server = selected();
    if (server) run(() => api.call('servers:openFolder', server.id, isPaper(server) ? 'plugins' : 'mods'));
  });

  $('backup-auto').addEventListener('change', (event) => setFlags({ autoBackup: event.target.checked }));
  $('backup-now').addEventListener('click', createBackup);
  $('backup-folder').addEventListener('click', () => run(() => api.call('backups:open', state.selectedId)));

  $('save-settings').addEventListener('click', saveSettings);
  $('share-server').addEventListener('click', shareServer);
  $('open-folder').addEventListener('click', () => run(() => api.call('servers:openFolder', state.selectedId)));
  $('delete-server').addEventListener('click', deleteServer);
  $('eula-read').addEventListener('click', () => run(() => api.call('open:external', 'eula')));

  api.on('backups:changed', (event) => {
    if (event.serverId !== state.selectedId) return;
    if (event.status === 'failed') toast(`No se pudo hacer el backup automático: ${event.error}`, true);
    if (currentTab() === 'backups') {
      $('backup-status').textContent = event.status === 'working' ? 'Haciendo el backup automático…' : '';
      if (event.status !== 'working') loadBackups();
    }
  });
  api.on('shared:changed', async (event) => {
    if (event.status === 'downloading') busy('Trayendo la última versión del mundo…');
    if (event.status === 'ready') busy(null);
    if (event.status === 'uploading') toast('Subiendo el mundo a la carpeta compartida…');
    if (event.status === 'uploaded') toast('Mundo guardado en la carpeta compartida.');
    if (event.status === 'failed') toast(event.error, true);
    if (event.status === 'uploaded' || event.status === 'failed') {
      await refreshShared(event.serverId);
      render();
    }
  });
  api.on('runner:line', (line) => {
    if (state.runner.serverId === state.selectedId) appendLine(line);
  });
  api.on('runner:state', (runner) => {
    state.runner = runner;
    render();
    if (currentTab() === 'people') renderPeople();
    if (currentTab() === 'mods') renderMods();
  });
  api.on('tunnel:state', (tunnel) => {
    state.tunnel = tunnel;
    render();
  });
  api.on('tunnel:check', (check) => {
    state.check = check;
    render();
  });
  api.on('install:progress', (progress) => {
    if (state.creating) showProgress(progress);
  });
}

async function init() {
  state.info = await api.call('app:info');
  document.body.classList.add(`platform-${state.info.platform}`);
  $('brand-icon').src = blockIcon('vanilla', 'bloque');
  $('empty-blocks').replaceChildren(...TYPE_INFO.map((t) => img(blockIcon(t.type, 'portada'), 'pixel')));
  buildTypeCards();
  bindEvents();
  const snapshot = await api.call('server:state');
  state.runner = { serverId: snapshot.serverId, status: snapshot.status, players: snapshot.players };
  state.tunnel = await api.call('tunnel:state');
  await reloadServers();
  if (state.runner.serverId && state.servers.some((s) => s.id === state.runner.serverId)) {
    state.selectedId = state.runner.serverId;
  }
  await selectServer(state.selectedId);
  refreshAllShared();
  // Revisa cada tanto quién tiene prendidos los servers compartidos.
  setInterval(refreshAllShared, SHARED_POLL_MS);
}

init().catch((err) => toast(err.message, true));
