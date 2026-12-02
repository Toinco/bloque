// Pantallas nuevas de Bloque 0.4: Grupo (votación, agenda, fiesta, fotos,
// compus, bienvenida, moderación), perfil de cada amigo, filtro del chat,
// semillas, prueba de Java, salud, nube, bot de Discord, celular, red y modo prueba.

const extra = {
  tailscale: null,
  mcUpdate: null,
  party: null,
  partyEvents: null,
  discord: {},
  network: [],
  profile: null,
  seed: null,
  prune: null,
  javatune: null,
};

const PLUGIN_TYPES = ['paper', 'purpur', 'folia'];

// ---------- Vista del server ----------

function renderServerExtras(server, { running }) {
  // Copia de prueba
  const testBanner = $('test-banner');
  testBanner.hidden = !server.testOf;
  if (server.testOf) {
    const real = state.servers.find((s) => s.id === server.testOf);
    $('test-text').textContent = real ? `Copia de prueba de "${real.name}". Probá lo que quieras; si anda bien, pasalo al real.` : 'Copia de prueba (el server original ya no está).';
    $('test-apply').disabled = !real || isActive(server) || isActive(real);
  }
  // Tailscale como alternativa
  const ts = extra.tailscale;
  const showTs = Boolean(ts && ts.running && ts.ip && running && state.tunnel.mode !== 'tailscale');
  $('tailscale-row').hidden = !showTs;
  if (showTs) $('tailscale-text').textContent = `${ts.ip}:${server.port || 25565}`;
  // Filtro del chat
  renderFilterBar(server);
  // Versión nueva de Minecraft
  renderMcUpdate();
}

function renderMcUpdate() {
  const u = extra.mcUpdate;
  const card = $('mc-update-card');
  const relevant = u && u.servers && u.servers.length;
  card.hidden = !relevant;
  if (!relevant) return;
  $('mc-update-version').textContent = u.version;
  const ready = u.servers.filter((s) => s.typeReady && s.ready === s.addons).length;
  $('mc-update-text').textContent = ready === u.servers.length ? 'Tus servers ya pueden pasarse.' : `${ready} de ${u.servers.length} servers listos para pasarse.`;
}

function openMcUpdate() {
  const u = extra.mcUpdate;
  if (!u) return;
  const findings = u.servers.map((s) => {
    const ok = s.typeReady && s.ready === s.addons;
    return {
      level: ok ? 'ok' : s.typeReady ? 'warn' : 'info',
      title: `${s.name} (${s.from})`,
      text: !s.typeReady
        ? `${typeLabel(s.type)} todavía no tiene la ${u.version}. Bloque vuelve a fijarse solo.`
        : s.addons
          ? `${s.ready} de ${s.addons} mods o plugins ya tienen versión.${s.missing.length ? ` Faltan: ${s.missing.slice(0, 6).join(', ')}${s.missing.length > 6 ? '…' : ''}.` : ''}`
          : 'Listo para pasarse (en Mundo → Versión de Minecraft).',
      fix: ok || s.typeReady ? { kind: 'go', id: s.id, label: 'Ir al server' } : null,
    };
  });
  showFindings(`Minecraft ${u.version}`, findings, (fix) => {
    closeModal('modal-findings');
    selectServer(fix.id).then(() => showTab('world'));
  });
}

// Ventana genérica con resultados.
function showFindings(title, findings, onFix, extraButtons = []) {
  $('findings-title').textContent = title;
  renderFindings($('findings-body'), findings, onFix || (() => {}));
  const actions = $('findings-actions');
  actions.replaceChildren(...extraButtons, button('Listo', 'mc-btn mc-stone', () => closeModal('modal-findings')));
  openModal('modal-findings');
}

// ---------- Filtro del chat ----------

function renderFilterBar(server) {
  const cfg = server.chatFilter || {};
  const plugin = PLUGIN_TYPES.includes(server.type);
  $('filter-toggle').checked = Boolean(cfg.on);
  $('filter-title').textContent = cfg.on ? 'Filtro de palabras: prendido' : 'Filtro de palabras: apagado (chat libre)';
  $('filter-sub').textContent = cfg.on
    ? plugin
      ? 'Los insultos se tapan con asteriscos en el juego, en la app y en Discord.'
      : `En ${typeLabel(server.type)} no se puede tapar lo que se escribe en el juego: Bloque ${cfg.action === 'echar' ? 'echa' : cfg.action === 'nada' ? 'no hace nada con' : 'le avisa'} al que escribe una mala palabra. En la app y en Discord sí se tapa.`
    : 'Cada uno puede escribir lo que quiera. Prendelo para tapar insultos y groserías.';
  $('filter-toggle').disabled = isNetwork(server) || hostedElsewhere(server);
}

async function setFilter(patch) {
  const server = selected();
  if (!server) return;
  const result = await run(() => sharedCall(server, 'chatfilter:set', server.id, patch));
  if (!result) return renderFilterBar(server);
  await reloadServers();
  renderFilterBar(selected());
  if (result.needsRestart) toast('Filtro guardado. Reiniciá el server para que se active adentro del juego.');
  else if (patch.on !== undefined) toast(patch.on ? 'Filtro prendido.' : 'Filtro apagado: chat libre.');
}

function openFilterEditor() {
  const server = selected();
  const cfg = (server && server.chatFilter) || {};
  $('filter-extra').value = (cfg.extra || []).join('\n');
  $('filter-allow').value = (cfg.allow || []).join('\n');
  $('filter-action').value = cfg.action || 'avisar';
  $('filter-action-row').hidden = PLUGIN_TYPES.includes(server.type);
  openModal('modal-filter');
}

// ---------- Mods: revisar antes de prender ----------

async function checkModsBeforeStart(server) {
  if (!['fabric', 'forge', 'neoforge', 'paper', 'purpur', 'folia'].includes(server.type)) return true;
  const result = await api.call('mods:check', server.id).catch(() => null);
  const bad = result ? result.problems.filter((p) => p.level === 'bad') : [];
  if (!bad.length) return true;
  return new Promise((resolve) => {
    const startAnyway = button('Prender igual', 'btn', () => {
      closeModal('modal-findings');
      resolve(true);
    });
    const cancel = button('No prender', 'btn btn-ghost', () => {
      closeModal('modal-findings');
      resolve(false);
    });
    showFindings('Antes de prender: hay problemas con los mods', result.problems, (fix) => applyModFix(server, fix, () => resolve(false)), [cancel, startAnyway]);
    // "Listo" (el último botón) cuenta como no prender.
    $('findings-actions').lastElementChild.onclick = () => {
      closeModal('modal-findings');
      resolve(false);
    };
  });
}

async function applyModFix(server, fix, done) {
  if (fix.kind === 'search') {
    closeModal('modal-findings');
    if (done) done();
    showTab('mods');
    $('mods-query').value = fix.query;
    searchMods(fix.query);
    return;
  }
  if (fix.kind === 'disable') {
    const ok = await run(async () => (await sharedCall(server, 'mods:fix', server.id, fix), true));
    if (ok) {
      toast(`${fix.file} desactivado (está en la carpeta de desactivados, no se borró).`);
      closeModal('modal-findings');
      if (done) done();
      if (currentTab() === 'mods') loadMods();
    }
  }
}

async function runModCheck() {
  const server = selected();
  if (!server) return;
  const box = $('mods-check-results');
  box.replaceChildren(el('p', 'muted small', 'Leyendo cada mod…'));
  const result = await run(() => api.call('mods:check', server.id));
  if (!result) return box.replaceChildren();
  const findings = result.problems.length ? result.problems : [{ level: 'ok', title: `Revisé ${result.count} archivos`, text: 'No encontré dependencias faltantes, duplicados ni mods para otra versión.' }];
  renderFindings(box, findings, (fix) => applyModFix(server, fix));
}

// ---------- Perfiles de mods ----------

async function loadModProfiles() {
  const server = selected();
  const row = $('modprofiles-row');
  const show = server && mods.kind === 'addon' && server.type !== 'vanilla' && !isNetwork(server);
  row.hidden = !show;
  if (!show) return;
  const data = await run(() => api.call('mods:all', server.id));
  if (!data || state.selectedId !== server.id) return;
  mods.disabled = data.disabled;
  const select = $('modprofile-select');
  const names = Object.keys(data.profiles || {});
  select.replaceChildren(new Option(data.current ? '(personalizado)' : 'Todos los activos de ahora', ''), ...names.map((n) => new Option(n, n)));
  select.value = data.current || '';
  $('modprofile-delete').hidden = !data.current;
  select.disabled = isActive(server) || !names.length;
  renderMods();
}

// ---------- Grupo ----------

async function loadGroup() {
  const server = selected();
  if (!server) return;
  const [overview] = await Promise.all([run(() => api.call('group:overview', server.id)), loadPhotos()]);
  if (state.selectedId !== server.id) return;
  renderVotes(overview && overview.votes);
  renderAgenda(overview ? overview.agenda : []);
  renderComputers(server, overview ? overview.computers : [], overview && overview.shared);
  renderParty();
  fillWelcome(server);
  loadModLog();
}

function renderVotes(v) {
  $('vote-date').textContent = 'Votos de hoy';
  const list = $('vote-slots');
  $('vote-clear').hidden = !(v && v.myVote);
  if (!v || !v.slots.length) {
    list.replaceChildren(emptyRow('Nadie votó todavía. Elegí a qué hora querés jugar.'));
    return;
  }
  list.replaceChildren(
    ...v.slots.map((slot) => {
      const row = el('div', 'item');
      row.append(el('strong', 'vote-time', slot.time), el('span', 'item-name', `${slot.count} de ${v.group} quieren jugar`), el('span', 'muted small', slot.names.join(', ')));
      const bar = el('span', 'vote-bar');
      const fill = el('span', 'vote-fill');
      fill.style.width = `${Math.min(100, (slot.count / v.group) * 100)}%`;
      bar.append(fill);
      row.append(bar);
      if (v.myVote !== slot.time) row.append(button('Yo también', 'btn btn-ghost', () => vote(slot.time)));
      return row;
    }),
  );
}

async function vote(time) {
  const server = selected();
  const result = await run(() => api.call('group:vote', server.id, time));
  if (result) renderVotes(result);
}

function renderAgenda(events) {
  const list = $('agenda-list');
  if (!events.length) {
    list.replaceChildren(emptyRow('No hay partidas agendadas.'));
    return;
  }
  list.replaceChildren(
    ...events.map((e) => {
      const row = el('div', 'item');
      const when = new Date(e.at).toLocaleString('es', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      row.append(el('strong', 'agenda-when', when), el('span', 'item-name', e.title), el('span', 'muted small', e.by ? `la agendó ${e.by}` : ''));
      if (e.autoStart) row.append(el('span', 'badge', 'Se prende sola'));
      row.append(
        button('Borrar', 'btn btn-ghost', async () => {
          const list2 = await run(() => api.call('group:removeEvent', selected().id, e.id));
          if (list2) renderAgenda(list2);
        }),
      );
      return row;
    }),
  );
}

function renderComputers(server, computers, isShared) {
  $('computers-note').textContent = isShared
    ? 'Las compus de los que tienen este server compartido. Si la tuya anda lenta, pasale el server prendido a otra: los que juegan vuelven a entrar en un minuto con la misma dirección (si compartiste el túnel).'
    : 'Este server es solo de esta compu. Compartilo (en Ajustes) para poder pasarlo a la compu de un amigo.';
  const list = $('computers-list');
  if (!computers.length) {
    list.replaceChildren(emptyRow(isShared ? 'Todavía no hay datos de las compus del grupo.' : 'Solo esta compu.'));
    return;
  }
  const running = isActive(server);
  list.replaceChildren(
    ...computers.map((c) => {
      const row = el('div', 'item');
      row.append(el('span', `dot${c.online ? ' on' : ''}`), el('span', 'item-name', `${shortName(c.name)}${c.me ? ' (esta compu)' : ''}`));
      row.append(el('span', 'muted small', `${gb(c.ramMb)} RAM · ${c.cores} núcleos${c.online ? '' : ` · visto ${timeAgo(c.at)}`}`));
      if (!c.me && c.online && running) row.append(button('Pasarle el server', 'btn', () => handoffTo(server, c)));
      if (!c.me && !c.online && c.mac) row.append(button('Despertar', 'btn btn-ghost', () => wakeComputer(server, c)));
      return row;
    }),
  );
}

async function handoffTo(server, computer) {
  const ok = await confirmDialog({
    title: `Pasarle el server a ${shortName(computer.name)}`,
    text: 'Bloque avisa en el chat, apaga el server en 15 segundos, sube el mundo y la compu de tu amigo lo prende sola. Los que juegan vuelven a entrar en un minuto.',
    okLabel: 'Pasarlo',
    tone: 'green',
  });
  if (!ok) return;
  const result = await run(() => api.call('handoff:request', server.id, computer.id));
  if (result) toast(result.sameAddress ? `Listo: se muda a la compu de ${shortName(result.to)}. La dirección no cambia.` : `Listo: se muda a la compu de ${shortName(result.to)}. Ojo: la dirección va a ser la de su túnel.`);
}

async function wakeComputer(server, computer) {
  const name = await run(() => api.call('wake:computer', server.id, computer.id));
  if (name) toast(`Mandé la señal para despertar la compu de ${shortName(name)}. Funciona si está en tu misma red y tiene "Wake-on-LAN" activado.`);
}

// La galería y sus grupos ("Ubicaciones copadas"). `picking` son las fotos
// tildadas con "Elegir varias"; `saving`, las de la ventana de guardar.
const PHOTO_PAGE = 60;
const PRIVATE_GROUP = 'privadas';
const gallery = { serverId: null, data: null, group: null, limit: PHOTO_PAGE, picking: null, saving: [], editing: null };

async function loadPhotos() {
  const server = selected();
  if (!server) return;
  if (gallery.serverId !== server.id) {
    Object.assign(gallery, { serverId: server.id, data: null, group: null, limit: PHOTO_PAGE, picking: null, saving: [] });
    renderPhotos();
  }
  const asked = { group: gallery.group, limit: gallery.limit };
  const data = await run(() => api.call('group:photos', server.id, asked));
  // Mientras cargaba se cambió de server o de grupo: ya no sirve.
  if (!data || state.selectedId !== server.id || asked.group !== gallery.group || asked.limit !== gallery.limit) return;
  gallery.data = data;
  gallery.group = data.group; // null si otro lo borró
  renderPhotos();
}

function showPhotoGroup(id) {
  gallery.group = id;
  gallery.limit = PHOTO_PAGE;
  if (gallery.picking) gallery.picking = new Set();
  return loadPhotos();
}

function photoGroupName(id) {
  const group = gallery.data && gallery.data.groups.find((g) => g.id === id);
  return group ? group.name : '';
}

function renderPhotos() {
  const { data, group, picking } = gallery;
  const grid = $('photos-grid');
  const tab = (id, label, count) => {
    const b = button(`${label} (${count})`, id === group ? 'active' : '', () => showPhotoGroup(id));
    b.setAttribute('aria-pressed', String(id === group));
    return b;
  };
  $('photo-groups').replaceChildren(
    tab(null, 'Todas', data ? data.total : 0),
    ...(data && data.privateCount ? [tab(PRIVATE_GROUP, '🔒 Privadas', data.privateCount)] : []),
    ...(data ? data.groups.map((g) => tab(g.id, g.name, g.count)) : []),
  );
  const realGroup = group && group !== PRIVATE_GROUP;
  $('photo-group-tools').hidden = !realGroup;
  $('photos-more').hidden = !data || data.shown <= data.photos.length;
  $('photos-pick').hidden = Boolean(picking) || !data || !data.photos.length;
  $('photo-pick-bar').hidden = !picking;
  $('photo-pick-out').hidden = !realGroup;
  renderPickCount();
  if (!data) {
    grid.replaceChildren();
    return;
  }
  if (!data.photos.length) {
    grid.replaceChildren(emptyRow(group ? 'Este grupo está vacío. Andá a "Todas" y guardá fotos acá con el botón + de cada una.' : 'Todavía no hay fotos. Sacá una en el juego con F2.'));
    return;
  }
  grid.replaceChildren(...data.photos.map(photoCard));
}

function photoCard(p) {
  const card = el('div', 'photo');
  const open = el('button', 'photo-open');
  open.type = 'button';
  open.title = `${p.by ? `${shortName(p.by)} · ` : ''}${dateTime(p.at)}`;
  if (p.thumb) open.append(img(p.thumb, 'photo-img'));
  const who = p.private ? '🔒 Solo vos ·' : p.by ? shortName(p.by) : '';
  open.append(el('span', 'photo-meta', `${who} ${timeAgo(p.at)}`.trim()));
  card.append(open);
  card.classList.toggle('private', p.private);
  const { picking } = gallery;
  if (picking) {
    const paint = () => {
      card.classList.toggle('picked', picking.has(p.name));
      open.setAttribute('aria-pressed', String(picking.has(p.name)));
    };
    paint();
    open.addEventListener('click', () => {
      if (!picking.delete(p.name)) picking.add(p.name);
      paint();
      renderPickCount();
    });
    return card;
  }
  open.addEventListener('click', () => run(() => api.call('group:openPhoto', selected().id, p.name)));
  if (p.mine) {
    const lock = button(p.private ? '🔒' : '🔓', 'photo-lock', () => setPrivate([p.name], !p.private, lock));
    lock.title = p.private ? 'Es privada: la ves solo vos. Tocá para mostrarla a todos' : 'La ven todos. Tocá para hacerla privada';
    lock.setAttribute('aria-label', lock.title);
    card.append(lock);
  }
  if (p.private) return card;
  const saved = p.groups.map(photoGroupName).join(', ');
  const save = button(p.groups.length ? '✓' : '+', `photo-save${p.groups.length ? ' saved' : ''}`, () => openPhotoSave([p.name]));
  save.title = saved ? `Guardada en: ${saved}` : 'Guardar en un grupo';
  save.setAttribute('aria-label', save.title);
  card.append(save);
  return card;
}

async function setPrivate(names, on, trigger) {
  const { serverId } = gallery;
  const one = names.length === 1;
  if (!on) {
    const ok = await confirmDialog({ title: one ? '¿Mostrar la foto a todos?' : '¿Mostrar las fotos a todos?', text: `${one ? 'La' : 'Las'} van a ver todos los del grupo.`, okLabel: 'Mostrar a todos' });
    if (!ok) return;
  }
  if (trigger) trigger.disabled = true;
  const count = await run(() => api.call('group:setPhotosPrivate', serverId, names, on));
  if (trigger) trigger.disabled = false;
  if (!count) return;
  if (gallery.picking) gallery.picking = null;
  await loadPhotos();
  if (on) toast(count === 1 ? 'Foto privada: ahora la ves solo vos, en esta compu.' : `${count} fotos privadas: ahora las ves solo vos, en esta compu.`);
  else toast(count === 1 ? 'Ahora la ven todos.' : 'Ahora las ven todos.');
}

// Las elegidas que son mías y todavía ven todos.
function pickedPublicMine() {
  if (!gallery.picking || !gallery.data) return [];
  return gallery.data.photos.filter((p) => gallery.picking.has(p.name) && p.mine && !p.private).map((p) => p.name);
}

function renderPickCount() {
  const count = gallery.picking ? gallery.picking.size : 0;
  $('photo-pick-count').textContent = !count ? 'Tocá las fotos que quieras' : count === 1 ? '1 foto elegida' : `${count} fotos elegidas`;
  $('photo-pick-save').disabled = !count;
  $('photo-pick-out').disabled = !count;
  // Solo si todas las elegidas son mías.
  $('photo-pick-private').disabled = !count || pickedPublicMine().length !== count;
}

function setPicking(on) {
  gallery.picking = on ? new Set() : null;
  renderPhotos();
}

function openPhotoSave(names) {
  gallery.saving = names;
  $('photo-save-title').textContent = names.length === 1 ? 'Guardar foto en…' : `Guardar ${names.length} fotos en…`;
  $('photo-save-name').value = '';
  renderPhotoSave();
  openModal('modal-photo-save');
}

function renderPhotoSave() {
  const { data, saving } = gallery;
  const photos = data.photos.filter((p) => saving.includes(p.name));
  $('photo-save-list').replaceChildren(
    ...(data.groups.length
      ? data.groups.map((g) => {
          const row = el('label', 'check-row');
          const box = el('input');
          box.type = 'checkbox';
          const inside = photos.filter((p) => p.groups.includes(g.id)).length;
          box.checked = inside > 0 && inside === photos.length;
          box.indeterminate = inside > 0 && inside < photos.length;
          box.addEventListener('change', async () => {
            box.disabled = true;
            const ok = await putInGroup(g.id, saving, box.checked);
            box.disabled = false;
            if (ok === undefined) renderPhotoSave();
          });
          row.append(box, el('span', '', g.name));
          return row;
        })
      : [el('p', 'muted small', 'Todavía no hay grupos. Creá el primero acá abajo.')]),
  );
}

async function putInGroup(groupId, names, on) {
  const ok = await run(() => api.call('photoGroups:set', gallery.serverId, groupId, names, on));
  if (ok === undefined) return undefined;
  // La lista abierta queda al día sin esperar a que se recargue la galería.
  for (const p of gallery.data.photos) {
    if (names.includes(p.name)) p.groups = on ? [...new Set([...p.groups, groupId])] : p.groups.filter((id) => id !== groupId);
  }
  return ok;
}

async function createInSave(event) {
  event.preventDefault();
  const submit = event.submitter || $('photo-save-form').querySelector('button');
  submit.disabled = true;
  const created = await run(() => api.call('photoGroups:create', gallery.serverId, $('photo-save-name').value));
  if (created) {
    gallery.data.groups.push({ ...created, count: 0 });
    $('photo-save-name').value = '';
    await putInGroup(created.id, gallery.saving, true);
    renderPhotoSave();
  }
  submit.disabled = false;
}

// Crear un grupo vacío o cambiarle el nombre al que se está viendo.
function openPhotoGroup(id) {
  gallery.editing = id;
  $('photo-group-title').textContent = id ? 'Cambiar nombre' : 'Nuevo grupo de fotos';
  $('photo-group-ok').textContent = id ? 'Guardar' : 'Crear';
  $('photo-group-name').value = id ? photoGroupName(id) : '';
  openModal('modal-photo-group');
}

async function savePhotoGroup(event) {
  event.preventDefault();
  const id = gallery.editing;
  const name = $('photo-group-name').value;
  $('photo-group-ok').disabled = true;
  const done = await run(() => (id ? api.call('photoGroups:rename', gallery.serverId, id, name) : api.call('photoGroups:create', gallery.serverId, name)));
  $('photo-group-ok').disabled = false;
  if (!done) return;
  closeModal('modal-photo-group');
  if (!id) setPicking(false);
  await showPhotoGroup(done.id);
}

async function removePhotoGroup() {
  const { group: id, serverId } = gallery;
  const ok = await confirmDialog({ title: `Borrar "${photoGroupName(id)}"`, text: 'Se borra el grupo para todos. Las fotos no se borran: siguen en "Todas".', okLabel: 'Borrar grupo', tone: 'red' });
  if (!ok) return;
  if (await run(() => api.call('photoGroups:remove', serverId, id))) await showPhotoGroup(null);
}

function bindPhotoGroups() {
  $('photos-pick').addEventListener('click', () => setPicking(true));
  $('photo-pick-private').addEventListener('click', (e) => setPrivate(pickedPublicMine(), true, e.currentTarget));
  $('photo-pick-cancel').addEventListener('click', () => setPicking(false));
  $('photo-pick-save').addEventListener('click', () => openPhotoSave([...gallery.picking]));
  $('photo-pick-out').addEventListener('click', async () => {
    const names = [...gallery.picking];
    if ((await putInGroup(gallery.group, names, false)) === undefined) return;
    setPicking(false);
    await loadPhotos();
    toast(names.length === 1 ? 'Foto sacada del grupo.' : `${names.length} fotos sacadas del grupo.`);
  });
  $('photo-group-new').addEventListener('click', () => openPhotoGroup(null));
  $('photo-group-rename').addEventListener('click', () => openPhotoGroup(gallery.group));
  $('photo-group-remove').addEventListener('click', removePhotoGroup);
  $('photo-group-form').addEventListener('submit', savePhotoGroup);
  $('photo-group-cancel').addEventListener('click', () => closeModal('modal-photo-group'));
  $('photo-save-form').addEventListener('submit', createInSave);
  $('photo-save-close').addEventListener('click', () => closeModal('modal-photo-save'));
  $('photos-more').addEventListener('click', () => {
    gallery.limit += PHOTO_PAGE;
    loadPhotos();
  });
  // Se cierre como se cierre (Listo o Escape), la galería se actualiza.
  new MutationObserver(() => {
    if (!$('modal-photo-save').hidden) return;
    gallery.picking = null;
    loadPhotos();
  }).observe($('modal-photo-save'), { attributes: true, attributeFilter: ['hidden'] });
}

async function renderParty() {
  const server = selected();
  if (!extra.partyEvents) extra.partyEvents = (await run(() => api.call('party:events'))) || {};
  if (!extra.party) extra.party = await run(() => api.call('party:state'));
  const p = extra.party;
  const running = isRunningNow(server);
  $('party-status').textContent = p ? `${p.label}: ${p.text}` : running ? `${state.runner.players.length} conectados` : 'Prendé el server para jugar';
  $('party-stop').hidden = !p;
  $('party-grid').replaceChildren(
    ...Object.entries(extra.partyEvents).map(([kind, info]) => {
      const card = el('button', 'type-card party-card');
      card.type = 'button';
      card.append(el('strong', '', info.label), el('span', 'muted small', info.text));
      card.disabled = !running || Boolean(p) || state.runner.players.length < info.minPlayers;
      card.title = state.runner.players.length < info.minPlayers ? `Hacen falta ${info.minPlayers} jugadores conectados.` : '';
      card.addEventListener('click', async () => {
        const result = await run(() => api.call('party:start', server.id, kind));
        if (result) toast(`${info.label}: ¡arrancó!`);
      });
      return card;
    }),
  );
}

function fillWelcome(server) {
  const w = server.welcome || {};
  $('welcome-on').checked = Boolean(w.on);
  $('welcome-message').value = w.message || '';
  $('welcome-rules').value = w.rules || '';
  $('welcome-once').checked = w.rulesOnce !== false;
  $('welcome-saved').textContent = '';
}

const MOD_TEXT = {
  warn: (e) => `${e.by} le avisó a ${e.player}${e.reason ? `: ${e.reason}` : ''}`,
  kick: (e) => `${e.by} echó a ${e.player}`,
  mute: (e) => `${e.by || 'Un admin'} silenció a ${e.player} por ${e.minutes} min`,
  unmute: (e) => `Se le sacó el silencio a ${e.player}`,
  ban: (e) => `${e.by || 'Un admin'} baneó a ${e.player} por ${e.minutes >= 1440 ? `${Math.round(e.minutes / 1440)} día(s)` : `${e.minutes} min`}`,
  unban: (e) => `Se le sacó el baneo a ${e.player}`,
  filter: (e) => `El filtro tapó un mensaje de ${e.player}`,
  'filter-warn': (e) => `Se le avisó a ${e.player} por una mala palabra`,
  'filter-kick': (e) => `Se echó a ${e.player} por una mala palabra`,
};

async function loadModLog() {
  const server = selected();
  const log = await run(() => api.call('mod:log', server.id));
  if (!log || state.selectedId !== server.id) return;
  $('modlog-list').replaceChildren(
    ...(log.length
      ? log.slice(0, 60).map((e) => {
          const row = el('div', 'item');
          row.append(el('span', 'activity-icon', e.type.startsWith('filter') ? '✱' : e.type === 'ban' ? '⛔' : '!'), el('span', 'item-name', (MOD_TEXT[e.type] || (() => e.type))({ ...e, by: e.by || 'Bloque' })));
          if (e.text) row.append(el('span', 'muted small', `"${e.text.slice(0, 60)}"`));
          row.append(el('span', 'muted small', dateTime(e.at)));
          return row;
        })
      : [emptyRow('Todo tranquilo: nadie fue avisado, silenciado ni baneado.')]),
  );
}

// ---------- Perfil de un amigo ----------

async function openProfile(name) {
  const server = selected();
  if (!server) return;
  extra.profile = name;
  $('profile-name').textContent = name;
  $('profile-sub').textContent = 'Cargando…';
  $('profile-stats').replaceChildren();
  $('profile-achievements').replaceChildren();
  $('profile-history').replaceChildren();
  drawSkin(null, name);
  openModal('modal-profile');
  const p = await run(() => api.call('players:profile', server.id, name));
  if (!p || extra.profile !== name) return;
  drawSkin(p.skin, name);
  $('profile-sub').textContent = [p.online ? 'Jugando ahora' : null, p.stats ? `${p.stats.hours.toLocaleString('es', { maximumFractionDigits: 1 })} horas en el server` : 'Todavía sin estadísticas', p.vanillaAdvancements ? `${p.vanillaAdvancements} logros de Minecraft` : null].filter(Boolean).join(' · ');
  const s = p.stats;
  const stat = (label, value) => {
    const box = el('div', 'stat');
    box.append(el('span', 'stat-label', label), el('span', 'stat-value', value));
    return box;
  };
  if (s) {
    $('profile-stats').replaceChildren(
      stat('Horas', s.hours.toLocaleString('es', { maximumFractionDigits: 1 })),
      stat('Muertes', s.deaths.toLocaleString('es')),
      stat('Bichos', s.mobKills.toLocaleString('es')),
      stat('Km', s.km.toLocaleString('es', { maximumFractionDigits: 1 })),
    );
  }
  $('profile-invited').value = p.invitedBy || '';
  $('profile-achievements').replaceChildren(
    ...p.achievements.map((a) => {
      const chip = el('span', `achievement${a.done ? ' done' : ''}`, `${a.done ? '★' : '☆'} ${a.title}`);
      chip.title = a.text;
      return chip;
    }),
  );
  const mod = [];
  if (p.muted) mod.push(`Silenciado hasta ${new Date(p.muted).toLocaleString('es', { dateStyle: 'short', timeStyle: 'short' })}`);
  if (p.banned) mod.push(`Baneado hasta ${new Date(p.banned.until).toLocaleString('es', { dateStyle: 'short', timeStyle: 'short' })}`);
  if (!p.pluginReady) mod.push(`Silenciar necesita Paper, Purpur o Folia.`);
  $('profile-mod-state').textContent = mod.join(' · ');
  $('mod-mute').textContent = p.muted ? 'Sacar silencio' : 'Silenciar';
  $('mod-ban').textContent = p.banned ? 'Sacar baneo' : 'Banear por ese tiempo';
  $('mod-mute').disabled = !p.pluginReady && !p.muted;
  $('mod-warn').disabled = !p.online;
  $('mod-kick').disabled = !p.online;
  $('mod-mute').dataset.on = p.muted ? '1' : '';
  $('mod-ban').dataset.on = p.banned ? '1' : '';
  $('profile-history').replaceChildren(...p.history.map((e) => el('div', 'item', `${(MOD_TEXT[e.type] || (() => e.type))({ ...e, by: e.by || 'Bloque' })} · ${dateTime(e.at)}`)));
}

// Dibuja la cara (y el sombrero) de la skin, o la cara generada si no hay skin.
function drawSkin(dataUrl, name) {
  const canvas = $('profile-skin');
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, 8, 8);
  const image = new Image();
  image.onload = () => {
    ctx.clearRect(0, 0, 8, 8);
    if (dataUrl) {
      ctx.drawImage(image, 8, 8, 8, 8, 0, 0, 8, 8);
      ctx.drawImage(image, 40, 8, 8, 8, 0, 0, 8, 8);
    } else ctx.drawImage(image, 0, 0, 8, 8);
  };
  image.src = dataUrl || face(name);
}

async function moderate(action) {
  const server = selected();
  const name = extra.profile;
  const minutes = Number($('mod-minutes').value);
  const label = $('mod-minutes').selectedOptions[0].textContent;
  if (action === 'warn') {
    const ok = await run(async () => (await sharedCall(server, 'mod:warn', server.id, name, ''), true));
    if (ok) toast(`Le avisé a ${name}.`);
  }
  if (action === 'kick') {
    if (!(await confirmDialog({ title: `¿Echar a ${name}?`, text: 'Lo saca del server. Puede volver a entrar.', okLabel: 'Echar' }))) return;
    if (await run(async () => (await api.call('mod:kick', server.id, name, ''), true))) toast(`Echaste a ${name}.`);
  }
  if (action === 'mute') {
    if ($('mod-mute').dataset.on) await run(() => sharedCall(server, 'mod:unmute', server.id, name));
    else {
      const result = await run(() => sharedCall(server, 'mod:mute', server.id, name, minutes, ''));
      if (result) toast(result.needsRestart ? `${name} queda silenciado ${label}. Reiniciá el server para activar el plugin.` : `${name} silenciado por ${label}.`);
    }
  }
  if (action === 'ban') {
    if ($('mod-ban').dataset.on) await run(() => sharedCall(server, 'mod:unban', server.id, name));
    else {
      if (!(await confirmDialog({ title: `¿Banear a ${name}?`, text: `No va a poder entrar por ${label}. Después Bloque le saca el baneo solo.`, okLabel: 'Banear' }))) return;
      if (await run(() => sharedCall(server, 'mod:ban', server.id, name, minutes, ''))) toast(`${name} baneado por ${label}.`);
    }
  }
  await reloadServers();
  openProfile(name);
}

// ---------- Mundo: semillas, Bedrock, dimensiones, poda ----------

function openSeed() {
  extra.seed = null;
  $('seed-input').value = $('world-new-seed').value;
  $('seed-image').hidden = true;
  $('seed-status').textContent = '';
  $('seed-use').disabled = true;
  openModal('modal-seed');
}

async function previewSeed() {
  const server = selected();
  $('seed-preview').disabled = true;
  $('seed-status').textContent = 'Prendiendo un server de prueba…';
  try {
    const result = await api.call('seeds:preview', server.id, { seed: $('seed-input').value.trim(), levelType: $('seed-type').value });
    if (!result) {
      $('seed-status').textContent = 'Cancelado.';
      return;
    }
    extra.seed = result;
    $('seed-image').src = result.image;
    $('seed-image').hidden = false;
    $('seed-input').value = result.seed;
    $('seed-status').textContent = `Semilla ${result.seed}. El centro de la imagen es X 0, Z 0; el spawn queda cerca de X ${result.spawn.x}, Z ${result.spawn.z}.`;
    $('seed-use').disabled = false;
  } catch (err) {
    $('seed-status').textContent = err.message;
  } finally {
    $('seed-preview').disabled = false;
  }
}

async function bedrockImport() {
  const server = selected();
  const asNew = $('import-as-new').checked;
  if (!asNew && !(await confirmDialog({ title: 'Reemplazar el mundo', text: 'El mundo del server se reemplaza por el de Bedrock (convertido con Chunker). Antes, Bloque guarda un backup del actual.', okLabel: 'Reemplazar' }))) return;
  const result = await withBusy('Convirtiendo el mundo de Bedrock…', () => api.call('bedrock:importWorld', server.id, { asNew }));
  if (!result) return;
  toast(`Listo: el server usa "${result.name}". Prendelo para jugar.`);
  loadWorld();
}

async function bedrockExport() {
  const server = selected();
  const result = await withBusy('Convirtiendo el mundo para Bedrock…', () => api.call('bedrock:exportWorld', server.id));
  if (result) toast('Listo. Abrí el .mcworld en el celular, la consola o Windows y se importa solo en Minecraft Bedrock.');
}

async function resetDimension(dim) {
  const server = selected();
  const label = dim === 'end' ? 'el End' : 'el Nether';
  const ok = await confirmDialog({
    title: `¿Reiniciar ${label}?`,
    text: `Se borra ${label} y la próxima vez que alguien entre se genera uno nuevo${dim === 'end' ? ', con el dragón otra vez' : ''}. Lo que haya construido ahí se pierde (queda en el backup que se hace antes). El mundo normal no se toca.`,
    okLabel: 'Reiniciar',
  });
  if (!ok) return;
  const result = await withBusy(`Reiniciando ${label}…`, () => sharedCall(server, 'world:resetDimension', server.id, dim));
  if (result) toast(`${label[0].toUpperCase()}${label.slice(1)} se va a generar de nuevo (se liberaron ${formatSize(result.removed)}).`);
}

async function pruneScan() {
  const server = selected();
  $('prune-status').textContent = 'Mirando el mundo…';
  $('prune-run').hidden = true;
  const result = await run(() => api.call('world:pruneScan', server.id, {}));
  if (!result) return ($('prune-status').textContent = '');
  extra.prune = result;
  $('prune-status').textContent = result.chunks ? `${result.chunks.toLocaleString('es')} de ${result.total.toLocaleString('es')} chunks sin visitar · se liberan cerca de ${formatSize(result.bytes)}` : 'No hay chunks para borrar.';
  $('prune-run').hidden = !result.chunks;
}

async function pruneRun() {
  const server = selected();
  const ok = await confirmDialog({ title: '¿Borrar los chunks sin visitar?', text: 'Antes se hace un backup. Si alguien vuelve a esos lugares, el terreno se genera de nuevo (igual que antes, con la misma semilla).', okLabel: 'Borrar' });
  if (!ok) return;
  const result = await withBusy('Achicando el mundo…', () => sharedCall(server, 'world:prune', server.id, {}));
  if (!result) return;
  $('prune-run').hidden = true;
  $('prune-status').textContent = `Listo: se borraron ${result.chunks.toLocaleString('es')} chunks y se liberaron ${formatSize(result.freed)}.`;
}

function renderWorldExtras() {
  const server = selected();
  if (!server) return;
  const active = isActive(server);
  const elsewhere = hostedElsewhere(server);
  for (const id of ['reset-nether', 'reset-end', 'prune-scan', 'prune-run', 'import-bedrock']) $(id).disabled = active || elsewhere;
  $('export-bedrock').disabled = elsewhere;
  $('mapeditor-status').textContent = server.pendingWorld ? 'Hay cambios que se aplican al prender' : '';
}

// ---------- Rendimiento: spark, Java y salud ----------

async function sparkFind() {
  const server = selected();
  const results = $('lag-results');
  results.replaceChildren(el('p', 'muted small', 'Midiendo con spark durante 40 segundos… seguí jugando normal.'));
  $('spark-find').disabled = true;
  try {
    const result = await sharedCall(server, 'spark:profile', server.id, 40);
    if (result.installed) {
      results.replaceChildren();
      await reloadServers();
      toast(result.needsRestart ? 'Instalé spark. Reiniciá el server y tocá de nuevo.' : 'Instalé spark. Prendé el server y tocá de nuevo.');
      return;
    }
    renderFindings(results, result.findings, () => {});
  } catch (err) {
    results.replaceChildren();
    toast(err.message, true);
  } finally {
    $('spark-find').disabled = !isRunningNow(server);
  }
}

async function loadJavaTune() {
  const server = selected();
  const s = await run(() => api.call('javatune:state', server.id));
  if (!s || state.selectedId !== server.id) return;
  extra.javatune = s;
  $('javatune-toggle').hidden = !s.eligible;
  $('javatune-toggle').textContent = s.on ? 'Frenar la prueba' : s.chosen ? 'Probar de nuevo' : 'Empezar la prueba';
  $('javatune-reset').hidden = !s.override;
  const chosen = s.candidates.find((c) => c.key === s.chosen);
  $('javatune-status').textContent = !s.eligible ? 'Esta versión no informa cuánto tarda cada tick' : s.on ? 'Probando…' : chosen ? `Usando: ${chosen.label}` : '';
  $('javatune-list').replaceChildren(
    ...(s.eligible
      ? s.candidates.map((c) => {
          const row = el('div', 'item');
          row.append(el('span', 'item-name', c.label));
          if (c.failed) row.append(el('span', 'badge warn', 'No arrancó'));
          else if (c.mspt !== null) row.append(el('span', 'muted small', `${c.mspt.toFixed(1)} ms por tick${c.players ? ` · ${c.players.toFixed(1)} jugando en promedio` : ''}`));
          if (s.on && !c.failed) {
            const bar = el('span', 'vote-bar');
            const fill = el('span', 'vote-fill');
            fill.style.width = `${Math.round(c.progress * 100)}%`;
            bar.append(fill);
            row.append(bar);
          }
          if (c.key === s.chosen) row.append(el('span', 'badge on', 'Elegida'));
          return row;
        })
      : [emptyRow('Funciona desde Minecraft 1.18 con Paper, Purpur, NeoForge, o Vanilla y Fabric desde la 1.20.3.')]),
  );
}

async function loadHealth() {
  const server = selected();
  const days = await run(() => api.call('health:days', server.id));
  if (!days || state.selectedId !== server.id) return;
  const svg = $('health-chart');
  const W = 600;
  const H = 140;
  const ns = 'http://www.w3.org/2000/svg';
  const node = (tag, attrs, title) => {
    const n = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (title) {
      const t = document.createElementNS(ns, 'title');
      t.textContent = title;
      n.append(t);
    }
    return n;
  };
  const children = [node('line', { x1: 0, x2: W, y1: H - (19 / 20) * H, y2: H - (19 / 20) * H, class: 'grid' })];
  const bw = W / days.length;
  days.forEach((d, i) => {
    const day = new Date(`${d.day}T12:00:00`).toLocaleDateString('es', { day: 'numeric', month: 'short' });
    if (d.tps !== null) {
      const h = (Math.min(20, d.tps) / 20) * (H - 6);
      const tone = d.tps >= 19 ? 'good' : d.tps >= 15 ? 'mid' : 'bad';
      children.push(node('rect', { x: i * bw + 2, y: H - h, width: Math.max(2, bw - 4), height: h, class: `hbar ${tone}` }, `${day}: ${d.tps} TPS promedio${d.tpsMin !== null ? ` (mínimo ${d.tpsMin})` : ''}, ${d.hours} h prendido${d.crashes ? `, ${d.crashes} caída(s)` : ''}`));
    } else if (d.hours) {
      children.push(node('rect', { x: i * bw + 2, y: H - 6, width: Math.max(2, bw - 4), height: 6, class: 'hbar none' }, `${day}: ${d.hours} h prendido (sin datos de TPS)`));
    }
    if (d.crashes) children.push(node('circle', { cx: i * bw + bw / 2, cy: 8, r: 4, class: 'crash-dot' }, `${day}: ${d.crashes} caída(s)`));
  });
  svg.replaceChildren(...children);
  const used = days.filter((d) => d.hours);
  const crashes = days.reduce((a, d) => a + d.crashes, 0);
  const avg = used.filter((d) => d.tps !== null);
  $('health-summary').textContent = used.length
    ? `${used.length} días con el server prendido · ${crashes} caída${crashes === 1 ? '' : 's'}${avg.length ? ` · ${(avg.reduce((a, d) => a + d.tps, 0) / avg.length).toFixed(1)} TPS promedio` : ''}`
    : 'Todavía sin datos: se juntan mientras el server está prendido.';
}

// ---------- Historial: línea de tiempo y nube ----------

async function renderTimeline() {
  const server = selected();
  const items = backupList.filter((b) => b.thumb).slice(0, 24);
  const box = $('timeline');
  box.hidden = !items.length;
  if (!items.length) return;
  box.replaceChildren(
    ...items.reverse().map((b) => {
      const card = el('button', 'timeline-item');
      card.type = 'button';
      const pic = el('img', 'timeline-img');
      pic.alt = '';
      card.append(pic, el('span', 'timeline-date', dateTime(b.createdAt)));
      card.title = 'Ver y restaurar';
      card.addEventListener('click', () => restoreBackup(b));
      api.call('backups:thumb', server.id, b.file).then((data) => {
        if (data) pic.src = data;
      });
      return card;
    }),
  );
  box.scrollLeft = box.scrollWidth;
}

async function loadCloud() {
  const server = selected();
  const info = await run(() => api.call('backups:cloud', server.id));
  if (!info || state.selectedId !== server.id) return;
  $('cloud-set').textContent = info.folder ? 'Cambiar carpeta…' : 'Elegir carpeta de la nube…';
  $('cloud-now').hidden = !info.folder;
  $('cloud-off').hidden = !info.folder;
  $('cloud-status').textContent = info.folder ? `${info.list.length} backups en la nube` : '';
  $('cloud-text').textContent = info.folder
    ? `Se copian a ${info.folder}. Si perdés esta compu, desde otra con la misma carpeta los podés restaurar desde acá.`
    : `Además de en esta compu, Bloque puede copiar los backups a una carpeta de Google Drive, Dropbox, OneDrive o iCloud. Solo copia lo que cambió.${info.suggestions.length ? ` Encontré: ${info.suggestions.map((s) => s.split(/[\\/]/).pop()).join(', ')}.` : ''}`;
  const local = new Set(backupList.map((b) => b.file));
  const onlyCloud = info.list.filter((b) => !local.has(b.file));
  $('cloud-list').replaceChildren(
    ...onlyCloud.slice(0, 20).map((b) => {
      const row = el('div', 'item');
      row.append(el('span', 'item-name', dateTime(b.createdAt)), el('span', 'badge', 'Solo en la nube'), el('span', 'muted small', formatSize(b.size)));
      const r = button('Restaurar', 'btn', async () => {
        if (!(await confirmDialog({ title: '¿Restaurar desde la nube?', text: 'El mundo vuelve a como estaba en ese backup. Antes se guarda el actual.', okLabel: 'Restaurar' }))) return;
        if (await withBusy('Restaurando desde la nube…', () => sharedCall(server, 'backups:cloudRestore', server.id, b.file))) toast('Mundo restaurado.');
      });
      r.disabled = isActive(server);
      row.append(r);
      return row;
    }),
  );
}

// ---------- Ajustes: bot, celular, server dormido, red, modo prueba ----------

async function loadSettingsExtras() {
  const server = selected();
  if (!server) return;
  $('wake-toggle').checked = state.settings.wakeServer === server.id;
  $('wake-toggle').disabled = isNetwork(server);
  $('bot-share-row').hidden = !server.shared;
  $('share-relocate').hidden = !(server.shared && sharedStatus(server) && sharedStatus(server).available === false);
  $('clone-server').disabled = isActive(server) || Boolean(server.shared) || isNetwork(server);
  $('clone-server').title = server.shared ? 'Las copias de prueba se hacen de servers de una sola compu.' : '';
  // ntfy
  const topic = server.ntfyTopic;
  $('ntfy-on').hidden = !topic;
  $('ntfy-setup').hidden = Boolean(topic);
  for (const id of ['ntfy-copy', 'ntfy-test', 'ntfy-off']) $(id).hidden = !topic;
  $('ntfy-topic').textContent = topic || '';
  $('ntfy-control').textContent = topic ? `${topic}-control` : '';
  // Bot
  const bot = await run(() => api.call('discord:botGet', server.id));
  if (bot && state.selectedId === server.id) renderBotState(bot);
  // Red
  $('network-card').hidden = !isNetwork(server);
  if (isNetwork(server)) renderNetworkMembers(server);
}

function renderBotState(bot) {
  extra.discord = bot;
  $('bot-channel').value = bot.channelId || '';
  $('bot-token').value = '';
  $('bot-token').placeholder = bot.configured ? 'Guardado (pegá otro para cambiarlo)' : 'Pegá el token';
  $('bot-save').textContent = bot.configured ? 'Guardar cambios' : 'Conectar bot';
  $('bot-invite').hidden = !bot.configured;
  $('bot-remove').hidden = !bot.configured;
  const labels = { online: '✓ Conectado', connecting: 'Conectando…', error: bot.error || 'Con problemas', off: bot.configured ? 'Se conecta cuando el server está prendido en esta compu (o con "Responder a pedidos para prender")' : '' };
  $('bot-status').textContent = labels[bot.status] || '';
}

async function renderNetworkMembers(server) {
  const candidates = (await run(() => api.call('network:candidates'))) || [];
  const members = new Set(((server.network && server.network.members) || []).map((m) => m.id));
  const def = server.network && server.network.default;
  const live = new Map((extra.network || []).map((p) => [p.id, p]));
  $('network-members').replaceChildren(
    ...(candidates.length
      ? candidates.map((c) => {
          const row = el('label', 'item pickable');
          const box = el('input');
          box.type = 'checkbox';
          box.checked = members.has(c.id);
          box.dataset.id = c.id;
          box.className = 'network-member';
          const radio = el('input');
          radio.type = 'radio';
          radio.name = 'network-default';
          radio.value = c.id;
          radio.checked = def === c.id;
          radio.title = 'Al entrar, se empieza acá';
          row.append(box, img(blockIcon(c.type, c.id), 'pixel avatar'), el('span', 'item-name', c.name), el('span', 'muted small', `${typeLabel(c.type)} ${c.mcVersion}`));
          const p = live.get(c.id);
          if (p) row.append(el('span', `badge ${p.status === 'running' ? 'on' : p.status === 'crashed' ? 'warn' : ''}`, { running: 'Prendido', starting: 'Prendiendo…', crashed: 'Se cayó', stopped: 'Apagado' }[p.status] || p.status));
          const lbl = el('label', 'check-inline');
          lbl.append(radio, document.createTextNode(' Inicio'));
          row.append(lbl);
          return row;
        })
      : [emptyRow('No hay servers que puedan sumarse (tienen que ser Paper, Purpur, Folia o Fabric, de esta compu).')]),
  );
  $('network-save').disabled = isActive(server);
}

async function openNetworkCreate() {
  $('network-name').value = '';
  $('network-error').hidden = true;
  const candidates = (await run(() => api.call('network:candidates'))) || [];
  $('network-candidates').replaceChildren(
    ...(candidates.length
      ? candidates.map((c, i) => {
          const row = el('label', 'item pickable');
          const box = el('input');
          box.type = 'checkbox';
          box.value = c.id;
          box.checked = i < 3;
          row.append(box, img(blockIcon(c.type, c.id), 'pixel avatar'), el('span', 'item-name', c.name), el('span', 'muted small', `${typeLabel(c.type)} ${c.mcVersion}${c.eulaAccepted ? '' : ' · prendelo una vez antes'}`));
          return row;
        })
      : [emptyRow('Primero creá dos o más servers Paper, Purpur o Fabric (por ejemplo un lobby, un survival y un creativo).')]),
  );
  openModal('modal-network');
}

async function submitNetwork(event) {
  event.preventDefault();
  const members = [...$('network-candidates').querySelectorAll('input:checked')].map((b) => b.value);
  if (!members.length) {
    $('network-error').textContent = 'Elegí al menos un server.';
    $('network-error').hidden = false;
    return;
  }
  closeModal('modal-network');
  const meta = await withBusy('Armando la red con Velocity…', () => api.call('network:create', { name: $('network-name').value.trim() || 'Mi red', members, defaultId: members[0], onlineMode: !$('network-offline').checked }));
  if (!meta) return;
  await reloadServers();
  await selectServer(meta.id);
  toast('Red lista. Prendela y tus amigos entran con una sola dirección; adentro usan /server para cambiar.');
}

// ---------- Ajustes de la app ----------

function applyAccessibility(values) {
  document.documentElement.style.setProperty('--font-scale', String(values.fontScale || 1));
  document.documentElement.classList.toggle('high-contrast', Boolean(values.highContrast));
  document.documentElement.classList.toggle('reduce-motion', Boolean(values.reduceMotion));
}

async function fillAppExtras() {
  const s = state.settings;
  setSegment($('font-scale'), 'scale', String(s.fontScale || 1));
  $('app-contrast').checked = Boolean(s.highContrast);
  $('app-motion').checked = Boolean(s.reduceMotion);
  $('app-tutorials').checked = !s.tutorialsOff;
  $('app-remote').checked = Boolean(s.remoteStart);
  $('app-handoff').checked = s.acceptHandoff !== false;
  $('app-photos').checked = s.collectPhotos !== false;
  $('app-instant').checked = s.instantPhotos !== false;
  $('app-awake').checked = s.keepAwake !== false;
  $('app-beta').checked = s.updateChannel === 'beta';
  renderWeb(await run(() => api.call('web:state')));
}

function renderWeb(w) {
  if (!w) return;
  $('web-toggle').checked = w.on;
  $('web-details').hidden = !w.on;
  $('web-info').textContent = w.error ? w.error : w.on ? 'Activo' : 'Apagado';
  $('web-url').textContent = `http://${w.lan || 'tu-ip'}:${w.port}`;
  $('web-pin').textContent = w.pin || '';
  const ts = w.tailscale;
  $('web-tailscale').textContent = ts && ts.running && ts.ip ? `Desde cualquier lado (con Tailscale en el celular): http://${ts.ip}:${w.port}` : '';
}

// ---------- Eventos ----------

function onTabShown(name) {
  const server = selected();
  if (!server) return;
  if (name === 'chat') renderFilterBar(server);
  if (name === 'world') renderWorldExtras();
  if (name === 'mods') loadModProfiles();
  if (name === 'perf') {
    loadJavaTune();
    loadHealth();
    $('spark-find').disabled = !isRunningNow(server);
  }
  if (name === 'backups') loadCloud();
  if (name === 'settings') loadSettingsExtras();
  if (typeof maybeTour === 'function') maybeTour(name);
}

function bindFeatureEvents() {
  // Chat
  $('filter-toggle').addEventListener('change', (e) => setFilter({ on: e.target.checked }));
  $('filter-edit').addEventListener('click', openFilterEditor);
  $('filter-cancel').addEventListener('click', () => closeModal('modal-filter'));
  $('filter-save').addEventListener('click', async () => {
    closeModal('modal-filter');
    await setFilter({ extra: $('filter-extra').value, allow: $('filter-allow').value, action: $('filter-action').value });
  });

  // Jugadores: tocar un nombre abre su perfil.
  $('wl-list').addEventListener('click', (e) => {
    const name = e.target.closest('.player-link');
    if (name) openProfile(name.dataset.name);
  });
  $('profile-close').addEventListener('click', () => closeModal('modal-profile'));
  $('profile-invited-save').addEventListener('click', async () => {
    const server = selected();
    if (await run(() => sharedCall(server, 'players:setInvitedBy', server.id, extra.profile, $('profile-invited').value))) toast('Guardado.');
  });
  $('mod-warn').addEventListener('click', () => moderate('warn'));
  $('mod-kick').addEventListener('click', () => moderate('kick'));
  $('mod-mute').addEventListener('click', () => moderate('mute'));
  $('mod-ban').addEventListener('click', () => moderate('ban'));

  // Grupo
  $('vote-form').addEventListener('submit', (e) => {
    e.preventDefault();
    vote($('vote-time').value);
  });
  $('vote-clear').addEventListener('click', async () => {
    const result = await run(() => api.call('group:unvote', selected().id));
    if (result) renderVotes(result);
  });
  $('agenda-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const at = $('agenda-at').value;
    if (!at) return toast('Elegí el día y la hora.', true);
    const list = await run(() => api.call('group:addEvent', selected().id, { at: new Date(at).toISOString(), title: $('agenda-title').value, autoStart: $('agenda-auto').checked }));
    if (list) {
      $('agenda-title').value = '';
      renderAgenda(list);
      toast('Partida agendada.');
    }
  });
  $('party-stop').addEventListener('click', () => run(() => api.call('party:stop')));
  bindPhotoGroups();
  $('photos-folder').addEventListener('click', () => run(() => api.call('group:photosFolder', selected().id)));
  $('welcome-save').addEventListener('click', async () => {
    const server = selected();
    const ok = await run(() => sharedCall(server, 'welcome:set', server.id, { on: $('welcome-on').checked, message: $('welcome-message').value, rules: $('welcome-rules').value, rulesOnce: $('welcome-once').checked }));
    if (ok) {
      await reloadServers();
      $('welcome-saved').textContent = '✓ Guardado';
    }
  });
  $('modlog-refresh').addEventListener('click', loadModLog);

  // Mundo
  $('seed-open').addEventListener('click', openSeed);
  $('seed-random').addEventListener('click', async () => {
    $('seed-input').value = (await run(() => api.call('seeds:random'))) || '';
  });
  $('seed-preview').addEventListener('click', previewSeed);
  $('seed-cancel').addEventListener('click', () => {
    api.call('seeds:cancel').catch(() => {});
    closeModal('modal-seed');
  });
  $('seed-use').addEventListener('click', () => {
    $('world-new-seed').value = $('seed-input').value;
    $('world-new-type').value = $('seed-type').value;
    closeModal('modal-seed');
    toast('Semilla puesta. Ponele nombre al mundo y tocá "Crear".');
  });
  $('import-bedrock').addEventListener('click', bedrockImport);
  $('export-bedrock').addEventListener('click', bedrockExport);
  $('reset-nether').addEventListener('click', () => resetDimension('nether'));
  $('reset-end').addEventListener('click', () => resetDimension('end'));
  $('prune-scan').addEventListener('click', pruneScan);
  $('prune-run').addEventListener('click', pruneRun);

  // Mods
  $('mods-check').addEventListener('click', runModCheck);
  $('modprofile-select').addEventListener('change', async (e) => {
    const server = selected();
    if (!e.target.value) return;
    if (await withBusy('Cambiando de perfil…', () => sharedCall(server, 'mods:applyProfile', server.id, e.target.value))) {
      await reloadServers();
      toast(`Perfil "${e.target.value}" activo.`);
    }
    loadMods();
  });
  $('modprofile-save').addEventListener('click', async () => {
    const server = selected();
    const value = $('modprofile-name-input').value.trim();
    if (!value) return toast('Escribí un nombre para el perfil.', true);
    if (await run(() => sharedCall(server, 'mods:saveProfile', server.id, value))) {
      await reloadServers();
      $('modprofile-name-input').value = '';
      toast(`Perfil "${value}" guardado con los ${mods.installed.length} activos.`);
      loadMods();
    }
  });
  $('modprofile-delete').addEventListener('click', async () => {
    const server = selected();
    const name = $('modprofile-select').value;
    if (!name) return;
    if (await run(() => sharedCall(server, 'mods:deleteProfile', server.id, name))) {
      await reloadServers();
      loadMods();
    }
  });

  // Rendimiento
  $('spark-find').addEventListener('click', sparkFind);
  $('javatune-toggle').addEventListener('click', async () => {
    const server = selected();
    const on = !(extra.javatune && extra.javatune.on);
    if (await run(() => api.call('javatune:set', server.id, on))) {
      toast(on ? 'Listo: la próxima vez que prendas el server empieza la prueba.' : 'Prueba frenada.');
      loadJavaTune();
    }
  });
  $('javatune-reset').addEventListener('click', async () => {
    if (await run(() => api.call('javatune:reset', selected().id))) loadJavaTune();
  });

  // Historial
  $('cloud-set').addEventListener('click', async () => {
    const server = selected();
    const result = await withBusy('Copiando los backups a la nube…', () => api.call('backups:cloudSet', server.id));
    await reloadServers();
    if (result) toast(`Listo: ${result.copied} archivos copiados a la nube.`);
    loadCloud();
  });
  $('cloud-now').addEventListener('click', async () => {
    const result = await withBusy('Copiando a la nube…', () => api.call('backups:mirror', selected().id));
    if (result) toast(result.copied ? `Copiados ${result.copied} archivos nuevos.` : 'La nube ya estaba al día.');
    loadCloud();
  });
  $('cloud-off').addEventListener('click', async () => {
    await run(() => api.call('backups:cloudSet', selected().id, true));
    await reloadServers();
    loadCloud();
  });

  // Ajustes del server
  $('wake-toggle').addEventListener('change', async (e) => {
    const result = await run(() => api.call('wake:set', selected().id, e.target.checked));
    if (result) {
      state.settings.wakeServer = result.wakeServer;
      toast(e.target.checked ? 'Listo: con el server apagado, se despierta cuando alguien intenta entrar.' : 'Ya no se despierta solo.');
      render();
    }
  });
  $('bot-save').addEventListener('click', async () => {
    const server = selected();
    const token = $('bot-token').value.trim();
    if (!token && !extra.discord.configured) return toast('Pegá el token del bot.', true);
    const result = await withBusy('Conectando con Discord…', () => api.call('discord:botSet', server.id, { token: token || undefined, channelId: $('bot-channel').value, share: $('bot-share').checked }));
    if (result) {
      toast('Bot guardado.');
      if (result.invite) confirmDialog({ title: 'Invitá al bot', text: 'Si todavía no está en tu servidor de Discord, invitalo con el botón "Invitarlo a mi Discord".', okLabel: 'Entendido', tone: 'green' });
    }
    loadSettingsExtras();
  });
  $('bot-invite').addEventListener('click', () => run(() => api.call('discord:invite', selected().id)));
  $('bot-remove').addEventListener('click', async () => {
    if (!(await confirmDialog({ title: '¿Sacar el bot?', text: 'Se borra el token de esta compu (y de la carpeta compartida). El bot sigue existiendo en Discord.', okLabel: 'Sacar' }))) return;
    await run(() => api.call('discord:botSet', selected().id, { token: '' }));
    loadSettingsExtras();
  });
  $('bot-help').addEventListener('click', () =>
    confirmDialog({
      title: 'Crear el bot de Discord',
      text:
        '1. Entrá a discord.com/developers/applications y tocá "New Application".\n2. En "Bot", tocá "Reset Token" y copiá el token.\n3. En la misma página, activá "Message Content Intent".\n4. En Discord, activá el modo desarrollador (Ajustes → Avanzado) y hacé clic derecho en el canal → "Copiar ID".\n5. Pegá las dos cosas acá y tocá "Conectar bot"; después "Invitarlo a mi Discord".',
      okLabel: 'Entendido',
      tone: 'green',
    }),
  );
  $('ntfy-setup').addEventListener('click', async () => {
    const server = selected();
    const result = await run(() => sharedCall(server, 'ntfy:setup', server.id));
    if (result) {
      await reloadServers();
      loadSettingsExtras();
      toast('Avisos activados. Suscribite al tema en la app ntfy.');
    }
  });
  $('ntfy-copy').addEventListener('click', async () => {
    await run(() => api.call('clipboard:copy', selected().ntfyTopic));
    toast('Tema copiado.');
  });
  $('ntfy-test').addEventListener('click', async () => {
    if (await run(async () => (await api.call('ntfy:test', selected().id), true))) toast('Mandé una prueba. Debería llegarte al celular.');
  });
  $('ntfy-off').addEventListener('click', async () => {
    const server = selected();
    await run(() => sharedCall(server, 'ntfy:setup', server.id, true));
    await reloadServers();
    loadSettingsExtras();
  });
  $('network-save').addEventListener('click', async () => {
    const server = selected();
    const members = [...document.querySelectorAll('.network-member:checked')].map((b) => b.dataset.id);
    const def = (document.querySelector('input[name="network-default"]:checked') || {}).value;
    if (!members.length) return toast('Elegí al menos un server.', true);
    if (await run(() => api.call('network:update', server.id, { members, defaultId: members.includes(def) ? def : members[0] }))) {
      await reloadServers();
      toast('Red guardada.');
      render();
    }
  });
  $('network-form').addEventListener('submit', submitNetwork);
  $('network-cancel').addEventListener('click', () => closeModal('modal-network'));
  $('clone-server').addEventListener('click', async () => {
    const server = selected();
    const ok = await confirmDialog({ title: 'Copia de prueba', text: `Se crea "${server.name} (prueba)" con todo lo de este server, incluido el mundo. Probá ahí lo que quieras: el real no se toca.`, okLabel: 'Hacer la copia', tone: 'green' });
    if (!ok) return;
    const copy = await withBusy('Copiando el server…', () => api.call('servers:clone', server.id));
    if (!copy) return;
    await reloadServers();
    await selectServer(copy.id);
    toast('Copia lista. Cuando termines de probar, tocá "Aplicar al real" arriba.');
  });
  $('test-apply').addEventListener('click', async () => {
    const server = selected();
    const real = state.servers.find((s) => s.id === server.testOf);
    const ok = await confirmDialog({
      title: `Aplicar a "${real.name}"`,
      text: 'Se pasan al server real la versión, los mods, los plugins, los datapacks y la configuración de esta copia. El mundo del real no se toca (y antes se hace un backup).',
      okLabel: 'Aplicar',
      tone: 'green',
    });
    if (!ok) return;
    const updated = await withBusy('Aplicando los cambios…', () => api.call('servers:applyTest', server.id));
    if (!updated) return;
    await reloadServers();
    const del = await confirmDialog({ title: '¡Listo!', text: `"${real.name}" ya tiene los cambios. ¿Borrar la copia de prueba? (va a la papelera)`, okLabel: 'Borrar la copia' });
    if (del && (await run(async () => (await api.call('servers:delete', server.id), true)))) {
      await reloadServers();
      await selectServer(real.id);
    } else render();
  });
  $('share-relocate').addEventListener('click', async () => {
    const meta = await withBusy('Buscando la carpeta compartida…', () => api.call('shared:relocate', selected().id));
    if (meta) {
      await reloadServers();
      toast('Carpeta encontrada.');
      render();
    }
  });

  // Dirección por Tailscale
  $('copy-tailscale').addEventListener('click', async () => {
    await run(() => api.call('clipboard:copy', $('tailscale-text').textContent));
    toast('Dirección de Tailscale copiada. Tu amigo tiene que estar en tu misma red de Tailscale.');
  });

  // Versión nueva de Minecraft
  $('mc-update-open').addEventListener('click', openMcUpdate);

  // Ajustes de la app
  segmented($('font-scale'), 'scale', (scale) => saveAppSetting({ fontScale: Number(scale) }));
  const toggles = { 'app-contrast': 'highContrast', 'app-motion': 'reduceMotion', 'app-remote': 'remoteStart', 'app-handoff': 'acceptHandoff', 'app-photos': 'collectPhotos', 'app-instant': 'instantPhotos', 'app-awake': 'keepAwake' };
  for (const [id, key] of Object.entries(toggles)) $(id).addEventListener('change', (e) => saveAppSetting({ [key]: e.target.checked }));
  $('app-remote').addEventListener('change', () => run(() => api.call('remote:refresh')));
  $('app-tutorials').addEventListener('change', (e) => saveAppSetting({ tutorialsOff: !e.target.checked, ...(e.target.checked ? { tutorialsSeen: [] } : {}) }));
  $('app-beta').addEventListener('change', (e) => saveAppSetting({ updateChannel: e.target.checked ? 'beta' : 'estable' }));
  $('web-toggle').addEventListener('change', async (e) => renderWeb(await run(() => api.call('web:set', e.target.checked))));
  $('web-pin-new').addEventListener('click', async () => renderWeb(await run(() => api.call('web:newPin'))));
  $('app-export').addEventListener('click', async () => {
    const result = await withBusy('Exportando…', () => api.call('app:export', { withWorlds: $('export-worlds').checked, withBackups: $('export-backups').checked }));
    if (result) toast(`Listo: ${result.servers} servers en un archivo de ${formatSize(result.size)}. En la otra compu, instalá Bloque y tocá "Importar…".`);
  });
  $('app-import').addEventListener('click', async () => {
    const ok = await confirmDialog({ title: 'Importar configuración', text: 'Se suman los servers del archivo (los que ya están acá no se tocan) y se usan los ajustes y el túnel de ese archivo.', okLabel: 'Elegir archivo', tone: 'green' });
    if (!ok) return;
    const result = await withBusy('Importando…', () => api.call('app:import', {}));
    if (!result) return;
    await reloadServers();
    applySettings(await api.call('settings:get'));
    render();
    toast(`Importados: ${result.added.length ? result.added.join(', ') : 'ninguno nuevo'}.${result.shared.length ? ' Los compartidos se terminan de bajar al prenderlos.' : ''}`);
  });
  $('app-signing').addEventListener('click', () =>
    confirmDialog({
      title: 'La advertencia al abrir Bloque',
      text:
        'Mac y Windows avisan cuando una app no está firmada con un certificado pago. Bloque es seguro, pero firmarlo cuesta: en Mac, 99 dólares por año (Apple); en Windows hay opciones gratis para proyectos de código abierto (SignPath) o desde unos 10 dólares por mes.\n\nMientras tanto: en Mac, Ajustes del Sistema → Privacidad y seguridad → "Abrir igualmente". En Windows, "Más información" → "Ejecutar de todas formas". Las actualizaciones entre amigos ya no vuelven a mostrar el aviso.',
      okLabel: 'Entendido',
      tone: 'green',
    }),
  );

  // Eventos del proceso principal
  api.on('party:state', (p) => {
    extra.party = p;
    if (currentTab() === 'group') renderParty();
  });
  api.on('mc:update', (u) => {
    extra.mcUpdate = u;
    renderMcUpdate();
  });
  api.on('network:state', (list) => {
    extra.network = list;
    const server = selected();
    if (server && isNetwork(server) && currentTab() === 'settings') renderNetworkMembers(server);
  });
  api.on('discord:state', (s) => {
    if (s.serverId === state.selectedId && currentTab() === 'settings') renderBotState({ ...extra.discord, status: s.status, error: s.error });
  });
  api.on('group:photos', (e) => {
    if (e.serverId === state.selectedId && currentTab() === 'group') loadPhotos();
  });
  api.on('handoff:suggest', async (e) => {
    const server = state.servers.find((s) => s.id === e.serverId);
    if (!server || !server.shared) return;
    const ok = await confirmDialog({ title: 'El server anda lento', text: 'Hace 5 minutos que va a menos de 15 TPS. Si otra compu del grupo tiene Bloque abierto, le podés pasar el server en Grupo → Compus del grupo.', okLabel: 'Ver compus', tone: 'green' });
    if (ok) {
      await selectServer(server.id);
      showTab('group');
    }
  });
  api.on('sleeper:state', () => render());
}

async function initFeatures() {
  bindFeatureEvents();
  bindConnection();
  applyAccessibility(state.settings);
  extra.mcUpdate = await api.call('mc:update').catch(() => null);
  extra.tailscale = await api.call('tailscale:status').catch(() => null);
  extra.network = await api.call('network:state').catch(() => []);
  renderMcUpdate();
  // Tailscale puede conectarse después: se vuelve a mirar cada tanto.
  setInterval(async () => {
    extra.tailscale = await api.call('tailscale:status').catch(() => null);
  }, 60000);
}
