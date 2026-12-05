// Ventanas de la app: unirse, invitar, diagnóstico, espacio en disco, ajustes
// de la app, atajos y el asistente de primer uso. Al final, el arranque.

// ---------- Unirse a un compartido ----------

function openJoin() {
  $('join-code').value = '';
  $('join-error').hidden = true;
  openModal('modal-join');
  $('join-code').focus();
}

async function joined(meta) {
  closeModal('modal-join');
  await reloadServers();
  state.shared = (await run(() => api.call('shared:statuses'))) || state.shared;
  await selectServer(meta.id);
  toast(`Te uniste a "${meta.name}". Ya lo podés prender cuando quieras.`);
}

async function joinByCode(event) {
  event.preventDefault();
  const code = $('join-code').value.trim();
  if (!code) return;
  $('join-error').hidden = true;
  busy('Conectando con el grupo…');
  try {
    const meta = await api.call('shared:joinByCode', code);
    busy(null);
    if (meta.pending) {
      closeModal('modal-join');
      toast('Conectando con tu amigo. Dejá Bloque abierto: te aviso cuando esté listo.');
      return;
    }
    await joined(meta);
  } catch (err) {
    busy(null);
    $('join-error').textContent = err.message;
    $('join-error').hidden = false;
  }
}

async function joinByFolder() {
  closeModal('modal-join');
  busy('Bajando el server compartido…');
  const meta = await run(() => api.call('shared:join'));
  busy(null);
  if (meta) await joined(meta);
}

// ---------- Invitar ----------

async function openInvite() {
  const server = selected();
  if (!server || !server.shared) return;
  const status = state.shared[server.id] || (await run(() => api.call('shared:status', server.id)));
  if (!status || !status.code) {
    toast('No encuentro la carpeta compartida en esta compu.', true);
    return;
  }
  if (server.shared.p2p) {
    const code = await withBusy('Armando el código…', () => api.call('p2p:invite', server.id));
    if (!code) return;
    $('invite-help').textContent = 'Pasale este código solo a gente de confianza: con él se puede prender y cambiar el server. Tu amigo se puede sumar mientras tengas Bloque abierto.';
    $('invite-code').textContent = `${code.slice(0, 18)}…`;
    $('invite-text').value = [`¡Sumate a "${server.name}"! Es un server de Minecraft ${server.mcVersion} que podemos prender cualquiera.`, '1. Instalá Bloque y tocá "Unirme a uno compartido".', '2. Pegá este código:', code, ...(status.address ? [`Para entrar a jugar: ${status.address}`] : [])].join('\n');
    openModal('modal-invite');
    return;
  }
  $('invite-help').textContent = 'Compartí la carpeta del server con tu amigo desde Google Drive (o la app que uses) y pasale este código:';
  $('invite-code').textContent = status.code;
  const lines = [
    `¡Sumate a "${server.name}"! Es un server de Minecraft ${server.mcVersion} que podemos prender cualquiera de los dos.`,
    '1. Aceptá la carpeta que te compartí (si es Google Drive: clic derecho → "Agregar acceso directo a Mi unidad").',
    '2. Instalá Bloque y tocá "Unirme a uno compartido".',
    `3. Escribí este código: ${status.code}`,
  ];
  if (status.address) lines.push(`Para entrar a jugar: ${status.address}`);
  $('invite-text').value = lines.join('\n');
  openModal('modal-invite');
}

// ---------- Diagnóstico ----------

async function runDiagnose() {
  const server = selected();
  if (!server) return;
  openModal('modal-diagnose');
  const box = $('diagnose-results');
  box.replaceChildren(el('p', 'muted', 'Revisando Java, memoria, disco, puerto y túnel…'));
  const results = await run(() => api.call('diagnose:run', server.id));
  if (!results) {
    box.replaceChildren();
    return;
  }
  const bad = results.filter((r) => r.level === 'bad').length;
  const warn = results.filter((r) => r.level === 'warn').length;
  const summary = el('p', `diagnose-summary ${bad ? 'bad' : warn ? 'warn' : 'ok'}`, bad ? `Encontré ${bad} problema${bad === 1 ? '' : 's'}.` : warn ? 'Anda, con algunos detalles para mirar.' : 'Todo en orden.');
  const list = el('div', 'findings');
  renderFindings(list, results, async (fix) => {
    if (fix.kind === 'link-tunnel') {
      closeModal('modal-diagnose');
      await run(() => api.call('tunnel:link'));
      return;
    }
    if (fix.kind === 'disk') {
      closeModal('modal-diagnose');
      openDisk();
      return;
    }
    const ok = await withBusy('Arreglando…', async () => {
      await sharedCall(server, 'diagnose:fix', server.id, fix);
      return true;
    });
    if (ok) {
      await reloadServers();
      render();
      runDiagnose();
    }
  });
  box.replaceChildren(summary, list);
  if (bad) sounds.play('bad');
}

// ---------- Espacio en disco ----------

async function openDisk() {
  openModal('modal-disk');
  $('disk-cleaned').textContent = '';
  $('disk-list').replaceChildren(emptyRow('Midiendo…'));
  $('disk-bars').replaceChildren();
  const usage = await run(() => api.call('disk:usage'));
  if (!usage) return;
  $('disk-free').textContent = usage.freeMb !== null ? `Quedan ${gb(usage.freeMb)} libres en el disco.` : '';
  const rows = [];
  const parts = [];
  for (const s of usage.servers) {
    rows.push({ label: s.name, detail: `mundo y archivos ${formatSize(s.server)} · ${s.backupCount} backups ${formatSize(s.backups)}`, size: s.server + s.backups, kind: 'server' });
    parts.push({ label: s.name, size: s.server, kind: 'server' });
    parts.push({ label: `Backups de ${s.name}`, size: s.backups, kind: 'backups' });
  }
  for (const j of usage.javas) {
    rows.push({ label: `Java ${j.major}`, detail: j.used ? 'en uso' : 'ningún server la usa', size: j.size, kind: 'java' });
    parts.push({ label: `Java ${j.major}`, size: j.size, kind: 'java' });
  }
  for (const c of usage.caches) {
    rows.push({ label: c.label, detail: 'se vuelve a armar sola', size: c.size, kind: 'cache' });
    parts.push({ label: c.label, size: c.size, kind: 'cache' });
  }
  const total = parts.reduce((a, p) => a + p.size, 0) || 1;
  const bar = el('div', 'disk-bar');
  for (const p of parts.filter((p) => p.size > 0)) {
    const seg = el('span', `disk-seg ${p.kind}`);
    seg.style.width = `${Math.max(0.5, (p.size / total) * 100)}%`;
    seg.title = `${p.label}: ${formatSize(p.size)}`;
    bar.append(seg);
  }
  const legend = el('div', 'disk-legend');
  for (const [kind, label] of [['server', 'Servers'], ['backups', 'Backups'], ['java', 'Java'], ['cache', 'Cachés']]) legend.append(el('span', `legend ${kind}`, label));
  $('disk-bars').replaceChildren(el('strong', '', `Bloque ocupa ${formatSize(total)}`), bar, legend);
  $('disk-list').replaceChildren(
    ...rows
      .sort((a, b) => b.size - a.size)
      .map((r) => {
        const row = el('div', 'item');
        row.append(el('span', `legend-dot ${r.kind}`), el('span', 'item-name', r.label), el('span', 'muted small', r.detail), el('strong', 'disk-size', formatSize(r.size)));
        return row;
      }),
  );
}

async function cleanDisk() {
  const what = {
    oldBackups: $('clean-backups').checked,
    logs: $('clean-logs').checked,
    unusedJava: $('clean-java').checked,
    caches: $('clean-caches').checked,
  };
  const result = await withBusy('Limpiando…', () => api.call('disk:clean', what));
  if (!result) return;
  await openDisk();
  $('disk-cleaned').textContent = `Liberaste ${formatSize(result.freed)}.`;
}

// ---------- Ajustes de la app ----------

function applySettings(values) {
  state.settings = values;
  document.documentElement.dataset.theme = values.theme;
  sounds.setEnabled(values.sounds);
  applyAccessibility(values);
  lastScene = '';
}

function openAppSettings() {
  const s = state.settings;
  setSegment($('theme-grid'), 'theme', s.theme);
  $('app-sounds').checked = s.sounds;
  $('app-notify-joins').checked = s.notifyJoins;
  $('app-notify-shared').checked = s.notifyShared;
  $('app-tray').checked = s.keepInTray;
  $('app-share-updates').checked = s.shareAppUpdates;
  $('app-auto-updates').checked = s.autoInstallUpdates;
  $('app-cf-key').value = s.curseforgeKey;
  $('app-about').textContent = `Bloque ${state.info.version} · Esta compu se muestra como "${state.info.machine.name}".`;
  fillAppExtras();
  loadInvites();
  openModal('modal-app');
}

// ---------- Invitados (los admins, desde cualquier compu) ----------

const inviteMessage = (code) => `Te paso Bloque. Instalala, abrila y poné este código (una sola vez): ${code}`;

async function loadInvites() {
  const st = await api.call('invites:state').catch(() => ({ admin: false, list: [] }));
  $('invites-card').hidden = !(st.admin || st.needsCode) || !isAdmin();
  if ($('invites-card').hidden) return;
  $('invite-unlock').hidden = !st.needsCode;
  $('invite-add-row').hidden = Boolean(st.needsCode);
  const box = $('invite-list');
  box.replaceChildren();
  if (st.needsCode) return;
  if (!st.list.length) {
    const p = document.createElement('p');
    p.className = 'muted small';
    p.textContent = 'Todavía no invitaste a nadie.';
    box.append(p);
  }
  for (const inv of st.list) {
    const row = document.createElement('div');
    row.className = 'invite-row';
    const name = document.createElement('span');
    name.className = 'grow';
    name.innerHTML = '<strong></strong> <span class="muted small"></span>';
    name.firstChild.textContent = inv.nombre;
    name.lastChild.textContent = `desde ${inv.desde}`;
    if (inv.admin) {
      const badge = document.createElement('span');
      badge.className = 'invite-admin';
      badge.textContent = inv.owner ? 'Dueño' : 'Admin';
      name.insertBefore(badge, name.lastChild);
    }
    const code = document.createElement('code');
    code.textContent = inv.code || '(código en otra compu)';
    row.append(name, code);
    if (inv.code) {
      const copy = document.createElement('button');
      copy.className = 'btn btn-ghost';
      copy.textContent = 'Copiar';
      copy.addEventListener('click', async () => {
        await api.call('clipboard:copy', inviteMessage(inv.code));
        toast(`Copiado el mensaje para ${inv.nombre}.`);
      });
      row.append(copy);
    }
    box.append(row);
    if (inv.owner) continue;
    row.append(
      button(inv.admin ? 'Sacar admin' : 'Hacer admin', 'btn btn-ghost', async () => {
        const ok = await confirmDialog(
          inv.admin
            ? { title: `Sacarle el admin a ${inv.nombre}`, text: `${inv.nombre} va a poder prender el server, ver todo, hablar por el chat y votar, pero no cambiar nada.`, okLabel: 'Sacar admin' }
            : { title: `Hacer admin a ${inv.nombre}`, text: `${inv.nombre} va a poder cambiar todo: mundos, mods, jugadores, backups y ajustes. Igual que vos: también va a poder invitar, quitar y elegir admins.`, okLabel: 'Hacer admin', tone: 'green' },
        );
        if (!ok) return;
        const result = await withBusy('Guardando…', () => api.call('invites:setAdmin', inv.nombre, !inv.admin));
        if (!result) return;
        toast(`${result.nombre} ${result.admin ? 'ahora es admin' : 'ya no es admin'}. Le llega en unos 10 minutos, o al volver a abrir Bloque.`);
        loadInvites();
      }),
    );
    const remove = document.createElement('button');
    remove.className = 'btn btn-ghost';
    remove.textContent = 'Quitar';
    remove.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: `Quitar a ${inv.nombre}`,
        text: `${inv.nombre} ya no va a poder abrir Bloque (se le bloquea en unos minutos). Si después lo querés de vuelta, lo invitás de nuevo y le pasás el código nuevo.`,
        okLabel: 'Quitar',
      });
      if (!ok) return;
      if ((await run(() => api.call('invites:remove', inv.nombre))) !== undefined) {
        toast(`${inv.nombre} ya no puede usar Bloque.`);
        loadInvites();
      }
    });
    row.append(remove);
  }
}

async function unlockInvites() {
  const code = $('invite-unlock-code').value.trim();
  if (!code) return $('invite-unlock-code').focus();
  if ((await withBusy('Revisando…', () => api.call('invites:unlock', code))) === undefined) return;
  $('invite-unlock-code').value = '';
  toast('Listo: desde esta compu ya podés invitar y elegir admins.');
  loadInvites();
}

async function addInvite() {
  const name = $('invite-name').value.trim();
  if (!name) return $('invite-name').focus();
  const result = await withBusy('Invitando…', () => api.call('invites:add', name));
  if (!result) return;
  $('invite-name').value = '';
  $('invite-new-name').textContent = result.nombre;
  $('invite-new-code').textContent = result.code;
  $('invite-new').hidden = false;
  $('invite-new-copy').onclick = async () => {
    await api.call('clipboard:copy', inviteMessage(result.code));
    toast(`Copiado. Mandáselo a ${result.nombre} junto con la app.`);
  };
  loadInvites();
}

async function saveAppSetting(patch) {
  const values = await run(() => api.call('settings:set', patch));
  if (values) applySettings(values);
}

// ---------- Atajos ----------

const SHORTCUTS = [
  ['⌘ N', 'Nuevo server'],
  ['⌘ ⇧ P', 'Prender o apagar'],
  ['⌘ ⇧ R', 'Reiniciar'],
  ['⌘ ⇧ C', 'Copiar la dirección'],
  ['⌘ K', 'Escribir un comando'],
  ['⌘ F', 'Buscar en la consola'],
  ['⌘ D', 'Diagnosticar'],
  ['⌘ 1 … 9', 'Cambiar de pestaña'],
  ['⌘ ↑ / ↓', 'Server anterior / siguiente'],
  ['⌘ ,', 'Ajustes de la app'],
  ['⌘ /', 'Esta lista'],
  ['Tab', 'Completar un comando'],
  ['↑ ↓', 'Comandos anteriores'],
];

function openShortcuts() {
  const mac = state.info.platform === 'darwin';
  $('shortcut-list').replaceChildren(
    ...SHORTCUTS.flatMap(([keys, label]) => [el('dt', '', mac ? keys : keys.replace(/⌘/g, 'Ctrl').replace(/⇧/g, 'Shift')), el('dd', '', label)]),
  );
  openModal('modal-shortcuts');
}

function onShortcut(name) {
  const server = selected();
  const anyModal = [...document.querySelectorAll('.modal')].some((m) => !m.hidden && m.id !== 'busy');
  if (anyModal && name !== 'help') return;
  if (name === 'new') openCreate();
  if (name === 'app-settings') openAppSettings();
  if (name === 'help') openShortcuts();
  if (!server) return;
  if (name === 'power') togglePower();
  if (name === 'restart' && isRunningNow(server)) run(() => api.call('server:restart'));
  if (name === 'copy') copyAddress();
  if (name === 'diagnose') runDiagnose();
  if (name === 'command' && isAdmin()) {
    showTab('console');
    $('command-input').focus();
  }
  if (name === 'find') {
    showTab('console');
    $('console-search').focus();
    $('console-search').select();
  }
  if (name.startsWith('tab-')) showTab(TABS[Number(name.slice(4)) - 1]);
  if (name === 'prev-server' || name === 'next-server') {
    const index = state.servers.findIndex((s) => s.id === state.selectedId);
    const next = state.servers[(index + (name === 'next-server' ? 1 : state.servers.length - 1)) % state.servers.length];
    if (next) selectServer(next.id);
  }
}

// ---------- Asistente de primer uso ----------

let wizardStep = 0;

const WIZARD = [
  {
    title: 'Bienvenido a Bloque',
    body: () => [
      el('p', '', 'Bloque arma un server de Minecraft en tu compu para jugar con tus amigos, sin tocar el router y sin pagar hosting.'),
      el('p', 'muted', 'Son tres pasos: crear el server (o unirte al de un amigo), conectar el túnel para que entren desde internet, e invitar a tus amigos.'),
    ],
  },
  {
    title: 'Creá tu server',
    body: () => [
      el('p', '', state.servers.length ? `✓ Ya tenés ${state.servers.length === 1 ? 'un server' : `${state.servers.length} servers`}.` : 'Elegí la versión de Minecraft y el tipo. Si no sabés, Paper con la última versión es lo mejor.'),
      (() => {
        const row = el('div', 'row');
        row.append(
          button('Crear un server', 'mc-btn mc-green', () => {
            closeModal('modal-wizard');
            openCreate();
          }),
          button('Unirme al de un amigo', 'btn', () => {
            closeModal('modal-wizard');
            openJoin();
          }),
        );
        return row;
      })(),
    ],
  },
  {
    title: 'Conectá el túnel',
    body: () => [
      el('p', '', state.tunnel.linked ? '✓ El túnel ya está conectado.' : 'El túnel deja entrar a tus amigos por internet sin abrir puertos y sin mostrar tu IP. Usa una cuenta gratis de playit.gg; se hace una sola vez.'),
      ...(state.tunnel.linked ? [] : [button('Conectar túnel', 'mc-btn mc-green self-start', () => run(() => api.call('tunnel:link')))]),
      el('p', 'muted small', 'Si te uniste a un server compartido con túnel, no hace falta: usás el de tu amigo.'),
    ],
  },
  {
    title: 'Invitá a tus amigos',
    body: () => [
      el('p', '', 'Prendé el server y pasales la dirección que aparece arriba (botón "Copiar").'),
      el('p', 'muted', 'Si tienen mods, que toquen "Preparar mi Minecraft" en su Bloque: les instala la misma versión y los mismos mods.'),
      el('p', 'muted', 'Para que cualquiera lo pueda prender desde su compu, compartilo en Ajustes → "Jugar desde varias compus" y pasales el código.'),
    ],
  },
];

function renderWizard() {
  const step = WIZARD[wizardStep];
  $('wizard-steps').replaceChildren(
    ...WIZARD.map((s, i) => el('span', `wizard-dot${i === wizardStep ? ' active' : i < wizardStep ? ' done' : ''}`, String(i + 1))),
  );
  $('wizard-body').replaceChildren(el('h2', 'pixel-title', step.title), ...step.body());
  $('wizard-back').disabled = wizardStep === 0;
  $('wizard-next').textContent = wizardStep === WIZARD.length - 1 ? '¡Listo!' : 'Siguiente';
}

function openWizard() {
  wizardStep = 0;
  renderWizard();
  openModal('modal-wizard');
}

function finishWizard() {
  closeModal('modal-wizard');
  saveAppSetting({ wizardDone: true });
}

// ---------- "Preparar mi Minecraft" ----------

// Lo propio ("solo para mí") y lo del grupo ("para todos") van separados:
// lo propio se instala solo en esta compu; lo del grupo es una recomendación
// que solo pueden hacer los admins.
const personal = { kind: 'mod', items: [], results: [], mods: true, shaders: true, query: '' };
const PERSONAL_KINDS = { mod: 'Mod', resourcepack: 'Texturas', shader: 'Shader' };

function shaderOptions(select, shaders, none) {
  select.replaceChildren(new Option(none, ''), ...Object.entries(shaders || {}).map(([k, label]) => new Option(label, k)));
}

function renderPersonal() {
  for (const b of $('prep-personal-kinds').querySelectorAll('button')) {
    const kind = b.dataset.kind;
    b.classList.toggle('active', kind === personal.kind);
    b.hidden = (kind === 'mod' && !personal.mods) || (kind === 'shader' && !personal.shaders);
  }
  $('prep-personal-list').replaceChildren(
    ...(personal.items.length
      ? personal.items.map((item) => {
          const row = el('div', 'item');
          const icon = el('img', 'addon-icon');
          icon.alt = '';
          if (item.icon && item.icon.startsWith('https://cdn.modrinth.com/')) icon.src = item.icon;
          const remove = el('button', 'btn btn-ghost', 'Quitar');
          remove.type = 'button';
          remove.addEventListener('click', async () => {
            const items = await run(() => api.call('personal:remove', selected().id, item.id));
            if (items) {
              personal.items = items;
              renderPersonal();
            }
          });
          row.append(icon, el('span', 'item-name', item.title), el('span', 'badge', PERSONAL_KINDS[item.kind] || 'Mod'), remove);
          return row;
        })
      : [emptyRow('Todavía no elegiste nada propio.')]),
  );
  const have = new Set(personal.items.map((i) => i.id));
  $('prep-personal-results').replaceChildren(
    ...(personal.results === null
      ? [emptyRow('Buscando…')]
      : personal.results.map((hit) => {
          const row = el('div', 'item');
          const icon = el('img', 'addon-icon');
          icon.alt = '';
          if (hit.icon && hit.icon.startsWith('https://cdn.modrinth.com/')) icon.src = hit.icon;
          const text = el('div', 'addon-text');
          text.append(el('span', 'addon-title', hit.title), el('span', 'addon-desc', hit.description));
          const add = el('button', have.has(hit.id) ? 'btn btn-ghost' : 'mc-btn mc-green', have.has(hit.id) ? 'Agregado' : 'Agregar');
          add.type = 'button';
          add.disabled = have.has(hit.id);
          add.addEventListener('click', async () => {
            const items = await run(() => api.call('personal:add', selected().id, { id: hit.id, title: hit.title, kind: hit.kind, icon: hit.icon }));
            if (items) {
              personal.items = items;
              renderPersonal();
            }
          });
          row.append(icon, text, add);
          return row;
        })),
  );
}

async function searchPersonal(query) {
  const server = selected();
  if (!server) return;
  const kind = personal.kind;
  personal.query = query;
  personal.results = null;
  renderPersonal();
  const results = await run(() => api.call('personal:search', server.id, query, kind));
  if (personal.kind !== kind || personal.query !== query) return;
  personal.results = results || [];
  if (results && !results.length) $('prep-personal-results').replaceChildren(emptyRow('No encontré nada para esta versión.'));
  else renderPersonal();
}

async function prepareClient(focusMine) {
  const server = selected();
  if (!server) return;
  $('prepare-text').textContent =
    `Bloque deja tu Minecraft listo para este server: un perfil "${server.name} (Bloque)" en el launcher oficial, con la versión ${server.mcVersion}` +
    `${server.type === 'vanilla' || isPaper(server) ? '' : `, ${typeLabel(server.type)} y los mods que hacen falta`}, y el server en la lista para entrar.\n\nJugás con tu propia cuenta. Cerrá el launcher de Minecraft antes de seguir.`;
  const [info, mine] = await Promise.all([run(() => api.call('client:extras', server.id)), run(() => api.call('personal:list', server.id))]);
  $('prepare-extras').hidden = !(info && info.supported);
  if (info && info.supported) {
    shaderOptions($('prep-shader'), info.shaders, 'Sin shader por ahora');
    shaderOptions($('prep-group-shader'), info.shaders, 'Sin shader');
  }
  // Lo que recomendó el grupo viene marcado (cada uno lo puede cambiar).
  const group = info && info.group ? info.group : null;
  const g = group ? group.extras : null;
  $('prep-sodium').checked = Boolean(g && g.sodium);
  $('prep-iris').checked = Boolean(g && g.iris);
  $('prep-shader').value = (g && g.shader) || '';
  $('prep-group-note').hidden = !group;
  if (group) $('prep-group-note').textContent = `El grupo recomienda: ${group.text}${group.by ? ` (lo eligió ${group.by})` : ''}. Viene marcado, pero podés cambiarlo para vos.`;
  // "Para todo el grupo": solo admins y solo en servers compartidos.
  $('prep-group-panel').hidden = !(info && info.shared && info.supported && isAdmin());
  $('prep-group-sodium').checked = Boolean(g && g.sodium);
  $('prep-group-iris').checked = Boolean(g && g.iris);
  $('prep-group-shader').value = (g && g.shader) || '';
  const companions = (info && info.companions) || [];
  $('prep-companions').hidden = !companions.length;
  $('prep-companions-list').replaceChildren(
    ...companions.map((c) => {
      const row = el('label', 'check-row');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = c.needed;
      box.dataset.project = c.id;
      row.append(box, document.createTextNode(` ${c.title}${c.needed ? ' (sin esto no anda)' : ''}`));
      return row;
    }),
  );
  const sync = () => {
    $('prep-shader').disabled = !$('prep-iris').checked;
    $('prep-group-shader').disabled = !$('prep-group-iris').checked;
  };
  $('prep-iris').onchange = sync;
  $('prep-group-iris').onchange = sync;
  sync();
  personal.items = (mine && mine.items) || [];
  personal.mods = Boolean(mine && mine.mods);
  personal.shaders = Boolean(mine && mine.shaders);
  if ((personal.kind === 'mod' && !personal.mods) || (personal.kind === 'shader' && !personal.shaders)) personal.kind = 'resourcepack';
  personal.results = [];
  personal.query = '';
  $('prep-personal-query').value = '';
  renderPersonal();
  openModal('modal-prepare');
  if (focusMine === true) $('prep-personal').scrollIntoView({ block: 'start' });
}

async function saveGroupExtras() {
  const server = selected();
  if (!server) return;
  const extras = {
    sodium: $('prep-group-sodium').checked,
    iris: $('prep-group-iris').checked,
    shader: $('prep-group-iris').checked ? $('prep-group-shader').value : '',
  };
  const group = await run(() => api.call('client:groupExtras', server.id, extras));
  if (!group) return;
  $('prep-group-note').hidden = false;
  $('prep-group-note').textContent = `El grupo recomienda: ${group.text}. A los demás les llega un aviso.`;
  toast('Listo: se lo recomendaste a todo el grupo.');
}

async function runPrepare() {
  const server = selected();
  closeModal('modal-prepare');
  const extras = $('prepare-extras').hidden
    ? {}
    : {
        sodium: $('prep-sodium').checked,
        iris: $('prep-iris').checked,
        shader: $('prep-iris').checked ? $('prep-shader').value : '',
        companions: [...$('prep-companions-list').querySelectorAll('input:checked')].map((b) => b.dataset.project),
      };
  extras.target = $('prep-target').value;
  const result = await withBusy('Preparando tu Minecraft…', () => api.call('client:prepare', server.id, extras));
  if (!result) return;
  const unknown = result.unknown.length ? ` No supe si estos van en el juego, no los copié: ${result.unknown.join(', ')}.` : '';
  const added = result.extras && result.extras.length ? ` También instalé: ${result.extras.join(', ')}.` : '';
  await confirmDialog({
    title: result.failed && result.failed.length ? 'Listo, pero faltó algo' : '¡Listo!',
    text: `${result.common ? `Abrí tu launcher, elegí la versión "${result.versionId}" y tocá Jugar. En Multijugador agregá la dirección del server. Los mods quedaron en ${result.gameDir}.` : `Abrí el launcher de Minecraft, elegí el perfil "${server.name} (Bloque)" y tocá Jugar. El server ya está en "Multijugador".`}${result.failed && result.failed.length ? `\n\nNo se pudo instalar:\n• ${result.failed.join('\n• ')}\n\n` : ''}${result.mods ? ` Se copiaron ${result.mods} mods.` : ''}${added}${unknown}${server.shared ? '\n\nCuando cambien los mods del server, Bloque te los actualiza solo.' : ''}`,
    okLabel: 'Entendido',
    tone: 'green',
  });
}

// ---------- Arranque ----------

function bindModalEvents() {
  $('join-shared').addEventListener('click', openJoin);
  $('empty-join').addEventListener('click', openJoin);
  $('join-form').addEventListener('submit', joinByCode);
  $('join-folder').addEventListener('click', joinByFolder);
  $('join-cancel').addEventListener('click', () => closeModal('modal-join'));
  $('join-code').addEventListener('input', (event) => {
    // Los códigos directos (BLOQUE-…) van tal cual; los cortos (10 letras y números) se ordenan.
    if (!/^[0-9a-f-]{0,11}$/i.test(event.target.value.trim())) return;
    const clean = event.target.value.replace(/[^0-9a-f]/gi, '').toUpperCase().slice(0, 10);
    event.target.value = clean.length > 5 ? `${clean.slice(0, 5)}-${clean.slice(5)}` : clean;
  });

  $('invite').addEventListener('click', openInvite);
  $('invite-close').addEventListener('click', () => closeModal('modal-invite'));
  $('invite-copy').addEventListener('click', async () => {
    await run(() => api.call('clipboard:copy', $('invite-text').value));
    toast('Mensaje copiado. Pegalo en el grupo.');
  });

  $('diagnose').addEventListener('click', runDiagnose);
  $('diagnose-again').addEventListener('click', runDiagnose);
  $('diagnose-close').addEventListener('click', () => closeModal('modal-diagnose'));

  $('open-disk').addEventListener('click', openDisk);
  $('app-disk').addEventListener('click', () => {
    closeModal('modal-app');
    openDisk();
  });
  $('disk-clean').addEventListener('click', cleanDisk);
  $('disk-close').addEventListener('click', () => closeModal('modal-disk'));

  $('open-app-settings').addEventListener('click', openAppSettings);
  $('app-close').addEventListener('click', () => closeModal('modal-app'));
  segmented($('theme-grid'), 'theme', (theme) => saveAppSetting({ theme }));
  const toggles = {
    'app-sounds': 'sounds',
    'app-notify-joins': 'notifyJoins',
    'app-notify-shared': 'notifyShared',
    'app-tray': 'keepInTray',
    'app-share-updates': 'shareAppUpdates',
    'app-auto-updates': 'autoInstallUpdates',
  };
  for (const [id, key] of Object.entries(toggles)) $(id).addEventListener('change', (event) => saveAppSetting({ [key]: event.target.checked }));
  $('app-sounds').addEventListener('change', (event) => {
    if (event.target.checked) setTimeout(() => sounds.play('join'), 100);
  });
  $('app-cf-key').addEventListener('change', (event) => saveAppSetting({ curseforgeKey: event.target.value }));
  $('app-cf-link').addEventListener('click', () => run(() => api.call('open:external', 'curseforge')));
  $('app-wizard').addEventListener('click', () => {
    closeModal('modal-app');
    openWizard();
  });
  $('app-shortcuts').addEventListener('click', () => {
    closeModal('modal-app');
    openShortcuts();
  });
  $('shortcuts-close').addEventListener('click', () => closeModal('modal-shortcuts'));

  $('empty-wizard').addEventListener('click', openWizard);
  $('wizard-skip').addEventListener('click', finishWizard);
  $('wizard-back').addEventListener('click', () => {
    wizardStep = Math.max(0, wizardStep - 1);
    renderWizard();
  });
  $('wizard-next').addEventListener('click', () => {
    if (wizardStep === WIZARD.length - 1) finishWizard();
    else {
      wizardStep++;
      renderWizard();
    }
  });

  $('prepare-client').addEventListener('click', () => prepareClient());
  $('mods-mine-open').addEventListener('click', () => prepareClient(true));
  $('prep-group-save').addEventListener('click', saveGroupExtras);
  $('prep-personal-search').addEventListener('submit', (event) => {
    event.preventDefault();
    searchPersonal($('prep-personal-query').value.trim());
  });
  for (const b of $('prep-personal-kinds').querySelectorAll('button')) {
    b.addEventListener('click', () => {
      if (personal.kind === b.dataset.kind) return;
      personal.kind = b.dataset.kind;
      personal.results = [];
      personal.query = '';
      renderPersonal();
      searchPersonal($('prep-personal-query').value.trim());
    });
  }
  $('prepare-go').addEventListener('click', runPrepare);
  $('prepare-cancel').addEventListener('click', () => closeModal('modal-prepare'));
  $('findings-close').addEventListener('click', () => closeModal('modal-findings'));
  $('explain-close').addEventListener('click', () => closeModal('modal-explain'));
  $('invite-add').addEventListener('click', addInvite);
  $('invite-unlock-ok').addEventListener('click', unlockInvites);
  $('invite-unlock-code').addEventListener('keydown', (e) => e.key === 'Enter' && unlockInvites());
  $('invite-name').addEventListener('keydown', (e) => e.key === 'Enter' && addInvite());
  $('update-install').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: `Actualizar a Bloque ${state.update.version}`,
      text: 'Bloque se cierra, se actualiza y se vuelve a abrir solo. Si tenés un server prendido, apagalo primero.',
      okLabel: 'Actualizar',
      tone: 'green',
    });
    if (ok) await withBusy('Instalando la actualización…', () => api.call('update:install'));
  });

  // Escape cierra la ventana de arriba (menos la de espera).
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    // La pregunta está arriba de todo: se cancela esa y lo de abajo queda abierto.
    if (!$('modal-confirm').hidden) {
      $('confirm-cancel').click();
      return;
    }
    if (!$('modal-eula').hidden) {
      $('eula-cancel').click();
      return;
    }
    if (!$('modal-incoming').hidden) {
      $('incoming-close').click();
      return;
    }
    const open = [...document.querySelectorAll('.modal')].filter((m) => !m.hidden && m.id !== 'busy' && m.id !== 'modal-confirm');
    const top = open[open.length - 1];
    if (top && !(top.id === 'modal-create' && state.creating)) {
      if (top.id === 'modal-map') $('map-frame').src = 'about:blank';
      if (top.id === 'modal-seed') api.call('seeds:cancel').catch(() => {});
      closeModal(top.id);
    }
  });

  api.on('shortcut', onShortcut);
  api.on('settings:changed', applySettings);
}

async function init() {
  state.info = await api.call('app:info');
  applySettings(await api.call('settings:get'));
  applyRole((await api.call('role:get')).admin);
  document.body.classList.add(`platform-${state.info.platform}`);
  $('brand-icon').src = blockIcon('vanilla', 'bloque');
  $('empty-blocks').replaceChildren(...TYPE_INFO.map((t) => img(blockIcon(t.type, 'portada'), 'pixel')));
  buildTypeCards();
  bindAppEvents();
  bindTabEvents();
  bindModalEvents();
  await initFeatures();
  const snapshot = await api.call('server:state');
  state.runner = { serverId: snapshot.serverId, status: snapshot.status, players: snapshot.players };
  state.tunnel = await api.call('tunnel:state');
  state.shared = (await api.call('shared:statuses')) || {};
  state.undelivered = (await api.call('shared:delivery').catch(() => null)) || {};
  state.update = await api.call('update:state');
  await reloadServers();
  if (state.runner.serverId && state.servers.some((s) => s.id === state.runner.serverId)) {
    state.selectedId = state.runner.serverId;
  }
  await selectServer(state.selectedId);
  if (isAdmin() && !state.settings.wizardDone && !state.servers.length) openWizard();
}

init().catch((err) => toast(err.message, true));
