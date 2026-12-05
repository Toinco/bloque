// Estado general, barra lateral, vista del server, consola, chat y creación de servers.

const STATUS_LABELS = {
  stopped: 'Apagado',
  starting: 'Prendiendo…',
  running: 'Prendido',
  stopping: 'Apagando…',
  crashed: 'Se cerró con error',
};
const MAX_CONSOLE_LINES = 2000;
const TABS = ['console', 'chat', 'people', 'group', 'world', 'mods', 'perf', 'backups', 'settings'];

// Tipos de server en el orden en que se ofrecen al crear uno.
const TYPE_INFO = [
  { type: 'paper', text: 'Vanilla más rápido, con plugins.', tag: 'Recomendado' },
  { type: 'vanilla', text: 'El oficial de Mojang, sin cambios.' },
  { type: 'fabric', text: 'Mods livianos y modernos.' },
  { type: 'forge', text: 'El clásico de los modpacks grandes.' },
  { type: 'neoforge', text: 'Forge moderno, para mods nuevos.' },
  { type: 'purpur', text: 'Paper con más opciones para ajustar el juego.' },
  { type: 'folia', text: 'Para muchos jugadores a la vez (pocos plugins andan).' },
];

const state = {
  info: null,
  settings: {},
  servers: [],
  selectedId: null,
  runner: { serverId: null, status: 'stopped', players: [] },
  tunnel: { linked: false, status: 'off', address: null, claimUrl: null, error: null },
  check: { status: 'idle' },
  shared: {},
  // Servers cuyo último mundo guardado todavía no le llegó a otra compu del grupo.
  undelivered: {},
  versions: {},
  creating: false,
  samples: [],
  pregen: null,
  chat: [],
  chatUnread: 0,
  update: null,
  admin: true,
};

const selected = () => state.servers.find((s) => s.id === state.selectedId) || null;
const isActive = (server) =>
  Boolean(server) && state.runner.serverId === server.id && !['stopped', 'crashed'].includes(state.runner.status);
const isRunningNow = (server) => Boolean(server) && state.runner.serverId === server.id && state.runner.status === 'running';
const typeLabel = (type) => (state.info.types[type] ? state.info.types[type].label : type);
// Servers con plugins (Paper, Purpur, Folia y la red con Velocity).
const isPaper = (server) => ['paper', 'purpur', 'folia', 'velocity'].includes(server.type);
const isNetwork = (server) => Boolean(server) && server.type === 'velocity';
const sharedStatus = (server) => (server && server.shared ? state.shared[server.id] || null : null);
// Otra compu tiene prendido este server compartido.
const hostedElsewhere = (server) => {
  const s = sharedStatus(server);
  return Boolean(s && s.host && !s.hostIsMe && !isActive(server));
};
// Otra compu lo acaba de apagar y todavía está subiendo el mundo.
const savingElsewhere = (server) => {
  const s = sharedStatus(server);
  return s && s.savingBy && !isActive(server) ? s.savingBy : null;
};

// La última copia del grupo todavía no llegó entera a esta compu.
const incomingCopy = (server) => {
  const s = sharedStatus(server);
  return s && s.incoming && !s.incoming.ready && !isActive(server) && !hostedElsewhere(server) ? s.incoming : null;
};

// ¿Alguna compu conectada le está mandando archivos a esta? null si no se
// sabe (carpetas de Google Drive o Dropbox).
function copySending(server) {
  if (!server.shared || !server.shared.p2p || !state.p2p || !state.p2p.groups) return null;
  const g = state.p2p.groups[server.shared.sharedId];
  if (!g) return null;
  return Boolean(g.peers && g.need);
}

function incomingText(server, inc) {
  const who = inc.savedBy ? shortName(inc.savedBy) : 'otra persona';
  if (copySending(server) === false) return `La última copia la tiene ${who}, pero su compu no está conectada para pasártela. Pedile que abra Bloque.`;
  if (inc.percent == null) return `Bajando la copia de ${who}… empezando.`;
  return `Bajando la copia de ${who}: ${inc.percent}%`;
}

function setCopyBar(bar, inc) {
  bar.classList.toggle('indeterminate', inc.percent == null);
  bar.style.width = inc.percent == null ? '' : `${inc.percent}%`;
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
      const shared = sharedStatus(server);
      let subText = `${typeLabel(server.type)} ${server.mcVersion}`;
      if (status === 'running') subText = `${state.runner.players.length} jugando`;
      else if (hostedElsewhere(server)) subText = `Lo prendió ${shortName(shared.host)}`;
      else if (savingElsewhere(server)) subText = `Apagado · ${shortName(shared.savingBy)} lo está subiendo`;
      else if (incomingCopy(server) && incomingCopy(server).percent != null) subText = `Bajando la copia · ${incomingCopy(server).percent}%`;
      else if (incomingCopy(server)) subText = 'Bajando la copia…';
      const sub = el('span', 'server-item-sub', subText);
      if (server.shared && !hostedElsewhere(server) && status !== 'running') sub.append(el('span', 'shared-mark', ' · compartido'));
      text.append(sub);
      item.append(iconBox, text);
      item.addEventListener('click', () => selectServer(server.id));
      return item;
    }),
  );

  const t = state.tunnel;
  const dot = $('tunnel-dot');
  dot.className = `dot${t.status === 'online' ? ' on' : t.status === 'starting' || t.status === 'linking' ? ' busy' : t.status === 'error' ? ' bad' : ''}`;
  $('tunnel-summary').textContent = !t.linked && t.mode === 'playit' && t.status === 'off'
    ? 'Túnel sin conectar'
    : t.status === 'online'
      ? 'Túnel activo'
      : t.status === 'starting'
        ? 'Conectando túnel…'
        : t.status === 'error'
          ? 'Túnel con problemas'
          : 'Túnel listo';

  const update = state.update;
  $('update-card').hidden = !update;
  if (update) {
    $('update-version').textContent = update.version;
    $('update-by').textContent = update.github ? 'Versión nueva publicada' : `La compartió ${shortName(update.by)}`;
  }
}

// ---------- Vista del server ----------

let lastScene = '';

function renderServer() {
  const server = selected();
  renderRoleTabs();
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
  const sceneKey = `${server.id}:${running || elsewhere}:${state.settings.theme}`;
  if (sceneKey !== lastScene) {
    lastScene = sceneKey;
    $('hero-scene').src = landscape(server.id, { day: running || elsewhere });
    $('hero-icon').src = blockIcon(server.type, server.id);
  }

  $('server-name').textContent = server.name;
  $('tab-mods-label').textContent = isPaper(server) ? 'Plugins' : 'Mods';
  $('kind-addon').textContent = isPaper(server) ? 'Plugins' : 'Mods';

  const chips = [
    [`${typeLabel(server.type)} ${server.mcVersion}`, ''],
    [`${gb(server.ramMb)} RAM`, ''],
    [server.onlineMode ? 'Solo premium' : 'Acepta no premium', server.onlineMode ? '' : 'gold'],
  ];
  if (server.shared) chips.push(['Compartido', 'diamond']);
  if (server.bedrock) chips.push(['Bedrock', 'diamond']);
  if (server.modpack) chips.push([server.modpack.title, '']);
  if (server.testOf) chips.push(['Copia de prueba', 'gold']);
  if (isNetwork(server)) chips.push([`Red de ${(server.network && server.network.members.length) || 0} servers`, 'diamond']);
  if (state.settings.wakeServer === server.id) chips.push(['Se despierta al entrar', '']);
  $('server-chips').replaceChildren(...chips.map(([text, tone]) => el('span', `chip${tone ? ` ${tone}` : ''}`, text)));

  const pill = $('status-pill');
  const saving = savingElsewhere(server);
  if (elsewhere) {
    pill.textContent = `Lo prendió ${shortName(shared.host)}`;
    pill.className = 'pill other';
  } else if (saving) {
    pill.textContent = 'Apagado · subiendo el mundo';
    pill.className = 'pill busy';
  } else {
    pill.textContent = STATUS_LABELS[status];
    pill.className = `pill${status === 'running' ? ' running' : status === 'crashed' ? ' crashed' : status !== 'stopped' ? ' busy' : ''}`;
  }

  const power = $('power');
  const on = status === 'starting' || status === 'running' || status === 'stopping';
  power.textContent = on ? 'Apagar' : 'Prender';
  power.className = `mc-btn big ${on ? 'mc-red' : 'mc-green'}`;
  power.disabled = status === 'stopping' || otherBusy || elsewhere || Boolean(saving);
  power.title = otherBusy
    ? 'Ya hay otro server prendido. Apagalo primero.'
    : elsewhere
      ? `Lo tiene prendido ${shared.host}.`
      : saving
        ? `${saving} lo apagó y está subiendo el mundo. En un rato lo podés prender.`
        : '';
  $('restart').hidden = !running;

  renderStats(server, { mine, status, running, elsewhere });
  renderSharedBanner(server);
  $('command-input').disabled = !mine || !on;
  $('chat-input').disabled = !running && !elsewhere;
  renderAddress(server, running);
  $('delete-server').disabled = isActive(server);
  $('unlink-tunnel').hidden = !state.tunnel.linked;
  $('invite').hidden = !server.shared;
  renderServerExtras(server, { running, elsewhere });
}

function setStat(id, value, sub, tone = '') {
  const node = $(id);
  node.textContent = value;
  node.className = `stat-value${tone ? ` ${tone}` : ''}`;
  $(`${id}-sub`).textContent = sub || '';
}

function tpsTone(tps) {
  return tps >= 19 ? 'good' : tps >= 15 ? 'mid' : 'bad';
}

function renderStats(server, { running, elsewhere }) {
  const shared = sharedStatus(server);
  const remotePlayers = elsewhere && shared ? shared.players || [] : [];
  const players = running ? state.runner.players : remotePlayers;
  setStat(
    'stat-players',
    running || elsewhere ? String(players.length) : '—',
    running || elsewhere ? players.join(', ') || 'Nadie todavía' : 'Apagado',
    (running || elsewhere) && players.length ? 'good' : '',
  );

  const t = state.tunnel;
  const sharedTunnel = Boolean(shared && shared.hasTunnel);
  const connMode = running ? t.mode || 'playit' : sharedTunnel ? 'playit' : connectionOf(server).mode;
  const connName = connMode === 'playit' && sharedTunnel ? 'Túnel compartido' : CONNECTIONS[connMode].short;
  if (connMode === 'playit' && !t.linked && !sharedTunnel) setStat('stat-tunnel', 'Sin conectar', 'Conectalo abajo', 'bad');
  else if (running && t.status === 'online') setStat('stat-tunnel', 'Activo', connName, 'good');
  else if (running && t.reconnecting) setStat('stat-tunnel', 'Reconectando', 'Solo, un momento…', 'mid');
  else if (running && t.status === 'starting') setStat('stat-tunnel', 'Conectando', 'Un momento…', 'mid');
  else if (t.status === 'error' && running) setStat('stat-tunnel', 'Con problemas', 'Mirá abajo', 'bad');
  else setStat('stat-tunnel', 'Listo', connMode === 'playit' && !sharedTunnel ? 'Se activa al prender' : connName);

  const c = state.check;
  if (running && c.status === 'ok') {
    setStat('stat-ping', `${c.ms} ms`, c.ms < 80 ? 'Muy bueno' : c.ms < 160 ? 'Jugable' : 'Se va a notar', c.ms < 80 ? 'good' : c.ms < 160 ? 'mid' : 'bad');
  } else if (running && (c.status === 'checking' || c.status === 'idle') && t.status !== 'off') {
    setStat('stat-ping', '…', 'Midiendo');
  } else {
    setStat('stat-ping', '—', running ? 'Sin medir' : '');
  }

  const last = state.samples[state.samples.length - 1];
  if (running) {
    $('stat-world-label').textContent = 'Rendimiento';
    if (last && last.tps !== null) setStat('stat-world', `${last.tps} TPS`, `${last.ramMb ? gb(last.ramMb) : '—'} · ${last.cpu ?? '—'}% CPU`, tpsTone(last.tps));
    else if (last) setStat('stat-world', last.ramMb ? gb(last.ramMb) : '…', `${last.cpu ?? '—'}% del procesador`);
    else setStat('stat-world', '…', 'Midiendo');
  } else if (server.shared) {
    $('stat-world-label').textContent = 'Mundo';
    if (shared && shared.available === false) setStat('stat-world', 'Sin carpeta', 'Revisá Google Drive', 'bad');
    else if (shared && shared.savedBy) setStat('stat-world', timeAgo(shared.savedAt), `Guardado por ${shortName(shared.savedBy)}`);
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
  const inc = incomingCopy(server);
  $('shared-progress').hidden = !inc;
  if (inc) setCopyBar($('shared-bar'), inc);
  if (shared.available === false) {
    text = 'No encuentro la carpeta compartida en esta compu. Abrí Google Drive (o la app que la sincroniza) y esperá a que termine.';
    warn = true;
  } else if (state.undelivered[server.id] && !isActive(server)) {
    text = 'El mundo que guardaste todavía no le llegó a nadie del grupo. Dejá Bloque abierto y la compu prendida hasta que otro abra Bloque: te aviso cuando le llegue. Si cerrás antes, tus amigos van a prender la versión anterior.';
    warn = true;
  } else if (isActive(server)) {
    text = 'Lo tenés prendido vos. Cuando lo apagues, se sube a la carpeta compartida solo lo que cambió del mundo.';
  } else if (shared.host && !shared.hostIsMe) {
    text = `${shortName(shared.host)} lo tiene prendido${shared.startedAt ? ` desde ${timeAgo(shared.startedAt)}` : ''}. Podés entrar a jugar con la dirección de abajo.`;
  } else if (shared.savingBy) {
    text = `${shortName(shared.savingBy)} lo apagó y está subiendo el mundo a la carpeta compartida. Cuando termine, lo puede prender cualquiera.`;
  } else if (inc) {
    warn = copySending(server) === false;
    text = warn ? incomingText(server, inc) : `${incomingText(server, inc)}. Hasta que termine no tenés la última copia del mundo: esperá antes de prenderlo.`;
  } else if (!shared.upToDate && shared.savedBy) {
    text = `Ya llegó la versión más nueva, guardada por ${shortName(shared.savedBy)} (${timeAgo(shared.savedAt)}). Se usa cuando lo prendas.`;
  } else {
    text = `Server compartido. Lo puede prender cualquiera que tenga la carpeta${shared.savedBy ? `; la última vez lo guardó ${shortName(shared.savedBy)}, ${timeAgo(shared.savedAt)}` : ''}.`;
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
  if (running) {
    return {
      address: t.address,
      port: t.alias ? null : t.publicPort,
      live: t.status === 'online' && Boolean(t.address),
      sharedTunnel,
      bedrock: t.bedrockAddress ? `${t.bedrockAddress}:${t.bedrockPort}` : null,
    };
  }
  const own = idleAddress(server);
  if (own !== undefined && !hostedElsewhere(server)) return { address: own, port: null, live: false, sharedTunnel, bedrock: null };
  if (sharedTunnel || hostedElsewhere(server)) return { address: shared.address, port: null, live: hostedElsewhere(server), sharedTunnel, bedrock: shared.bedrockAddress };
  return { address: t.address, port: t.publicPort, live: false, sharedTunnel, bedrock: null };
}

function renderAddress(server, running) {
  const t = state.tunnel;
  const linking = t.status === 'linking';
  const info = addressFor(server, running);
  const mode = running ? t.mode || 'playit' : connectionOf(server).mode;
  const needsLink = mode === 'playit' && !t.linked && !info.sharedTunnel;
  renderVoice(running);
  $('address-unlinked').hidden = !needsLink || linking;
  $('address-linking').hidden = !linking;
  $('address-ready').hidden = needsLink || linking;

  const error = $('tunnel-error');
  const showError = Boolean(t.error) && (running || needsLink);
  error.hidden = !showError;
  error.textContent = showError ? t.error : '';
  $('open-playit').hidden = mode !== 'playit';
  $('tunnel-help').hidden = !(running && ((t.error && t.status === 'error') || (t.status === 'online' && state.check.status === 'failed')));

  if (!needsLink && !linking) {
    const text = $('address-text');
    // Prendido en otra compu sin túnel del grupo (Tailscale o un playit propio):
    // la dirección es de esa compu y no queda guardada en la carpeta.
    const hostName = hostedElsewhere(server) ? shortName(sharedStatus(server).host) : null;
    text.textContent = info.address
      || (running && t.status === 'starting' ? 'Pidiendo dirección…'
        : hostName ? `Pedile la dirección a ${hostName}` : 'Aparece cuando prendas el server');
    text.classList.toggle('dim', !info.live);
    $('copy-address').disabled = !info.address;

    $('bedrock-row').hidden = !(server.bedrock && info.bedrock);
    $('bedrock-text').textContent = info.bedrock || '';

    const check = $('address-check');
    const c = state.check;
    let message = '';
    let tone = '';
    if (!running) {
      if (hostName && info.address) {
        message = 'El server está prendido en otra compu: con esta dirección podés entrar vos también.';
        tone = 'ok';
      } else if (hostName) {
        message = `${hostName} lo prendió con su propio túnel (Tailscale o su playit), así que su dirección no aparece acá. Pedísela, o que lo prenda con "Túnel de playit" del grupo para que les aparezca a todos.`;
      } else if (info.address) {
        message = server.shared && !info.sharedTunnel
          ? 'Cada uno usa su propio túnel: la dirección depende de quién lo prenda.'
          : 'Tus amigos van a poder entrar cuando el server esté prendido.';
      }
    } else if (!info.live) {
      message = t.status === 'starting' ? (mode === 'playit' ? 'Conectando el túnel…' : 'Conectando…') : '';
    } else if (c.status === 'checking' || c.status === 'idle') {
      message = mode === 'playit' ? 'Activando el túnel y comprobando que se pueda entrar desde internet. Tarda cerca de medio minuto…' : 'Comprobando que se pueda entrar. Puede tardar un minuto…';
    } else if (c.status === 'ok') {
      // Con Tailscale la prueba se hace desde esta misma compu: que ande acá no
      // dice nada de los amigos, que tienen que estar en tu red de Tailscale.
      if (mode === 'tailscale') {
        message = 'Anda desde tu compu, pero tus amigos solo entran si tienen Tailscale abierto y les compartiste esta compu. Si no, usá "Túnel de playit" en Cómo entran tus amigos.';
      } else {
        message = '✓ Se puede entrar desde internet.';
        tone = 'ok';
      }
    } else if (c.status === 'unsure') {
      message = `La dirección responde (${c.ms} ms), pero no pude confirmar que sea este server.`;
      tone = 'bad';
    } else {
      message = `No pude entrar desde internet (${c.error}). Tocá "Reintentar" o apagá y prendé el server.`;
      tone = 'bad';
    }
    check.textContent = message;
    $('tailscale-invite').hidden = !(running && mode === 'tailscale');
    check.className = `check${tone ? ` ${tone}` : ''}`;
  }

  const lan = state.info.lanAddress;
  const hints = ['Desde esta compu: localhost'];
  if (lan) hints.push(`Mismo WiFi: ${lan}`);
  if (info.address && info.port) hints.push(`Si no conecta: ${info.address}:${info.port}`);
  $('local-hint').textContent = running ? hints.join(' · ') : '';
}

// ---------- Consola ----------

// Comandos para autocompletar. Los argumentos: una lista fija o "player".
const COMMANDS = {
  advancement: [['grant', 'revoke'], 'player', ['everything', 'only']],
  ban: ['player'],
  'ban-ip': [],
  banlist: [['players', 'ips']],
  clear: ['player'],
  defaultgamemode: [['survival', 'creative', 'adventure', 'spectator']],
  deop: ['player'],
  difficulty: [['peaceful', 'easy', 'normal', 'hard']],
  effect: [['give', 'clear'], 'player', ['minecraft:speed', 'minecraft:night_vision', 'minecraft:regeneration', 'minecraft:haste', 'minecraft:invisibility']],
  enchant: ['player'],
  execute: [],
  experience: [['add', 'set', 'query'], 'player'],
  fill: [],
  forceload: [['add', 'remove', 'query']],
  gamemode: [['survival', 'creative', 'adventure', 'spectator'], 'player'],
  gamerule: [['keepInventory', 'doDaylightCycle', 'doWeatherCycle', 'mobGriefing', 'doInsomnia', 'playersSleepingPercentage', 'doFireTick', 'showDeathMessages', 'spawnRadius']],
  give: ['player', ['minecraft:diamond', 'minecraft:netherite_ingot', 'minecraft:golden_apple', 'minecraft:elytra', 'minecraft:totem_of_undying', 'minecraft:torch', 'minecraft:bread']],
  help: [],
  kick: ['player'],
  kill: ['player'],
  list: [],
  locate: [['structure', 'biome'], ['minecraft:village_plains', 'minecraft:stronghold', 'minecraft:ancient_city', 'minecraft:trial_chambers']],
  me: [],
  msg: ['player'],
  op: ['player'],
  pardon: ['player'],
  particle: [],
  playsound: [],
  recipe: [['give', 'take'], 'player', ['*']],
  reload: [],
  'save-all': [['flush']],
  'save-off': [],
  'save-on': [],
  say: [],
  seed: [],
  setblock: [],
  setworldspawn: [],
  spawnpoint: ['player'],
  spectate: [],
  stop: [],
  summon: [['minecraft:zombie', 'minecraft:villager', 'minecraft:cow', 'minecraft:horse', 'minecraft:lightning_bolt', 'minecraft:wolf', 'minecraft:cat']],
  teleport: ['player', 'player'],
  tell: ['player'],
  tellraw: [['@a']],
  tick: [['query', 'rate', 'freeze', 'unfreeze', 'sprint']],
  time: [['set', 'add', 'query'], ['day', 'noon', 'night', 'midnight']],
  title: [['@a'], ['title', 'subtitle', 'actionbar', 'clear']],
  tp: ['player', 'player'],
  w: ['player'],
  weather: [['clear', 'rain', 'thunder']],
  whitelist: [['add', 'remove', 'list', 'on', 'off', 'reload'], 'player'],
  worldborder: [['set', 'add', 'center', 'get']],
  xp: [['add', 'set', 'query'], 'player'],
};
const EXTRA_COMMANDS = {
  paper: { tps: [], mspt: [], plugins: [], version: [], timings: [] },
  forge: { forge: [['tps', 'entity', 'generate']] },
  neoforge: { neoforge: [['tps', 'entity', 'generate']] },
};

let consoleFilter = 'all';
let consoleSearch = '';
const history = new Map(); // por server
let historyIndex = -1;
let suggestions = [];
let suggestIndex = 0;

function lineKind(line) {
  if (line.kind !== 'out') return line.kind;
  if (/\b(ERROR|FATAL|SEVERE)\b|Exception/.test(line.text)) return 'err';
  if (/\bWARN(ING)?\b/.test(line.text)) return 'warn';
  if (/ (joined|left) the game$/.test(line.text)) return 'join';
  if (/\]:? (?:\[Not Secure\] )?<[^>]+> /.test(line.text)) return 'chat';
  return 'out';
}

function lineVisible(node) {
  return !consoleSearch || node.textContent.toLowerCase().includes(consoleSearch);
}

function lineNode(line) {
  const kind = lineKind(line);
  const node = el('div', `line ${kind}`, line.text);
  if ((kind === 'err' || kind === 'warn') && explainLine(line.text)) {
    node.classList.add('explainable');
    node.tabIndex = 0;
    node.title = '¿Qué significa esto? (clic)';
    node.setAttribute('role', 'button');
  }
  if (!lineVisible(node)) node.hidden = true;
  return node;
}

// Las líneas nuevas se juntan y se agregan una vez por cuadro: con mods, el
// server puede escribir miles de líneas seguidas, y medir el scroll en cada una
// trababa la ventana.
let pendingLines = [];
let flushQueued = false;

function appendLine(line) {
  pendingLines.push(line);
  if (pendingLines.length > MAX_CONSOLE_LINES) pendingLines.splice(0, pendingLines.length - MAX_CONSOLE_LINES);
  if (flushQueued) return;
  flushQueued = true;
  requestAnimationFrame(flushLines);
}

function flushLines() {
  flushQueued = false;
  const lines = pendingLines;
  pendingLines = [];
  if (!lines.length) return;
  const box = $('console');
  const empty = box.querySelector('.console-empty');
  if (empty) empty.remove();
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const fragment = document.createDocumentFragment();
  for (const line of lines) fragment.append(lineNode(line));
  box.append(fragment);
  for (let extra = box.childElementCount - MAX_CONSOLE_LINES; extra > 0; extra--) box.firstElementChild.remove();
  if (stick) box.scrollTop = box.scrollHeight;
}

function resetConsole(lines) {
  const box = $('console');
  pendingLines = [];
  if (!lines.length) {
    box.replaceChildren(el('div', 'console-empty', 'Acá vas a ver lo que pasa en el server cuando lo prendas.'));
    return;
  }
  box.replaceChildren(...lines.slice(-MAX_CONSOLE_LINES).map(lineNode));
  box.scrollTop = box.scrollHeight;
}

function applyConsoleFilter() {
  const box = $('console');
  box.dataset.filter = consoleFilter;
  for (const node of box.querySelectorAll('.line')) node.hidden = !lineVisible(node);
  box.scrollTop = box.scrollHeight;
}

function knownPlayers() {
  const names = new Set(state.runner.players);
  if (typeof people !== 'undefined') for (const p of people.players || []) names.add(p.name);
  return [...names];
}

function commandTable() {
  const server = selected();
  const table = { ...COMMANDS, ...((server && EXTRA_COMMANDS[server.type]) || {}) };
  if (server && server.addons && server.addons.chunky) table.chunky = [['start', 'pause', 'continue', 'cancel', 'radius', 'spawn', 'world']];
  if (server && server.bluemap) table.bluemap = [['reload', 'render', 'purge', 'status']];
  if (server && server.addons && server.addons.skinsrestorer) table.skin = [['set', 'clear', 'update'], 'player'];
  return table;
}

function computeSuggestions(value) {
  const parts = value.replace(/^\//, '').split(' ');
  const table = commandTable();
  if (parts.length === 1) {
    const word = parts[0].toLowerCase();
    if (!word) return [];
    return Object.keys(table)
      .filter((c) => c.startsWith(word) && c !== word)
      .slice(0, 8)
      .map((c) => ({ label: c, apply: `${c} ` }));
  }
  const spec = table[parts[0].toLowerCase()];
  if (!spec) return [];
  const index = parts.length - 2;
  const options = spec[index] === 'player' ? [...knownPlayers(), '@a', '@p', '@s'] : Array.isArray(spec[index]) ? spec[index] : [];
  const word = parts[parts.length - 1].toLowerCase();
  const prefix = parts.slice(0, -1).join(' ');
  return options
    .filter((o) => o.toLowerCase().startsWith(word) && o.toLowerCase() !== word)
    .slice(0, 8)
    .map((o) => ({ label: o, apply: `${prefix} ${o} ` }));
}

function renderSuggestions() {
  const box = $('command-suggest');
  box.hidden = !suggestions.length;
  box.replaceChildren(
    ...suggestions.map((s, i) => {
      const item = el('div', `suggest-item${i === suggestIndex ? ' active' : ''}`, s.label);
      item.addEventListener('mousedown', (event) => {
        event.preventDefault();
        acceptSuggestion(i);
      });
      return item;
    }),
  );
}

function acceptSuggestion(i) {
  const s = suggestions[i];
  if (!s) return;
  const input = $('command-input');
  input.value = s.apply;
  suggestions = computeSuggestions(input.value);
  suggestIndex = 0;
  renderSuggestions();
  input.focus();
}

function onCommandKey(event) {
  const input = event.target;
  if (suggestions.length && (event.key === 'Tab' || (event.key === 'Enter' && suggestIndex > 0))) {
    event.preventDefault();
    acceptSuggestion(suggestIndex);
    return;
  }
  if (suggestions.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
    event.preventDefault();
    suggestIndex = (suggestIndex + (event.key === 'ArrowDown' ? 1 : suggestions.length - 1)) % suggestions.length;
    renderSuggestions();
    return;
  }
  if (event.key === 'Escape') {
    suggestions = [];
    renderSuggestions();
    return;
  }
  const list = history.get(state.selectedId) || [];
  if (event.key === 'ArrowUp' && list.length) {
    event.preventDefault();
    historyIndex = Math.min(list.length - 1, historyIndex + 1);
    input.value = list[list.length - 1 - historyIndex];
    suggestions = [];
    renderSuggestions();
  } else if (event.key === 'ArrowDown' && historyIndex >= 0) {
    event.preventDefault();
    historyIndex--;
    input.value = historyIndex >= 0 ? list[list.length - 1 - historyIndex] : '';
  }
}

async function sendCommand(event) {
  event.preventDefault();
  const input = $('command-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  suggestions = [];
  renderSuggestions();
  const list = history.get(state.selectedId) || [];
  if (list[list.length - 1] !== text) list.push(text);
  if (list.length > 100) list.shift();
  history.set(state.selectedId, list);
  historyIndex = -1;
  await run(() => api.call('server:command', text));
}

// ---------- Chat ----------

function chatEntry(entry) {
  const row = el('div', `chat-line${entry.system ? ' system' : ''}${entry.fromApp ? ' mine' : ''}`);
  const time = el('span', 'chat-time', new Date(entry.at).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' }));
  if (entry.system) {
    row.append(time, el('span', 'chat-system', `${entry.name} ${entry.system === 'join' ? 'entró al server' : 'salió del server'}`));
  } else {
    if (entry.name) row.append(time, img(face(entry.name), 'pixel chat-face'), el('strong', 'chat-name', entry.name));
    else row.append(time, el('strong', 'chat-name server', 'Server'));
    row.append(el('span', 'chat-text', entry.text));
  }
  return row;
}

function renderChat() {
  const server = selected();
  const log = $('chat-log');
  const elsewhere = server && hostedElsewhere(server);
  $('chat-note').hidden = !elsewhere && isActive(server);
  $('chat-note').textContent = elsewhere
    ? `Lo tiene prendido ${shortName(sharedStatus(server).host)}: lo que escribas acá le llega al juego a través de su Bloque.`
    : 'Prendé el server para leer y escribir en el chat sin entrar al juego.';
  if (!state.chat.length) {
    log.replaceChildren(el('div', 'console-empty', 'Todavía no escribió nadie.'));
    return;
  }
  log.replaceChildren(...state.chat.map(chatEntry));
  log.scrollTop = log.scrollHeight;
}

function onChatMessage(message) {
  if (message.serverId !== state.selectedId) return;
  state.chat.push(message);
  if (state.chat.length > 300) state.chat.shift();
  if (currentTab() === 'chat') {
    const log = $('chat-log');
    const empty = log.querySelector('.console-empty');
    if (empty) empty.remove();
    log.append(chatEntry(message));
    log.scrollTop = log.scrollHeight;
  } else if (!message.system && !message.fromApp) {
    state.chatUnread++;
    $('chat-unread').textContent = String(state.chatUnread);
    $('chat-unread').hidden = false;
  }
}

async function sendChat(event) {
  event.preventDefault();
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  // Si va por la compu de un amigo tarda un poco: si no llega, el texto vuelve a la caja.
  const ok = await run(async () => {
    await api.call('chat:send', text, state.selectedId);
    return true;
  });
  if (!ok && !input.value) input.value = text;
}

// ---------- Pestañas ----------

function showTab(name) {
  if (!tabAllowed(name)) name = 'console';
  document.querySelectorAll('.tab').forEach((tab) => {
    const on = tab.dataset.tab === name;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  });
  for (const tab of TABS) $(`tab-${tab}`).hidden = name !== tab;
  if (name === 'chat') {
    state.chatUnread = 0;
    $('chat-unread').hidden = true;
    renderChat();
  }
  if (name === 'people') loadPeople();
  if (name === 'group') loadGroup();
  if (name === 'world') loadWorld();
  if (name === 'mods') loadMods();
  if (name === 'perf') renderPerf();
  if (name === 'backups') loadHistory();
  if (name === 'settings') fillSettings(selected());
  onTabShown(name);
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

// ---------- Selección ----------

async function selectServer(id) {
  if (state.selectedId !== id) resetTabState();
  state.selectedId = id;
  const server = selected();
  if (server) {
    const mine = state.runner.serverId === id;
    const snapshot = mine ? await run(() => api.call('server:state')) : null;
    // Mientras cargaba se eligió otro: lo de este ya no va en pantalla.
    if (state.selectedId !== id) return;
    resetConsole(snapshot ? snapshot.lines : []);
    const chat = (await run(() => api.call('chat:list', id))) || [];
    if (state.selectedId !== id) return;
    state.chat = chat;
    state.chatUnread = 0;
    $('chat-unread').hidden = true;
    if (mine) {
      const monitor = await run(() => api.call('monitor:snapshot'));
      if (state.selectedId !== id) return;
      state.samples = monitor && monitor.serverId === id ? monitor.history : [];
    } else {
      state.samples = [];
    }
  }
  $('waypoints-status').hidden = true;
  refreshWaypoints().catch(() => {});
  showTab('console');
  render();
}

function render() {
  renderSidebar();
  renderServer();
}

// ---------- Waypoints del mapa (Simple Map) ----------

// Bloque junta los waypoints de todas las direcciones del server en el juego
// de esta compu (ver waypoints.js en main). Acá se muestra cómo va.
async function refreshWaypoints() {
  const server = selected();
  const line = $('waypoints-status');
  if (!server) return;
  const id = server.id;
  const info = await api.call('waypoints:status', id).catch(() => null);
  if (state.selectedId !== id) return;
  if (!info || info.state === 'none') {
    line.hidden = true;
    return;
  }
  const n = info.waypoints === 1 ? '1 waypoint' : `${info.waypoints} waypoints`;
  let text;
  let tone = '';
  if (info.state === 'ok') {
    text = info.folders > 1
      ? `✓ Waypoints del mapa al día: ${n}, los mismos lo prenda quien lo prenda.`
      : `✓ Waypoints del mapa al día: ${n}.`;
    tone = 'ok';
  } else if (info.state === 'game-open') {
    text = `Waypoints del mapa: hay ${n} para pasar a tu juego. Cerrá el Minecraft y esperá un minuto antes de volver a entrar.`;
    tone = 'warn';
  } else {
    text = `Waypoints del mapa: hay ${n} para pasar a tu juego, pero no pude ver si el Minecraft está cerrado. Cerralo y esperá un minuto.`;
    tone = 'warn';
  }
  line.textContent = text;
  line.className = `small waypoints-status${tone ? ` ${tone}` : ''}`;
  line.hidden = false;
}

async function reloadServers() {
  state.servers = (await run(() => api.call('servers:list'))) || [];
  if (!selected()) state.selectedId = state.servers.length ? state.servers[0].id : null;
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

let createMode = 'blank';
let createTemplate = 'survival';
let modpackSource = 'modrinth';
let modpackPick = null;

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
  $('template-grid').replaceChildren(
    ...Object.entries(state.info.templates).map(([key, t], index) => {
      const card = el('label', 'type-card');
      const radio = el('input');
      radio.type = 'radio';
      radio.name = 'template';
      radio.value = key;
      radio.checked = index === 0;
      radio.addEventListener('change', () => {
        createTemplate = key;
        setCreateType(t.type);
      });
      card.append(radio, img(blockIcon(t.type, key), 'pixel'), el('strong', '', t.label), el('span', 'muted small', t.text));
      return card;
    }),
  );
}

const selectedType = () => document.querySelector('input[name="type"]:checked').value;

function setCreateType(type) {
  const radio = document.querySelector(`input[name="type"][value="${type}"]`);
  if (radio && !radio.checked) {
    radio.checked = true;
    fillVersions();
  }
}

async function loadVersions(type) {
  if (!state.versions[type]) state.versions[type] = await api.call('versions:list', type);
  return state.versions[type];
}

async function fillVersions() {
  const type = selectedType();
  const select = $('new-version');
  if (!state.versions[type]) {
    select.replaceChildren(new Option('Cargando versiones…', ''));
    select.disabled = true;
    try {
      await loadVersions(type);
    } catch (err) {
      select.replaceChildren(new Option('No pude cargar las versiones', ''));
      showCreateError(`${err.message}. Revisá tu conexión a internet.`);
      return;
    }
  }
  if (selectedType() !== type) return;
  const showAll = $('new-snapshots').checked;
  const versions = (state.versions[type] || []).filter((v) => showAll || v.stable);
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
  $('create-modes').hidden = creating;
  $('create-progress').hidden = !creating;
  $('create-submit').disabled = creating;
  $('create-cancel').disabled = creating;
}

function setCreateMode(mode) {
  if (mode === 'network') {
    setSegment($('create-modes'), 'mode', createMode);
    $('modal-create').hidden = true;
    openNetworkCreate();
    return;
  }
  createMode = mode;
  setSegment($('create-modes'), 'mode', mode);
  $('template-field').hidden = mode !== 'template';
  $('modpack-field').hidden = mode !== 'modpack';
  $('type-field').hidden = mode !== 'blank';
  $('version-field').hidden = mode === 'modpack';
  $('create-submit').textContent = mode === 'modpack' ? 'Instalar modpack' : 'Crear server';
  if (mode === 'template') {
    const t = state.info.templates[createTemplate];
    if (t) setCreateType(t.type);
  }
  if (mode === 'modpack') {
    setupRamSlider($('new-ram'), $('new-ram-value'), $('new-ram-hint'), Math.max(state.info.ram.recommendedMb, Math.min(6144, state.info.ram.maxMb)));
    if (!$('modpack-results').childElementCount) searchModpacks();
  }
}

function openCreate() {
  if (!isAdmin()) return;
  $('new-name').value = '';
  $('new-offline').checked = false;
  showCreateError('');
  setCreating(false);
  setupRamSlider($('new-ram'), $('new-ram-value'), $('new-ram-hint'), state.info.ram.recommendedMb);
  modpackPick = null;
  setCreateMode('blank');
  $('modal-create').hidden = false;
  $('new-name').focus();
  fillVersions();
}

async function searchModpacks() {
  const list = $('modpack-results');
  list.replaceChildren(emptyRow('Buscando…'));
  try {
    const results = await api.call('modpacks:search', modpackSource, $('modpack-query').value.trim());
    modpackPick = null;
    list.replaceChildren(
      ...(results.length
        ? results.map((pack) => {
            const row = el('label', 'item pickable');
            const radio = el('input');
            radio.type = 'radio';
            radio.name = 'modpack';
            radio.addEventListener('change', () => {
              modpackPick = pack;
              if (!$('new-name').value.trim()) $('new-name').placeholder = pack.title;
            });
            const icon = el('img', 'addon-icon');
            icon.alt = '';
            if (pack.icon && /^https:\/\/(cdn\.modrinth\.com|media\.forgecdn\.net)\//.test(pack.icon)) icon.src = pack.icon;
            const text = el('div', 'addon-text');
            text.append(el('span', 'addon-title', pack.title), el('span', 'addon-desc', pack.description));
            row.append(radio, icon, text, el('span', 'muted small', `${Math.round(pack.downloads / 1000).toLocaleString('es')} mil descargas`));
            return row;
          })
        : [emptyRow('No encontré modpacks con ese nombre.')]),
    );
  } catch (err) {
    list.replaceChildren(emptyRow(err.message));
  }
}

const PROGRESS_LABELS = {
  resolve: 'Buscando la descarga…',
  jar: 'Descargando Minecraft',
  java: 'Descargando Java',
  install: 'Instalando el cargador de mods (puede tardar un par de minutos)…',
  tunnel: 'Descargando el túnel',
  p2p: 'Descargando la herramienta para compartir',
  template: 'Aplicando la plantilla…',
  modpack: 'Descargando el modpack',
  'modpack-mods': 'Descargando los mods del modpack',
  addons: 'Actualizando mods y plugins…',
  backup: 'Haciendo un backup del mundo…',
  'client-profile': 'Preparando tu Minecraft…',
  'client-loader': 'Instalando el cargador de mods en tu juego (puede tardar)…',
  'client-mods': 'Copiando los mods…',
  'client-extras': 'Bajando los mods y shaders de tu juego…',
  'seed-jar': 'Bajando Minecraft para la vista previa…',
  'seed-start': 'Prendiendo un server de prueba…',
  'seed-generate': 'Generando el terreno',
  'seed-draw': 'Dibujando el mapa…',
  chunker: 'Bajando Chunker',
  'bedrock-unzip': 'Abriendo el mundo…',
  'bedrock-convert': 'Convirtiendo el mundo con Chunker (puede tardar)…',
  'bedrock-zip': 'Armando el .mcworld…',
  network: 'Armando la red con Velocity…',
};

function progressText(progress) {
  if (progress.step === 'note' && progress.text) return { text: progress.text, percent: null };
  const label = PROGRESS_LABELS[progress.step] || 'Trabajando…';
  if (progress.total) {
    const percent = Math.min(100, Math.round((progress.received / progress.total) * 100));
    return { text: `${label.replace(/…$/, '')}… ${percent}%`, percent };
  }
  return { text: label.endsWith('…') ? label : `${label}…`, percent: null };
}

function showProgress(progress) {
  const { text, percent } = progressText(progress);
  const bar = $('progress-bar');
  if (percent !== null) {
    bar.classList.remove('indeterminate');
    bar.style.width = `${percent}%`;
  } else {
    bar.style.width = '';
    bar.classList.add('indeterminate');
  }
  $('progress-label').textContent = text;
}

async function submitCreate(event) {
  event.preventDefault();
  if (state.creating) return;
  const ramMb = Number($('new-ram').value);
  const onlineMode = !$('new-offline').checked;
  showCreateError('');
  if (createMode === 'modpack') {
    if (!modpackPick) {
      showCreateError('Elegí un modpack de la lista.');
      return;
    }
    setCreating(true);
    $('progress-icon').src = blockIcon('forge', 'tipo');
    showProgress({ step: 'resolve' });
    try {
      const result = await api.call('modpacks:install', modpackPick.source, {
        project: modpackPick.id,
        title: modpackPick.title,
        name: $('new-name').value.trim() || modpackPick.title,
        ramMb,
        onlineMode,
      });
      $('modal-create').hidden = true;
      await reloadServers();
      await selectServer(result.meta.id);
      if (result.blocked.length) toast(`Listo. Estos mods hay que bajarlos a mano de CurseForge: ${result.blocked.join(', ')}`, true);
      else toast(`${modpackPick.title} instalado. Tus amigos usan "Preparar mi Minecraft" para tener los mismos mods.`);
    } catch (err) {
      showCreateError(err.message);
    } finally {
      setCreating(false);
    }
    return;
  }
  const options = {
    name: $('new-name').value.trim() || (createMode === 'template' ? state.info.templates[createTemplate].label : 'Mi server'),
    type: selectedType(),
    mcVersion: $('new-version').value,
    ramMb,
    onlineMode,
    template: createMode === 'template' ? createTemplate : null,
  };
  if (!options.mcVersion) {
    showCreateError('Elegí una versión de Minecraft.');
    return;
  }
  setCreating(true);
  $('progress-icon').src = blockIcon(options.type, 'tipo');
  showProgress({ step: 'resolve' });
  try {
    const server = await api.call('servers:create', options);
    $('modal-create').hidden = true;
    await reloadServers();
    await selectServer(server.id);
    if (server.warnings && server.warnings.length) toast(`Creado, con avisos: ${server.warnings.join(' · ')}`, true);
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
  if (hostedElsewhere(server)) return;
  if (state.runner.serverId && state.runner.serverId !== server.id && isActive(state.servers.find((s) => s.id === state.runner.serverId))) {
    toast('Ya hay otro server prendido. Apagalo primero.', true);
    return;
  }
  if (incomingCopy(server) && !(await waitForCopy(server))) return;
  if (!server.eulaAccepted) {
    if (!(await askEula())) return;
    const updated = await run(() => api.call('servers:acceptEula', server.id));
    if (!updated) return;
    await reloadServers();
  }
  if (!(await checkModsBeforeStart(server))) return;
  resetConsole([]);
  state.samples = [];
  state.chat = [];
  showTab('console');
  await run(() => api.call('server:start', server.id));
}

// ---------- Esperar la última copia ----------

let copyWait = null;

// Avisa que falta la última copia y espera. true: prender (ya llegó y pidió
// prender al terminar, o eligió prender con la suya).
function waitForCopy(server) {
  if (copyWait) copyWait.resolve(false);
  return new Promise((resolve) => {
    copyWait = { serverId: server.id, resolve, auto: false };
    const wait = $('incoming-wait');
    wait.disabled = false;
    wait.textContent = 'Prender cuando termine';
    openModal('modal-incoming');
    renderIncomingModal();
  });
}

function finishCopyWait(answer) {
  if (!copyWait) return;
  const { resolve } = copyWait;
  copyWait = null;
  closeModal('modal-incoming');
  resolve(answer);
}

function renderIncomingModal() {
  if (!copyWait) return;
  const server = state.servers.find((s) => s.id === copyWait.serverId);
  if (!server || hostedElsewhere(server)) return finishCopyWait(false);
  const inc = incomingCopy(server);
  if (!inc) {
    if (!copyWait.auto) toast('Ya llegó la última copia. Ya lo podés prender.');
    return finishCopyWait(copyWait.auto);
  }
  const offline = copySending(server) === false;
  $('incoming-text').textContent = `${incomingText(server, inc)}\n\nEsperá a que se descargue: si lo prendés con la copia vieja, se juega sobre un mundo que no es el último.`;
  setCopyBar($('incoming-bar'), inc);
  $('incoming-amount').textContent = inc.total ? `${formatSize(inc.have)} de ${formatSize(inc.total)}` : '';
  $('incoming-anyway').hidden = !(offline && server.shared.version > 0);
}

function bindCopyWait() {
  $('incoming-close').addEventListener('click', () => finishCopyWait(false));
  $('incoming-anyway').addEventListener('click', () => finishCopyWait(true));
  $('incoming-wait').addEventListener('click', () => {
    if (!copyWait) return;
    copyWait.auto = true;
    const wait = $('incoming-wait');
    wait.disabled = true;
    wait.textContent = 'Se prende al terminar…';
  });
}

async function copyAddress() {
  const server = selected();
  const info = server && addressFor(server, isRunningNow(server));
  if (!info || !info.address) return;
  await run(() => api.call('clipboard:copy', info.address));
  toast('Dirección copiada');
}

function bindAppEvents() {
  $('new-server').addEventListener('click', openCreate);
  $('empty-new').addEventListener('click', openCreate);
  $('create-cancel').addEventListener('click', () => {
    $('modal-create').hidden = true;
  });
  $('create-form').addEventListener('submit', submitCreate);
  $('new-snapshots').addEventListener('change', fillVersions);
  segmented($('create-modes'), 'mode', setCreateMode);
  segmented($('modpack-sources'), 'source', (source) => {
    modpackSource = source;
    searchModpacks();
  });
  $('modpack-search').addEventListener('click', searchModpacks);
  $('modpack-query').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      searchModpacks();
    }
  });

  $('power').addEventListener('click', togglePower);
  bindCopyWait();
  $('restart').addEventListener('click', () => run(() => api.call('server:restart')));
  document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => showTab(tab.dataset.tab)));
  $('stat-perf-card').addEventListener('click', () => {
    if (isRunningNow(selected())) showTab('perf');
  });

  $('command-form').addEventListener('submit', sendCommand);
  $('command-input').addEventListener('keydown', onCommandKey);
  $('command-input').addEventListener('input', (event) => {
    suggestions = computeSuggestions(event.target.value);
    suggestIndex = 0;
    renderSuggestions();
  });
  $('command-input').addEventListener('blur', () => {
    suggestions = [];
    renderSuggestions();
  });
  segmented($('console-filters'), 'filter', (filter) => {
    consoleFilter = filter;
    applyConsoleFilter();
  });
  $('console-search').addEventListener('input', (event) => {
    consoleSearch = event.target.value.trim().toLowerCase();
    applyConsoleFilter();
  });

  $('chat-form').addEventListener('submit', sendChat);
  $('console').addEventListener('click', (event) => {
    const node = event.target.closest('.line.explainable');
    if (node) openExplain(node.textContent);
  });
  $('console').addEventListener('keydown', (event) => {
    const node = event.target.closest('.line.explainable');
    if (node && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      openExplain(node.textContent);
    }
  });

  $('link-tunnel').addEventListener('click', () => run(() => api.call('tunnel:link')));
  $('reopen-claim').addEventListener('click', () => run(() => api.call('open:external', 'claim')));
  $('cancel-link').addEventListener('click', () => run(() => api.call('tunnel:cancelLink')));
  $('retry-tunnel').addEventListener('click', () => run(() => api.call('tunnel:retry')));
  $('open-playit').addEventListener('click', () => run(() => api.call('open:external', 'playit')));
  $('copy-address').addEventListener('click', copyAddress);
  $('copy-bedrock').addEventListener('click', async () => {
    const text = $('bedrock-text').textContent;
    if (!text) return;
    await run(() => api.call('clipboard:copy', text));
    toast('Dirección de Bedrock copiada. En el celular: Servidores → Agregar servidor, con la dirección y el puerto por separado.');
  });
  $('eula-read').addEventListener('click', () => run(() => api.call('open:external', 'eula')));

  api.on('runner:line', (line) => {
    if (state.runner.serverId === state.selectedId) appendLine(line);
  });
  api.on('runner:state', (runner) => {
    const before = state.runner;
    state.runner = runner;
    if (before.serverId === runner.serverId && before.status !== runner.status) {
      if (runner.status === 'running') sounds.play('on');
      if (runner.status === 'stopped' && before.status !== 'starting') sounds.play('off');
      if (runner.status === 'crashed') sounds.play('bad');
    }
    render();
    if (currentTab() === 'people') renderPeople();
    if (currentTab() === 'mods') renderMods();
    if (currentTab() === 'perf') renderPerf();
    if (currentTab() === 'world') renderWorldState();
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
    else if (!$('busy').hidden) {
      const { text } = progressText(progress);
      $('busy-text').textContent = text;
    }
  });
  api.on('chat:message', onChatMessage);
  api.on('sound', (name) => sounds.play(name));
  api.on('monitor:sample', (sample) => {
    if (state.runner.serverId !== state.selectedId) return;
    state.samples.push(sample);
    if (state.samples.length > 120) state.samples.shift();
    if (selected()) renderStats(selected(), { running: isRunningNow(selected()), elsewhere: false });
    if (currentTab() === 'perf') renderPerf();
  });
  api.on('pregen:state', (pregen) => {
    state.pregen = pregen;
    if (currentTab() === 'world') renderPregen();
  });
  api.on('shared:statuses', (statuses) => {
    state.shared = statuses;
    render();
    renderIncomingModal();
    if (currentTab() === 'people') renderPeople();
  });
  api.on('select:server', (id) => selectServer(id));
  api.on('update:state', (update) => {
    state.update = update;
    renderSidebar();
  });
  api.on('backups:changed', (event) => {
    if (event.serverId !== state.selectedId) return;
    if (event.status === 'failed') toast(`No se pudo hacer el backup automático: ${event.error}`, true);
    if (currentTab() === 'backups') {
      $('backup-status').textContent = event.status === 'working' ? 'Haciendo el backup automático…' : '';
      if (event.status !== 'working') loadBackups();
    }
  });
  api.on('shared:delivery', (undelivered) => {
    state.undelivered = undelivered || {};
    render();
  });
  api.on('shared:changed', async (event) => {
    if (event.status === 'downloading') busy('Trayendo la última versión del mundo…', event);
    if (event.status === 'saving') busy('Terminando de guardar el mundo…');
    if (event.status === 'ready') busy(null);
    if (event.status === 'uploading' && !event.total) toast('Subiendo a la carpeta compartida lo que cambió del mundo…');
    if (event.status === 'uploaded') toast(event.undelivered ? 'Mundo guardado, pero todavía no le llegó a nadie del grupo. Dejá Bloque abierto.' : 'Mundo guardado en la carpeta compartida.', Boolean(event.undelivered));
    if (event.status === 'failed') toast(event.error, true);
    if (event.status === 'uploaded' || event.status === 'failed') {
      state.shared = (await run(() => api.call('shared:statuses'))) || state.shared;
      render();
    }
  });
  // Los waypoints del mapa se juntan cada 20 segundos: se vuelve a mirar cómo van.
  setInterval(() => refreshWaypoints().catch(() => {}), 10000);
}
