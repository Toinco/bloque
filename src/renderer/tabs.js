// Pestañas del server: Jugadores, Mundo, Mods, Rendimiento, Historial y Ajustes.

function resetTabState() {
  mods = { kind: 'addon', installed: [], results: [], query: null, busy: false, searched: false };
  setSegment($('mods-kinds'), 'kind', 'addon');
  backupList = [];
  state.pregen = null;
  state.samples = [];
  worldInfo = null;
  $('lag-results').replaceChildren();
  $('version-report').hidden = true;
}

// ---------- Jugadores ----------

let people = { whitelistOn: false, players: [], roles: {} };
let peopleBusy = false;

async function loadPeople() {
  const server = selected();
  if (!server) return;
  const result = await run(() => api.call('players:get', server.id));
  if (result && state.selectedId === server.id) {
    people = result;
    renderPeople();
  }
  loadStats();
}

function renderPeople() {
  const server = selected();
  if (!server) return;
  const online = new Set(state.runner.serverId === server.id ? state.runner.players.map((n) => n.toLowerCase()) : []);
  const elsewhere = hostedElsewhere(server);
  const lock = $('people-lock');
  lock.hidden = !elsewhere;
  lock.textContent = elsewhere ? `${shortName(sharedStatus(server).host)} tiene el server prendido. Los cambios acá se pueden hacer cuando lo apague.` : '';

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
        const link = el('button', 'item-name link-btn player-link', player.name);
        link.type = 'button';
        link.dataset.name = player.name;
        link.title = 'Ver perfil, logros y moderación';
        row.append(img(face(player.name), 'pixel avatar'), link);
        if (online.has(player.name.toLowerCase())) row.append(el('span', 'badge on', 'Jugando'));
        if (player.name.startsWith('.')) row.append(el('span', 'badge', 'Bedrock'));
        if (people.whitelistOn && !player.listed) row.append(el('span', 'badge warn', 'No está en la lista'));

        const role = el('select', 'role-select');
        for (const [key, info] of Object.entries(people.roles || {})) {
          const option = new Option(info.label, key);
          option.title = info.text;
          role.append(option);
        }
        role.value = player.role || 'jugador';
        role.disabled = peopleBusy || elsewhere || !isAdmin();
        role.title = 'Rol del jugador';
        role.addEventListener('change', () => changePeople('players:setRole', player.name, role.value));
        row.append(role);

        const listBtn = el('button', 'btn btn-ghost', player.listed ? 'Quitar' : 'Agregar a la lista');
        listBtn.disabled = peopleBusy || elsewhere;
        listBtn.addEventListener('click', () => changePeople(player.listed ? 'players:remove' : 'players:add', player.name));
        row.append(listBtn);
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
    $('skins-status').textContent = server.skins ? (isActive(server) ? '✓ Instalado. Apagá y prendé el server para que se active.' : '✓ Instalado.') : '';
  }

  // Bedrock (Geyser + Floodgate)
  const bedrockOk = ['paper', 'purpur', 'folia', 'fabric', 'neoforge'].includes(server.type);
  $('bedrock-install').hidden = !bedrockOk || Boolean(server.bedrock);
  $('bedrock-install').disabled = peopleBusy || elsewhere;
  $('bedrock-text-info').textContent = !bedrockOk
    ? 'Para que entren desde el celular, la Play o la Xbox, el server tiene que ser Paper, Fabric o NeoForge.'
    : server.bedrock
      ? 'Activado. Los de Bedrock entran con la dirección "Celular y consola" (dirección y puerto van por separado). Sus nombres aparecen con un punto adelante: para la lista, escribilos así (por ejemplo .Toinco) con el server prendido.'
      : 'Deja entrar a los que juegan Minecraft en el celular, la Play, la Xbox o la Switch, sin cuenta de Java. Instala Geyser y Floodgate (gratis) y crea un segundo túnel para ellos.';
  $('bedrock-status').textContent = server.bedrock && isActive(server) && !state.tunnel.bedrockAddress ? 'Se activa la próxima vez que prendas el server.' : '';
}

async function changePeople(action, ...args) {
  const server = selected();
  if (!server || peopleBusy) return false;
  peopleBusy = true;
  renderPeople();
  const result = await run(() => sharedCall(server, action, server.id, ...args));
  peopleBusy = false;
  if (result && result.players) people = result;
  if (action === 'players:setRole') await reloadServers();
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

async function installBedrock() {
  const server = selected();
  if (!server || peopleBusy) return;
  peopleBusy = true;
  renderPeople();
  $('bedrock-status').textContent = 'Descargando Geyser y Floodgate…';
  const ok = await run(async () => {
    await sharedCall(server, 'bedrock:install', server.id);
    return true;
  });
  peopleBusy = false;
  if (ok) {
    await reloadServers();
    toast(isActive(server) ? 'Bedrock instalado. Reiniciá el server para activarlo.' : 'Bedrock instalado. Se activa al prender el server.');
  }
  render();
  renderPeople();
}

async function loadStats() {
  const server = selected();
  if (!server) return;
  const stats = await run(() => api.call('players:stats', server.id));
  if (state.selectedId !== server.id) return;
  const wrap = $('stats-table');
  if (!stats || !stats.length) {
    wrap.replaceChildren(emptyRow('Todavía no hay estadísticas: aparecen cuando alguien juega un rato (y se guarda el mundo).'));
    return;
  }
  const table = el('table', 'stats-table');
  const head = el('tr');
  for (const label of ['#', 'Jugador', 'Horas', 'Muertes', 'Bichos', 'Bloques rotos', 'Km recorridos']) head.append(el('th', '', label));
  table.append(head);
  stats.forEach((p, i) => {
    const row = el('tr');
    const name = el('td', 'stats-name');
    name.append(img(face(p.name), 'pixel avatar small'), el('span', '', p.name));
    row.append(
      el('td', 'rank', i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : String(i + 1)),
      name,
      el('td', '', p.hours.toLocaleString('es', { maximumFractionDigits: 1 })),
      el('td', '', p.deaths.toLocaleString('es')),
      el('td', '', p.mobKills.toLocaleString('es')),
      el('td', '', p.mined.toLocaleString('es')),
      el('td', '', p.km.toLocaleString('es', { maximumFractionDigits: 1 })),
    );
    table.append(row);
  });
  wrap.replaceChildren(table);
}

// ---------- Mundo ----------

let worldInfo = null;

async function loadWorld() {
  const server = selected();
  if (!server) return;
  const [settings, worldsList, saves, map] = await Promise.all([
    run(() => api.call('world:get', server.id)),
    run(() => api.call('worlds:list', server.id)),
    run(() => api.call('world:saves')),
    run(() => api.call('map:info', server.id)),
  ]);
  if (state.selectedId !== server.id) return;
  worldInfo = { settings, worlds: worldsList || [], saves: saves || [], map };
  fillWorldSettings();
  renderWorldState();
  renderWorldExtras();
  fillVersionSelect();
}

function fillWorldSettings() {
  const s = worldInfo && worldInfo.settings;
  if (!s) return;
  $('w-difficulty').value = s.difficulty;
  $('w-gamemode').value = s.gamemode;
  $('w-max').value = s.maxPlayers;
  $('w-seed').value = s.seed;
  $('w-view').value = s.viewDistance;
  $('w-view-value').textContent = s.viewDistance;
  $('w-sim').value = s.simulationDistance;
  $('w-sim-value').textContent = s.simulationDistance;
  $('w-sim-field').hidden = !s.hasSimulation;
  $('w-pvp').checked = s.pvp;
  $('w-hardcore').checked = s.hardcore;
  $('w-flight').checked = s.allowFlight;
  const rules = s.gamerules || {};
  $('w-keepinv').checked = Boolean(rules.keepInventory);
  $('w-daycycle').checked = rules.doDaylightCycle !== false;
  $('w-weather').checked = rules.doWeatherCycle !== false;
  $('w-griefing').checked = rules.mobGriefing !== false;
  $('w-phantoms').checked = rules.doInsomnia !== false;
  $('w-locator').checked = rules.locatorBar !== false;
  $('w-locator-row').hidden = !s.hasLocatorBar;
  $('w-nether-closed').checked = s.closedDims.nether;
  $('w-end-closed').checked = s.closedDims.end;
  for (const row of document.querySelectorAll('.w-dims')) row.hidden = !s.canCloseDims;
  $('w-seed').disabled = s.worldExists;
  $('w-seed').title = s.worldExists ? 'La semilla solo sirve para mundos nuevos. Creá un mundo nuevo abajo para usar otra.' : '';
  $('world-saved').textContent = '';
  $('world-restart-note').textContent = '';
}

function renderWorldState() {
  const server = selected();
  if (!server || !worldInfo) return;
  const active = isActive(server);
  const elsewhere = hostedElsewhere(server);
  $('world-lock').hidden = !elsewhere;
  $('world-lock').textContent = elsewhere ? `${shortName(sharedStatus(server).host)} tiene el server prendido. Los cambios del mundo se pueden hacer cuando lo apague.` : '';
  for (const id of ['world-save', 'world-new-toggle', 'import-folder', 'import-zip', 'version-check']) $(id).disabled = elsewhere;
  updateTypeButton(server);

  // Mundos
  $('world-list').replaceChildren(
    ...worldInfo.worlds.map((w) => {
      const row = el('div', 'item');
      row.append(img(blockIcon('vanilla', w.name), 'pixel avatar'), el('span', 'item-name', w.name));
      if (w.active) row.append(el('span', 'badge on', 'En uso'));
      if (!w.exists) row.append(el('span', 'badge', 'Se crea al prender'));
      if (w.size) row.append(el('span', 'muted small', formatSize(w.size)));
      if (w.lastPlayed) row.append(el('span', 'muted small', timeAgo(w.lastPlayed)));
      if (!w.active) {
        row.append(button('Usar este', 'btn', () => switchWorld(w.name)));
        row.append(button('Borrar', 'btn btn-ghost', () => deleteWorld(w.name)));
        for (const b of row.querySelectorAll('button')) b.disabled = active || elsewhere;
      }
      return row;
    }),
  );

  // Mundos de un jugador
  const saves = worldInfo.saves;
  $('saves-list').replaceChildren(
    ...(saves.length
      ? saves.slice(0, 8).map((save) => {
          const row = el('div', 'item');
          row.append(save.icon ? img(save.icon, 'avatar save-icon') : img(blockIcon('vanilla', save.name), 'pixel avatar'));
          row.append(el('span', 'item-name', save.name), el('span', 'muted small', timeAgo(save.lastPlayed)));
          const b = button('Traer este mundo', 'btn', () => importWorld({ source: 'saves', savePath: save.path, name: save.name }));
          b.disabled = active || elsewhere;
          row.append(b);
          return row;
        })
      : [emptyRow('No encontré mundos de un jugador en el Minecraft de esta compu.')]),
  );
  $('export-saves').disabled = elsewhere;
  $('export-zip').disabled = elsewhere;

  renderPregen();

  // Mapa
  const map = worldInfo.map;
  $('map-install').hidden = !map || !map.supported || map.installed;
  $('map-open').hidden = !map || !map.installed;
  $('map-open').disabled = !(map && map.running && isRunningNow(server));
  $('map-install').disabled = elsewhere;
  $('map-text').textContent = !map || !map.supported
    ? 'El mapa necesita un server Paper, Fabric, Forge o NeoForge (usa BlueMap, gratis).'
    : map.installed
      ? `Mapa 3D del mundo, como Google Maps. Se ve con el server prendido. En tu WiFi también lo ven en http://${map.lan || 'tu-ip'}:${map.port}. La primera vez tarda en dibujarse.`
      : 'Instala BlueMap (gratis): un mapa 3D del mundo para recorrerlo desde la app, como Google Maps.';
  $('map-status').textContent = map && map.installed ? (isRunningNow(server) ? 'Listo' : 'Prendé el server para verlo') : '';
}

function renderPregen() {
  const server = selected();
  if (!server) return;
  const supported = server.type !== 'vanilla';
  const p = state.pregen && state.pregen.serverId === server.id ? state.pregen : null;
  const running = isRunningNow(server);
  $('pregen-start').disabled = !supported || hostedElsewhere(server);
  $('pregen-start').hidden = Boolean(p && (p.status === 'running' || p.status === 'paused'));
  $('pregen-pause').hidden = !(p && p.status === 'running' && running);
  $('pregen-continue').hidden = !(p && p.status === 'paused' && running);
  $('pregen-progress').hidden = !p || p.percent === undefined;
  if (p && p.percent !== undefined) $('pregen-bar').style.width = `${p.percent}%`;
  $('pregen-status').textContent = !supported
    ? 'Necesita Paper, Fabric, Forge o NeoForge'
    : p
      ? p.status === 'done'
        ? '✓ Terminado'
        : p.status === 'paused'
          ? `En pausa (${(p.percent || 0).toFixed(1)}%)`
          : `${(p.percent || 0).toFixed(1)}%${p.eta ? ` · faltan ${p.eta}` : ''}`
      : running
        ? ''
        : 'Se hace con el server prendido';
}

function worldPatch() {
  return {
    difficulty: $('w-difficulty').value,
    gamemode: $('w-gamemode').value,
    maxPlayers: Number($('w-max').value),
    ...($('w-seed').disabled ? {} : { seed: $('w-seed').value }),
    viewDistance: Number($('w-view').value),
    simulationDistance: Number($('w-sim').value),
    pvp: $('w-pvp').checked,
    hardcore: $('w-hardcore').checked,
    allowFlight: $('w-flight').checked,
    gamerules: {
      keepInventory: $('w-keepinv').checked,
      doDaylightCycle: $('w-daycycle').checked,
      doWeatherCycle: $('w-weather').checked,
      mobGriefing: $('w-griefing').checked,
      doInsomnia: $('w-phantoms').checked,
      ...($('w-locator-row').hidden ? {} : { locatorBar: $('w-locator').checked }),
    },
    closedDims: { nether: $('w-nether-closed').checked, end: $('w-end-closed').checked },
  };
}

async function saveWorld() {
  const server = selected();
  if (!server) return;
  const result = await run(() => sharedCall(server, 'world:set', server.id, worldPatch()));
  if (!result) return;
  worldInfo.settings = result.settings;
  $('world-saved').textContent = '✓ Guardado';
  $('world-restart-note').textContent = result.needsRestart
    ? 'La dificultad, el modo y las reglas ya se aplicaron. El resto se aplica al reiniciar el server.'
    : isActive(server)
      ? 'Aplicado.'
      : '';
}

async function createWorld(event) {
  event.preventDefault();
  const server = selected();
  if (!server) return;
  const list = await run(() =>
    sharedCall(server, 'worlds:create', server.id, {
      name: $('world-new-name').value,
      seed: $('world-new-seed').value,
      levelType: $('world-new-type').value,
    }),
  );
  if (!list) return;
  $('world-new-form').hidden = true;
  $('world-new-name').value = '';
  $('world-new-seed').value = '';
  toast('Mundo nuevo listo: se genera la próxima vez que prendas el server.');
  await loadWorld();
}

async function switchWorld(name) {
  const server = selected();
  if (!(await run(() => sharedCall(server, 'worlds:switch', server.id, name)))) return;
  toast(`Ahora el server usa "${name}".`);
  await loadWorld();
}

async function deleteWorld(name) {
  const server = selected();
  const ok = await confirmDialog({ title: `¿Borrar "${name}"?`, text: 'El mundo va a la papelera. Lo podés recuperar desde ahí mientras no la vacíes.', okLabel: 'Mover a la papelera' });
  if (!ok) return;
  if (!(await run(() => sharedCall(server, 'worlds:delete', server.id, name)))) return;
  await loadWorld();
}

async function importWorld(options) {
  const server = selected();
  if (!server) return;
  const asNew = $('import-as-new').checked;
  if (!asNew) {
    const ok = await confirmDialog({
      title: 'Reemplazar el mundo',
      text: 'El mundo del server se reemplaza por el que elegiste. Antes, Bloque guarda un backup del actual (lo ves en Historial).',
      okLabel: 'Reemplazar',
    });
    if (!ok) return;
  }
  const result = await withBusy('Copiando el mundo…', () => api.call('world:import', server.id, { ...options, asNew }));
  if (!result) return;
  toast(`Listo: el server usa "${result.name}". Prendelo para jugar.`);
  await loadWorld();
}

async function exportWorld(toSaves) {
  const server = selected();
  if (!server) return;
  const result = await withBusy('Preparando el mundo…', () => api.call('world:export', server.id, { toSaves }));
  if (!result) return;
  toast(result.where === 'saves' ? `Listo: abrí Minecraft → Un jugador → "${result.name}".` : 'Mundo guardado como .zip.');
}

async function startPregen() {
  const server = selected();
  if (!server) return;
  const result = await withBusy('Preparando Chunky…', () => sharedCall(server, 'pregen:start', server.id, Number($('pregen-radius').value)));
  if (!result) return;
  if (result.needsStart) toast('Chunky instalado. Prendé el server y tocá "Pregenerar" de nuevo.');
  else if (result.needsRestart) toast('Chunky instalado. Reiniciá el server y tocá "Pregenerar" de nuevo.');
  else toast('Pregenerando. Podés seguir jugando, pero va a andar más lento hasta que termine.');
  await reloadServers();
  renderPregen();
}

async function installMap() {
  const server = selected();
  const ok = await withBusy('Instalando BlueMap…', () => sharedCall(server, 'map:install', server.id));
  if (!ok) return;
  toast(isActive(server) ? 'BlueMap instalado. Reiniciá el server para activarlo.' : 'BlueMap instalado. Se activa al prender el server.');
  await reloadServers();
  await loadWorld();
}

function openMap() {
  const map = worldInfo && worldInfo.map;
  if (!map) return;
  const url = `http://localhost:${map.port}`;
  $('map-url').textContent = url;
  $('map-frame').src = url;
  openModal('modal-map');
}

async function fillVersionSelect() {
  const server = selected();
  if (!server) return;
  $('version-current').textContent = `Ahora: ${typeLabel(server.type)} ${server.mcVersion}`;
  fillTypeSelect();
  const select = $('version-select');
  try {
    const versions = await loadVersions(server.type);
    if (state.selectedId !== server.id) return;
    const all = $('version-snapshots').checked;
    select.replaceChildren(...versions.filter((v) => all || v.stable).filter((v) => v.id !== server.mcVersion).map((v) => new Option(v.stable ? v.id : `${v.id} (snapshot)`, v.id)));
  } catch {
    select.replaceChildren(new Option('No pude cargar las versiones', ''));
  }
}

// ---------- Tipo de server ----------

function fillTypeSelect() {
  const server = selected();
  if (!server) return;
  const proxy = server.type === 'velocity';
  $('type-card').hidden = proxy;
  if (proxy) return;
  $('type-current').textContent = `Ahora: ${typeLabel(server.type)}`;
  const previous = $('type-select').value;
  $('type-select').replaceChildren(
    ...TYPE_INFO.filter((t) => t.type !== server.type).map((t) => new Option(`${typeLabel(t.type)}: ${t.text}`, t.type)),
  );
  if (previous && previous !== server.type) $('type-select').value = previous;
  $('type-select').disabled = Boolean(server.modpack);
  updateTypeButton(server);
}

// Se llama también cuando el server se prende o se apaga.
function updateTypeButton(server) {
  const blocked = server.modpack ? 'Este server es un modpack: sus mods necesitan su tipo de server.' : isActive(server) ? 'Apagá el server para cambiarle el tipo.' : '';
  $('type-change').disabled = Boolean(blocked) || hostedElsewhere(server);
  $('type-note').textContent = blocked;
}

async function changeType() {
  const server = selected();
  const type = $('type-select').value;
  if (!server || !type) return;
  if (isActive(server)) return toast('Apagá el server para cambiarle el tipo.', true);
  const toPlugins = ['paper', 'purpur', 'folia'].includes(type);
  const hasAddons = server.type !== 'vanilla';
  const ok = await confirmDialog({
    title: `Pasar a ${typeLabel(type)}`,
    text: [
      `El server pasa de ${typeLabel(server.type)} a ${typeLabel(type)} con la misma versión (${server.mcVersion}) y el mismo mundo. Antes se hace un backup.`,
      hasAddons ? `Los ${['paper', 'purpur', 'folia'].includes(server.type) ? 'plugins' : 'mods'} que tiene no sirven en ${typeLabel(type)}: quedan guardados en una carpeta aparte, no se borran.` : '',
      toPlugins ? 'Después podés agregar plugins en la pestaña Plugins.' : type === 'vanilla' ? '' : 'Después podés agregar mods en la pestaña Mods. Los que digan "Tus amigos también lo necesitan" los tienen que instalar todos.',
    ].filter(Boolean).join(' '),
    okLabel: `Pasar a ${typeLabel(type)}`,
    tone: 'green',
  });
  if (!ok) return;
  busy(`Pasando el server a ${typeLabel(type)}…`);
  const result = await run(() => sharedCall(server, 'servers:changeType', server.id, type));
  busy(null);
  if (!result) return;
  await reloadServers();
  render();
  toast(`Listo: el server ahora es ${typeLabel(type)}.`);
  // Los avisos (dónde quedaron los mods viejos, qué se apagó) quedan a la vista.
  if (result.notes.length) $('type-note').textContent = result.notes.join(' ');
}

async function checkVersion() {
  const server = selected();
  const target = $('version-select').value;
  if (!server || !target) return;
  const report = $('version-report');
  report.hidden = false;
  report.replaceChildren(el('p', 'muted small', 'Revisando mods y plugins…'));
  const result = await run(() => api.call('servers:checkVersion', server.id, target));
  if (!result) {
    report.hidden = true;
    return;
  }
  const items = [];
  if (result.downgrade) items.push(el('p', 'note', `Ojo: ${target} es más vieja que ${server.mcVersion}. Los mundos no se pueden pasar a una versión anterior: se puede romper. Si querés probar, se hace un backup antes.`));
  const bad = result.addons.filter((a) => !a.compatible);
  if (result.addons.length) {
    const list = el('div', 'list');
    for (const a of result.addons) {
      const row = el('div', 'item');
      row.append(el('span', 'item-name', a.title), el('span', `badge ${a.compatible ? 'on' : 'warn'}`, a.compatible ? 'Compatible' : 'Sin versión'));
      list.append(row);
    }
    items.push(list);
  }
  if (bad.length) items.push(el('p', 'muted small', `${bad.length === 1 ? 'Ese queda desactivado' : 'Esos quedan desactivados'} (se guardan aparte, no se borran).`));
  items.push(el('p', 'muted small', 'Antes de cambiar, Bloque hace un backup del mundo.'));
  const go = button(`Cambiar a ${target}`, 'mc-btn mc-green self-start', () => changeVersion(target));
  go.disabled = isActive(server);
  if (isActive(server)) items.push(el('p', 'muted small', 'Apagá el server para cambiar la versión.'));
  items.push(go);
  report.replaceChildren(...items);
}

async function changeVersion(target) {
  const server = selected();
  busy('Cambiando la versión…');
  const result = await run(() => api.call('servers:changeVersion', server.id, target));
  busy(null);
  if (!result) return;
  await reloadServers();
  render();
  $('version-report').hidden = true;
  toast(result.disabled.length ? `Listo: ${target}. Quedaron desactivados: ${result.disabled.join(', ')}.` : `Listo: el server ahora es ${target}.`);
  fillVersionSelect();
}

// ---------- Mods, plugins, datapacks y texturas ----------

let mods = { kind: 'addon', installed: [], results: [], query: null, busy: false, searched: false };

async function loadMods() {
  const server = selected();
  if (!server) return;
  const vanilla = server.type === 'vanilla';
  if (vanilla && mods.kind === 'addon') {
    mods.kind = 'datapack';
    setSegment($('mods-kinds'), 'kind', 'datapack');
  }
  $('kind-addon').hidden = vanilla;
  // En Vanilla se explica siempre por qué no hay Mods (y cómo cambiar el tipo).
  $('mods-vanilla').hidden = !vanilla;
  let installed = [];
  mods.disabled = [];
  if (mods.kind === 'addon') installed = (await run(() => api.call('addons:list', server.id))) || [];
  if (mods.kind === 'datapack') installed = ((await run(() => api.call('datapacks:list', server.id))) || []).map((file) => ({ file, title: file.replace(/\.zip$/i, '') }));
  if (mods.kind === 'resourcepack') installed = texturePacks(server).map((p) => ({ file: p.id, title: p.title }));
  if (state.selectedId !== server.id) return;
  mods.installed = installed;
  renderMods();
  if (mods.kind === 'addon') loadModProfiles();
  else $('modprofiles-row').hidden = true;
  $('mods-check-results').replaceChildren();
  if (!mods.searched) searchMods('');
}

// Activa o desactiva un mod sin borrarlo.
async function toggleMod(file, on) {
  const server = selected();
  if (!server || mods.busy) return;
  if (isActive(server)) return toast(`Apagá el server para ${on ? 'activar' : 'desactivar'} mods.`, true);
  mods.busy = true;
  renderMods();
  await run(() => sharedCall(server, 'mods:setEnabled', server.id, file, on));
  mods.busy = false;
  await reloadServers();
  await loadMods();
}

// Los packs de texturas del server (igual que en core/texturepacks.js).
function texturePacks(server) {
  const rp = server.resourcePack;
  if (!rp) return [];
  return Array.isArray(rp.packs) && rp.packs.length && rp.packs[0].id === rp.id ? rp.packs : [{ id: rp.id, title: rp.title }];
}

// Varios packs a la vez: Paper, Purpur y Folia desde la 1.20.3.
function manyTexturePacks(server) {
  return isPaper(server) && server.type !== 'velocity' && Boolean(server.releaseTime) && Date.parse(server.releaseTime) >= Date.parse('2023-12-05');
}

const KIND_WORDS = {
  addon: (server) => (isPaper(server) ? ['plugins', 'Plugins', 'essentials'] : ['mods', 'Mods', 'waystones']),
  datapack: () => ['datapacks', 'Datapacks', 'more mobs'],
  resourcepack: () => ['packs de texturas', 'Pack de texturas', 'faithful'],
};

function renderMods() {
  const server = selected();
  if (!server) return;
  const [word, Word, example] = KIND_WORDS[mods.kind](server);
  $('mods-installed-title').textContent = mods.kind === 'resourcepack' ? (manyTexturePacks(server) ? 'Packs de texturas del server' : 'Pack de texturas del server') : `${Word} instalados`;
  $('mods-query').placeholder = `Buscar ${word} gratis en Modrinth (por ejemplo: ${example})`;
  $('mods-update-all').hidden = mods.kind !== 'addon';
  $('mods-folder').hidden = mods.kind !== 'addon';
  $('mods-add-file').hidden = mods.kind === 'resourcepack' || (mods.kind === 'addon' && server.type === 'vanilla');
  $('rp-required-row').hidden = mods.kind !== 'resourcepack';
  $('rp-required').checked = Boolean(server.resourcePack && server.resourcePack.required);
  const notes = {
    addon: isActive(server)
      ? `Los cambios en los ${word} se aplican cuando reiniciás el server.`
      : isPaper(server)
        ? 'Los plugins solo se instalan en el server: tus amigos no tienen que instalar nada.'
        : 'Los mods marcados con "Tus amigos también lo necesitan" van también en el juego de cada uno: que toquen "Preparar mi Minecraft".',
    datapack: 'Los datapacks van dentro del mundo y funcionan en cualquier server, también Vanilla. Tus amigos no instalan nada.',
    resourcepack:
      server.resourcePack && server.resourcePack.required
        ? 'Obligatorio: todos juegan con estas texturas, y el que diga que no al entrar no puede jugar. Destildá la opción para que cada uno elija.'
        : manyTexturePacks(server)
          ? 'Podés agregar varios. Al entrar, el juego le pregunta a cada uno si quiere usarlos; después, cada jugador prende o apaga los que quiera escribiendo /texturas en el chat del juego.'
          : 'En este tipo de server se puede usar un solo pack (varios a la vez: Paper, Purpur o Folia desde la 1.20.3). Al entrar, el juego le pregunta a cada uno si quiere usarlo. Para cambiar de idea después: en la lista de servers, Editar → Packs de recursos del server.',
  };
  $('mods-note').textContent = notes[mods.kind];

  const installedProjects = new Set(mods.installed.map((m) => m.project || m.file).filter(Boolean));
  $('mods-installed').replaceChildren(
    ...(mods.installed.length
      ? mods.installed.map((item) => {
          const row = el('div', 'item');
          row.append(img(blockIcon(server.type, item.file), 'pixel avatar'), el('span', 'item-name', item.title));
          if (mods.kind === 'addon') {
            const off = el('button', 'btn btn-ghost', 'Desactivar');
            off.disabled = mods.busy;
            off.title = 'El server no lo carga, pero no se borra';
            off.addEventListener('click', () => toggleMod(item.file, false));
            row.append(off);
          }
          const remove = el('button', 'btn btn-ghost', 'Quitar');
          remove.disabled = mods.busy;
          remove.addEventListener('click', () => removeMod(item));
          row.append(remove);
          return row;
        })
      : [emptyRow(mods.kind === 'resourcepack' ? 'Sin pack de texturas: cada uno juega con las suyas.' : `Todavía no hay ${word} instalados.`)]),
    ...(mods.kind === 'addon' && mods.disabled && mods.disabled.length
      ? mods.disabled.map((file) => {
          const row = el('div', 'item disabled-item');
          row.append(img(blockIcon(server.type, file), 'pixel avatar'), el('span', 'item-name', file.replace(/\.jar$/i, '')), el('span', 'badge', 'Desactivado'));
          const on = el('button', 'btn', 'Activar');
          on.disabled = mods.busy;
          on.addEventListener('click', () => toggleMod(file, true));
          row.append(on);
          return row;
        })
      : []),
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
          const has = installedProjects.has(addon.id) || installedProjects.has(addon.slug) || (mods.kind === 'resourcepack' && texturePacks(server).some((p) => p.id === addon.id));
          const label = mods.kind === 'resourcepack' ? (has ? 'En uso' : manyTexturePacks(server) ? 'Agregar' : 'Usar') : has ? 'Instalado' : 'Instalar';
          const b = el('button', has ? 'btn btn-ghost' : 'mc-btn mc-green', label);
          b.disabled = has || mods.busy;
          b.addEventListener('click', () => installMod(addon));
          row.append(b);
          return row;
        })
      : [emptyRow(mods.query ? 'No encontré nada compatible con esta versión.' : 'No hay resultados.')]),
  );
}

async function searchMods(query) {
  const server = selected();
  if (!server) return;
  if (mods.kind === 'addon' && server.type === 'vanilla') return;
  mods.query = query;
  mods.results = null;
  mods.searched = true;
  renderMods();
  const kind = mods.kind;
  const results = await run(() => api.call('addons:search', server.id, query, kind));
  if (state.selectedId !== server.id || mods.query !== query || mods.kind !== kind) return;
  mods.results = results || [];
  renderMods();
}

// Cuándo se ve un cambio en las texturas.
function texturesWhen(result) {
  return result && result.needsRestart ? 'Reiniciá el server para que se vea.' : 'Se ve al volver a entrar al server.';
}

async function installMod(addon) {
  const server = selected();
  if (!server || mods.busy) return;
  mods.busy = true;
  renderMods();
  const channel = { addon: 'addons:install', datapack: 'datapacks:install', resourcepack: 'resourcepack:change' }[mods.kind];
  const args = mods.kind === 'resourcepack' ? [server.id, { add: { id: addon.id, title: addon.title } }] : [server.id, addon.id, addon.title];
  let result = null;
  const ok = await run(async () => {
    result = await sharedCall(server, channel, ...args);
    return true;
  });
  mods.busy = false;
  if (ok) {
    const restart = mods.kind === 'addon' && isActive(server) ? ' Reiniciá el server para usarlo.' : '';
    toast(mods.kind === 'resourcepack' ? `${addon.title} agregado. ${texturesWhen(result)}` : `${addon.title} instalado.${restart}`);
  }
  await reloadServers();
  await loadMods();
}

// Agrega mods, plugins o datapacks que ya están en la compu. Sin rutas, abre
// la ventana para elegirlos; con rutas, vienen de arrastrarlos a la pestaña.
async function addLocalMods(paths) {
  const server = selected();
  if (!isAdmin() || !server || mods.busy || mods.kind === 'resourcepack') return;
  if (mods.kind === 'addon' && server.type === 'vanilla') return toast('Los servers Vanilla no aceptan mods ni plugins.', true);
  mods.busy = true;
  renderMods();
  const result = await run(() => sharedCall(server, 'addons:addFiles', server.id, mods.kind, paths || null));
  mods.busy = false;
  if (result) showAddResult(server, result);
  await reloadServers();
  await loadMods();
}

function showAddResult(server, { added, skipped }) {
  const box = $('mods-add-result');
  const lines = [];
  if (added.length) {
    const restart = mods.kind === 'addon' && isActive(server) ? ' Reiniciá el server para usarlos.' : '';
    lines.push(el('div', 'ok', `Agregado${added.length === 1 ? '' : 's'}: ${added.join(', ')}.${restart}`));
  }
  for (const s of skipped) lines.push(el('div', 'bad', `No agregué ${s.file}: ${s.reason}`));
  box.replaceChildren(...lines);
  box.hidden = !lines.length;
  if (added.length && !skipped.length) toast(added.length === 1 ? `${added[0]} agregado.` : `${added.length} archivos agregados.`);
  else if (!added.length && skipped.length) toast(skipped.length === 1 ? `No agregué ${skipped[0].file}.` : 'No agregué ninguno de los archivos.', true);
}

async function removeMod(item) {
  const server = selected();
  if (!server || mods.busy) return;
  mods.busy = true;
  renderMods();
  if (mods.kind === 'addon' && (await run(() => sharedCall(server, 'addons:remove', server.id, item.file)))) {
    // El server tiene cargado lo que ya estaba al prenderse.
    toast(isActive(server) ? `${item.title} quitado. Reiniciá el server para que deje de usarse.` : `${item.title} quitado.`);
  }
  if (mods.kind === 'datapack') await run(() => sharedCall(server, 'datapacks:remove', server.id, item.file));
  if (mods.kind === 'resourcepack') {
    const result = await run(() => sharedCall(server, 'resourcepack:change', server.id, { remove: item.file }));
    if (result) toast(`${item.title} quitado. ${texturesWhen(result)}`);
  }
  mods.busy = false;
  await reloadServers();
  await loadMods();
}

async function updateAllMods() {
  const server = selected();
  if (!server) return;
  const result = await withBusy('Buscando versiones nuevas…', () => sharedCall(server, 'addons:updateAll', server.id));
  if (!result) return;
  const parts = [];
  if (result.updated.length) parts.push(`Actualizados: ${result.updated.join(', ')}`);
  else parts.push('Todo estaba al día');
  if (result.missing.length) parts.push(`sin versión para ${server.mcVersion}: ${result.missing.join(', ')}`);
  toast(`${parts.join('. ')}.${result.updated.length && isActive(server) ? ' Reiniciá el server para usarlos.' : ''}`);
  await reloadServers();
  await loadMods();
}

// ---------- Rendimiento ----------

function chartPath(values, max, width, height) {
  const points = values.map((v, i) => (v === null ? null : [(i / Math.max(1, values.length - 1)) * width, height - (Math.min(v, max) / max) * height]));
  let d = '';
  let pen = false;
  for (const p of points) {
    if (!p) {
      pen = false;
      continue;
    }
    d += `${pen ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`;
    pen = true;
  }
  return d;
}

function renderPerf() {
  const server = selected();
  if (!server) return;
  const running = isRunningNow(server);
  $('perf-off').hidden = running;
  $('lag-find').disabled = !running;
  const samples = state.samples;
  const last = samples[samples.length - 1];
  const tps = last && last.tps !== null ? last.tps : null;
  $('perf-tps').textContent = tps !== null ? tps.toFixed(1) : '—';
  $('perf-tps').className = `stat-value${tps !== null ? ` ${tpsTone(tps)}` : ''}`;
  $('perf-tps-sub').textContent = tps === null && running ? 'Esta versión no lo informa' : '20 es perfecto';
  $('perf-ram').textContent = last && last.ramMb ? gb(last.ramMb) : '—';
  $('perf-ram-sub').textContent = `le diste ${gb(server.ramMb)}`;
  $('perf-cpu').textContent = last && last.cpu !== null ? `${last.cpu}%` : '—';

  const svg = $('perf-chart');
  const W = 600;
  const H = 180;
  const ns = 'http://www.w3.org/2000/svg';
  const node = (tag, attrs) => {
    const n = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    return n;
  };
  const children = [];
  for (const y of [0.25, 0.5, 0.75]) children.push(node('line', { x1: 0, x2: W, y1: H * y, y2: H * y, class: 'grid' }));
  if (samples.length > 1) {
    const ramMax = Math.max(server.ramMb * 1.15, ...samples.map((s) => s.ramMb || 0));
    children.push(node('path', { d: chartPath(samples.map((s) => s.ramMb), ramMax, W, H), class: 'line ram' }));
    children.push(node('path', { d: chartPath(samples.map((s) => s.cpu), 100, W, H), class: 'line cpu' }));
    children.push(node('path', { d: chartPath(samples.map((s) => s.tps), 20, W, H), class: 'line tps' }));
  } else {
    const t = node('text', { x: W / 2, y: H / 2, class: 'chart-empty', 'text-anchor': 'middle' });
    t.textContent = running ? 'Juntando datos…' : 'Sin datos';
    children.push(t);
  }
  svg.replaceChildren(...children);
}

async function findLag() {
  const results = $('lag-results');
  results.replaceChildren(el('p', 'muted small', 'Mirando el server… (tarda unos segundos)'));
  const findings = await run(() => api.call('monitor:lag'));
  if (!findings) {
    results.replaceChildren();
    return;
  }
  renderFindings(results, findings, async (fix) => {
    const server = selected();
    if (fix.kind === 'command') await run(() => api.call('server:command', fix.command));
    else await run(() => sharedCall(server, 'diagnose:fix', server.id, fix));
    toast(fix.kind === 'command' ? 'Hecho.' : 'Guardado. Se aplica al reiniciar el server.');
    await reloadServers();
  });
}

// Lista de resultados (diagnóstico y lag), cada uno con su arreglo opcional.
function renderFindings(container, findings, onFix) {
  const icons = { ok: '✓', info: 'i', warn: '!', bad: '✕' };
  container.replaceChildren(
    ...findings.map((f) => {
      const row = el('div', `finding ${f.level}`);
      row.append(el('span', 'finding-icon', icons[f.level] || '•'));
      const text = el('div', 'finding-text');
      text.append(el('strong', '', f.title), el('span', 'muted small', f.text));
      row.append(text);
      if (f.fix && f.fix.label && canFix(f.fix)) row.append(button(f.fix.label, 'btn', () => onFix(f.fix)));
      return row;
    }),
  );
}

async function optimizeServer() {
  const server = selected();
  const ok = await confirmDialog({
    title: 'Optimizar para esta compu',
    text: 'Bloque ajusta la memoria, la distancia de visión y los parámetros de Java según el procesador y la memoria de esta compu. Se aplica la próxima vez que prendas el server.',
    okLabel: 'Optimizar',
    tone: 'green',
  });
  if (!ok) return;
  const result = await withBusy('Optimizando…', () => sharedCall(server, 'servers:optimize', server.id));
  if (!result) return;
  await reloadServers();
  render();
  renderFindings($('lag-results'), result.changes.map((c) => ({ level: 'ok', title: c, text: '' })), () => {});
  toast(isActive(server) ? 'Optimizado. Reiniciá el server para aplicarlo.' : 'Optimizado.');
}

// ---------- Historial: backups, versiones y actividad ----------

let backupList = [];
let backupBusy = false;

async function loadHistory() {
  loadBackups();
  loadSharedVersions();
  loadActivity();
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
          row.append(img(blockIcon('vanilla', backup.file), 'pixel avatar'), el('span', 'item-name', dateTime(backup.createdAt)));
          if (backup.auto) row.append(el('span', 'badge', 'Automático'));
          const label = backupLabel(backup.file);
          if (label) row.append(el('span', 'badge gold', label));
          row.append(el('span', 'muted small', backup.incremental ? `${formatSize(backup.size)} · agregó ${formatSize(backup.added || 0)}` : formatSize(backup.size)));
          const restore = el('button', 'btn', 'Restaurar');
          restore.disabled = backupBusy;
          restore.addEventListener('click', () => restoreBackup(backup));
          row.append(restore);
          if (!backup.auto) {
            const del = el('button', 'btn btn-ghost', 'Borrar');
            del.disabled = backupBusy;
            del.addEventListener('click', () => removeBackup(backup));
            row.append(del);
          }
          return row;
        })
      : [emptyRow('Todavía no hay backups. Se hace uno solo cada vez que apagás el server.')]),
  );
  renderTimeline();
}

const BACKUP_LABELS = {
  'cambiar-version': 'Antes de cambiar versión',
  importar: 'Antes de importar',
  restaurar: 'Antes de restaurar',
  'aplicar-prueba': 'Antes de aplicar la prueba',
  'reiniciar-end': 'Antes de reiniciar el End',
  'reiniciar-nether': 'Antes de reiniciar el Nether',
  'borrar-chunks': 'Antes de achicar el mundo',
};

function backupLabel(file) {
  const m = /antes-de-([a-z-]+?)(?:-\d+)?\.(json|zip)$/.exec(file);
  return m ? BACKUP_LABELS[m[1]] || 'Antes de un cambio' : null;
}

async function removeBackup(backup) {
  const server = selected();
  const ok = await confirmDialog({ title: '¿Borrar este backup?', text: `El backup del ${dateTime(backup.createdAt)} se borra para siempre.`, okLabel: 'Borrar' });
  if (!ok) return;
  if (await run(async () => (await api.call('backups:remove', server.id, backup.file), true))) await loadBackups();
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
  if (!isAdmin() || !server || backupBusy) return;
  if (isActive(server)) {
    toast('Apagá el server antes de restaurar un backup.', true);
    return;
  }
  const ok = await confirmDialog({
    title: '¿Restaurar este backup?',
    text: `El mundo vuelve a como estaba el ${dateTime(backup.createdAt)}. Antes, la app guarda el mundo actual como otro backup, así no perdés nada.${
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

async function loadSharedVersions() {
  const server = selected();
  $('versions-section').hidden = !server || !server.shared;
  if (!server || !server.shared) return;
  const versions = await api.call('shared:versions', server.id).catch(() => []);
  if (state.selectedId !== server.id) return;
  $('versions-list').replaceChildren(
    ...(versions.length
      ? versions.map((v) => {
          const row = el('div', 'item');
          row.append(el('span', 'item-name', `${dateTime(v.savedAt)} · ${shortName(v.savedBy)}`));
          if (v.current) row.append(el('span', 'badge on', 'Actual'));
          if (v.conflict) row.append(el('span', 'badge warn', 'Guardada aparte'));
          if (v.uploadedBytes) row.append(el('span', 'muted small', `subió ${formatSize(v.uploadedBytes)}`));
          if (!v.current) {
            const b = button('Volver a esta', 'btn', () => restoreSharedVersion(v));
            b.disabled = isActive(server) || hostedElsewhere(server);
            row.append(b);
          }
          return row;
        })
      : [emptyRow('Las versiones aparecen desde la próxima vez que alguien guarde el server con esta versión de Bloque.')]),
  );
}

async function restoreSharedVersion(v) {
  const server = selected();
  const ok = await confirmDialog({
    title: 'Volver a esa versión',
    text: `El server vuelve a como lo guardó ${shortName(v.savedBy)} el ${dateTime(v.savedAt)}, para todos. La versión de ahora queda en el historial por si te arrepentís.`,
    okLabel: 'Volver',
  });
  if (!ok) return;
  const done = await withBusy('Volviendo a esa versión…', async () => {
    await api.call('shared:restoreVersion', server.id, v.name);
    return true;
  });
  if (!done) return;
  toast('Listo. El server volvió a esa versión.');
  await reloadServers();
  loadHistory();
}

const ACTIVITY_TEXT = {
  start: (e) => `${shortName(e.by)} prendió el server`,
  stop: (e) => `${shortName(e.by)} apagó el server`,
  crash: () => 'El server se cerró con un error',
  restart: () => 'Reinicio programado',
  'auto-restart': () => 'Se volvió a prender solo después de un error',
  'idle-stop': (e) => `Se apagó solo: no había nadie hace ${e.minutes} min`,
  'player-join': (e) => `${e.player} entró`,
  'player-leave': (e) => `${e.player} salió`,
  backup: (e) => `${shortName(e.by)} hizo un backup`,
  restore: (e) => `${shortName(e.by)} restauró un backup`,
  version: (e) => `${shortName(e.by)} cambió la versión de ${e.from} a ${e.to}`,
  import: (e) => `${shortName(e.by)} trajo el mundo "${e.world}"`,
  create: (e) => `${shortName(e.by)} creó el server${e.modpack ? ` con ${e.modpack}` : ''}`,
  share: (e) => `${shortName(e.by)} lo compartió`,
  'join-shared': (e) => `${shortName(e.by)} se unió al compartido`,
  'shared-restore': (e) => `${shortName(e.by)} volvió a una versión anterior`,
  pregen: (e) => `${shortName(e.by)} pregeneró ${e.radius} bloques`,
  bedrock: (e) => `${shortName(e.by)} activó Bedrock`,
  client: (e) => `${shortName(e.by)} preparó su Minecraft`,
};

const ACTIVITY_ICON = { start: '▶', stop: '■', crash: '✕', 'player-join': '+', 'player-leave': '−', backup: '⟲', restore: '⟲', version: '↑' };

async function loadActivity() {
  const server = selected();
  if (!server) return;
  const entries = await run(() => api.call('activity:list', server.id));
  if (state.selectedId !== server.id) return;
  $('activity-list').replaceChildren(
    ...(entries && entries.length
      ? entries.slice(0, 150).map((e) => {
          const row = el('div', `item activity-${e.type}`);
          row.append(el('span', 'activity-icon', ACTIVITY_ICON[e.type] || '•'));
          row.append(el('span', 'item-name', (ACTIVITY_TEXT[e.type] || (() => e.type))(e)));
          row.append(el('span', 'muted small', dateTime(e.at)));
          return row;
        })
      : [emptyRow('Todavía no pasó nada. Acá vas a ver quién prendió el server, cuándo y quién entró.')]),
  );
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
  if (!server) return;
  $('set-name').value = server.name;
  setupRamSlider($('set-ram'), $('set-ram-value'), $('set-ram-hint'), server.ramMb);
  $('set-offline').checked = !server.onlineMode;
  $('settings-saved').textContent = '';
  $('auto-restart').checked = server.autoRestart !== false;
  $('auto-every').value = String(server.restartEveryHours || 0);
  $('auto-idle').value = String(server.idleStopMinutes || 0);
  $('discord-url').value = server.discordWebhook || '';
  $('automation-saved').textContent = '';
  renderShareCard(server);
}

function renderShareCard(server) {
  $('share-off').hidden = Boolean(server.shared);
  $('share-on').hidden = !server.shared;
  if (server.shared) {
    const status = sharedStatus(server);
    $('share-direct').hidden = Boolean(server.shared.p2p);
    renderShareLive(server);
    if (server.shared.p2p) $('share-folder').textContent = 'Se comparte directo entre las compus del grupo, sin Drive. Para pasarse cambios, dos compus tienen que coincidir un rato con Bloque abierto.';
    else $('share-folder').textContent = `Carpeta compartida: ${server.shared.folder}${status && status.available && status.inCloud === false ? ' — Ojo: esta carpeta no parece estar dentro de Google Drive, Dropbox, OneDrive ni iCloud Drive. Si es así, a tus amigos no les llega nada (ni el server, ni las fotos, ni los extras).' : ''}`;
  } else {
    const linked = state.tunnel.linked;
    $('share-tunnel').disabled = !linked;
    if (!linked) $('share-tunnel').checked = false;
    $('share-tunnel-hint').textContent = linked
      ? 'La dirección para entrar es siempre la misma, lo prenda quien lo prenda. Quienes tengan la carpeta pueden usar tu túnel de playit.'
      : 'Conectá primero tu túnel para poder compartirlo. Si no, cada uno usa el suyo y la dirección cambia según quién lo prenda.';
  }
}

async function saveSettings() {
  const server = selected();
  if (!server) return;
  // Un miembro solo elige cuánta memoria le da en su compu.
  if (!isAdmin()) {
    const updated = await run(() => api.call('servers:setRam', server.id, Number($('set-ram').value)));
    if (!updated) return;
    await reloadServers();
    render();
    $('settings-saved').textContent = isActive(server) ? 'Guardado. Se aplica cuando lo reinicies.' : 'Guardado.';
    return;
  }
  const patch = {
    name: $('set-name').value,
    ramMb: Number($('set-ram').value),
    onlineMode: !$('set-offline').checked,
  };
  const updated = await run(() => sharedCall(server, 'servers:update', server.id, patch));
  if (!updated) return;
  await reloadServers();
  render();
  $('settings-saved').textContent = isActive(server) ? 'Guardado. Se aplica cuando lo reinicies.' : 'Guardado.';
}

async function saveAutomation() {
  const server = selected();
  if (!server) return;
  const updated = await run(() =>
    sharedCall(server, 'servers:setAutomation', server.id, {
      autoRestart: $('auto-restart').checked,
      restartEveryHours: Number($('auto-every').value),
      idleStopMinutes: Number($('auto-idle').value),
      discordWebhook: $('discord-url').value,
    }),
  );
  if (!updated) return;
  await reloadServers();
  $('automation-saved').textContent = 'Guardado.';
}

// Con quién está conectado el grupo y cuánto le falta a cada uno.
function renderShareLive(server) {
  const p = $('share-live');
  const live = server.shared && server.shared.p2p && state.p2p && state.p2p.groups[server.shared.sharedId];
  p.hidden = !live;
  if (!live) return;
  if (live.need) p.textContent = `Bajando lo último: ${live.percent}%`;
  else if (!live.devices.length) p.textContent = 'Nadie más del grupo tiene Bloque abierto ahora.';
  else p.textContent = `Conectados: ${live.devices.map((d) => `${shortName(d.name)} ${d.percent >= 100 ? '(al día)' : `(${d.percent}%)`}${d.relay ? ' por intermediario' : ''}`).join(', ')}`;
}

async function moveToDirect() {
  const server = selected();
  if (!server) return;
  const ok = await confirmDialog({ title: 'Sacar Drive', text: 'Bloque copia el grupo a su propia carpeta y desde ahora lo pasa directo entre las compus. La carpeta de antes queda como está, por si la querés borrar después. Tus amigos se suman con un código nuevo.', okLabel: 'Pasar a directo', tone: 'green' });
  if (!ok) return;
  const result = await withBusy('Pasando a directo…', () => api.call('shared:shareDirect', server.id, {}));
  if (!result) return;
  await reloadServers();
  state.shared = (await run(() => api.call('shared:statuses'))) || state.shared;
  fillSettings(selected());
  render();
  openInvite();
}

async function shareServer() {
  const server = selected();
  if (!server) return;
  if (isActive(server)) {
    toast('Apagá el server antes de compartirlo.', true);
    return;
  }
  const includeTunnel = $('share-tunnel').checked;
  busy('Preparando el server para compartir…');
  const result = await run(() => api.call('shared:shareDirect', server.id, { includeTunnel }));
  busy(null);
  if (!result) return;
  await reloadServers();
  state.shared = (await run(() => api.call('shared:statuses'))) || state.shared;
  fillSettings(selected());
  render();
  openInvite();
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

function bindTabEvents() {
  // Jugadores
  $('wl-toggle').addEventListener('change', (event) => changePeople('players:setWhitelist', event.target.checked));
  $('wl-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('wl-name');
    const name = input.value.trim();
    if (!name) return;
    if (await changePeople('players:add', name)) input.value = '';
  });
  $('skins-install').addEventListener('click', installSkins);
  $('bedrock-install').addEventListener('click', installBedrock);
  $('stats-refresh').addEventListener('click', loadStats);
  $('health-toggle').addEventListener('change', async (event) => {
    const on = event.target.checked;
    if (await setFlags({ showHealth: on })) {
      const server = selected();
      toast(on ? (isActive(server) ? 'Listo: ya se ve la vida.' : 'Listo: se activa cuando prendas el server.') : 'Vida oculta.');
    }
    renderPeople();
  });

  // Mundo
  $('w-view').addEventListener('input', () => {
    $('w-view-value').textContent = $('w-view').value;
  });
  $('w-sim').addEventListener('input', () => {
    $('w-sim-value').textContent = $('w-sim').value;
  });
  $('world-save').addEventListener('click', saveWorld);
  $('world-new-toggle').addEventListener('click', () => {
    $('world-new-form').hidden = !$('world-new-form').hidden;
    if (!$('world-new-form').hidden) $('world-new-name').focus();
  });
  $('world-new-form').addEventListener('submit', createWorld);
  $('import-folder').addEventListener('click', () => importWorld({ source: 'folder' }));
  $('import-zip').addEventListener('click', () => importWorld({ source: 'zip' }));
  $('export-saves').addEventListener('click', () => exportWorld(true));
  $('export-zip').addEventListener('click', () => exportWorld(false));
  $('pregen-start').addEventListener('click', startPregen);
  $('pregen-pause').addEventListener('click', () => run(() => api.call('pregen:pause')));
  $('pregen-continue').addEventListener('click', () => run(() => api.call('pregen:continue')));
  $('map-install').addEventListener('click', installMap);
  $('map-open').addEventListener('click', openMap);
  $('map-close').addEventListener('click', () => {
    $('map-frame').src = 'about:blank';
    closeModal('modal-map');
  });
  $('version-snapshots').addEventListener('change', fillVersionSelect);
  $('version-check').addEventListener('click', checkVersion);
  $('type-change').addEventListener('click', changeType);
  $('mods-vanilla-change').addEventListener('click', () => {
    showTab('world');
    fillTypeSelect();
    const card = $('type-card');
    card.scrollIntoView({ block: 'center', behavior: state.settings.reduceMotion ? 'auto' : 'smooth' });
    $('type-select').value = 'fabric';
    $('type-select').focus({ preventScroll: true });
  });

  // Mods
  segmented($('mods-kinds'), 'kind', (kind) => {
    mods = { kind, installed: [], results: [], query: null, busy: false, searched: false };
    $('mods-add-result').hidden = true;
    $('mods-query').value = '';
    loadMods();
  });
  $('mods-search').addEventListener('submit', (event) => {
    event.preventDefault();
    searchMods($('mods-query').value.trim());
  });
  $('mods-folder').addEventListener('click', () => {
    const server = selected();
    if (server) run(() => api.call('servers:openFolder', server.id, isPaper(server) ? 'plugins' : 'mods'));
  });
  $('mods-update-all').addEventListener('click', updateAllMods);
  $('mods-add-file').addEventListener('click', () => addLocalMods());
  // Arrastrar archivos a la pestaña de mods.
  const modsTab = $('tab-mods');
  let dragDepth = 0;
  const hasFiles = (event) => [...(event.dataTransfer ? event.dataTransfer.types : [])].includes('Files');
  const canDrop = () => isAdmin() && mods.kind !== 'resourcepack' && !(mods.kind === 'addon' && selected() && selected().type === 'vanilla');
  modsTab.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth++;
    $('mods-drop').hidden = !canDrop();
  });
  modsTab.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = canDrop() ? 'copy' : 'none';
  });
  modsTab.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('mods-drop').hidden = true;
  });
  modsTab.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    $('mods-drop').hidden = true;
    if (!isAdmin()) return;
    if (!canDrop()) return toast('Los packs de texturas se eligen desde la búsqueda.', true);
    const paths = [...event.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    if (paths.length) addLocalMods(paths);
  });
  // Soltar un archivo fuera de la pestaña no hace nada (en vez de intentar abrirlo).
  document.addEventListener('dragover', (event) => event.preventDefault());
  document.addEventListener('drop', (event) => event.preventDefault());
  $('rp-required').addEventListener('change', async (event) => {
    const server = selected();
    if (!server || !server.resourcePack) return;
    const result = await run(() => sharedCall(server, 'resourcepack:change', server.id, { required: event.target.checked }));
    if (result) toast(texturesWhen(result));
    await reloadServers();
    renderMods();
  });

  // Rendimiento
  $('lag-find').addEventListener('click', findLag);
  $('optimize').addEventListener('click', optimizeServer);

  // Historial
  $('backup-auto').addEventListener('change', (event) => setFlags({ autoBackup: event.target.checked }));
  $('backup-now').addEventListener('click', createBackup);
  $('backup-folder').addEventListener('click', () => run(() => api.call('backups:open', state.selectedId)));
  $('activity-refresh').addEventListener('click', loadActivity);

  // Ajustes
  $('save-settings').addEventListener('click', saveSettings);
  $('save-automation').addEventListener('click', saveAutomation);
  $('discord-test').addEventListener('click', async () => {
    await saveAutomation();
    if (await run(async () => (await api.call('servers:testDiscord', state.selectedId), true))) toast('Mensaje de prueba enviado a Discord.');
  });
  $('share-server').addEventListener('click', shareServer);
  $('share-invite').addEventListener('click', openInvite);
  $('open-folder').addEventListener('click', () => run(() => api.call('servers:openFolder', state.selectedId)));
  $('delete-server').addEventListener('click', deleteServer);
  $('unlink-tunnel').addEventListener('click', unlinkTunnel);
  $('share-direct').addEventListener('click', moveToDirect);
}
