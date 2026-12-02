// Pantallas de Bloque 0.5: conexión (cómo entran los amigos, nombre propio,
// puerto), fotos que aparecen al instante y sus botones.

const CONNECTIONS = {
  tailscale: { label: 'Tailscale (recomendado)', short: 'Tailscale', text: 'Red privada gratis: directo entre compus, aunque tu internet tenga CGNAT. Cada amigo instala Tailscale y vos le compartís tu compu (si no, no le anda la dirección).' },
  playit: { label: 'Túnel de playit', short: 'playit.gg', text: 'Anda en cualquier casa y no muestra tu IP. Pasa por un intermediario: algo más de ping.' },
  directo: { label: 'Directo (sin túnel)', short: 'Directo', text: 'Bloque le pide al router que abra el puerto. Es lo que menos ping tiene. Los que tengan la dirección ven la IP de tu casa.' },
  propia: { label: 'Mi propia dirección', short: 'Propia', text: 'Ya abriste el puerto o tenés un dominio: escribí por dónde se entra. Bloque no usa ningún túnel.' },
};

function connectionOf(server) {
  return { mode: 'tailscale', own: '', duckdns: null, ...((server && server.connection) || {}) };
}

// El grupo tiene túnel de playit compartido: esa dirección vale para todos.
function groupTunnel(server) {
  const shared = sharedStatus(server);
  return Boolean(shared && shared.hasTunnel);
}

// Qué se muestra cuando el server está apagado.
function idleAddress(server) {
  if (groupTunnel(server)) return undefined;
  const conn = connectionOf(server);
  if (conn.mode === 'propia') return conn.own || null;
  if (conn.mode === 'playit') return undefined;
  if (conn.duckdns && conn.duckdns.domain) return `${conn.duckdns.domain}.duckdns.org${server.port && server.port !== 25565 ? `:${server.port}` : ''}`;
  return null;
}

let connectionMode = 'tailscale';

function renderConnectionModes() {
  $('conn-modes').replaceChildren(
    ...Object.entries(CONNECTIONS).map(([key, c]) => {
      const row = el('label', 'switch-row compact');
      const radio = el('input');
      radio.type = 'radio';
      radio.name = 'conn-mode';
      radio.checked = key === connectionMode;
      radio.addEventListener('change', () => {
        connectionMode = key;
        syncConnection();
      });
      const text = el('span');
      text.append(el('strong', '', c.label), el('span', 'muted small block', c.text));
      row.append(radio, text);
      return row;
    }),
  );
}

function syncConnection() {
  const server = selected();
  const group = groupTunnel(server);
  $('conn-group').hidden = !group;
  $('conn-modes').hidden = group;
  $('conn-unshare-tunnel').hidden = !group || !isAdmin();
  $('conn-unshare-note').hidden = !group || isAdmin();
  // Server compartido sin túnel del grupo: cada uno da su propia dirección.
  $('conn-share-tunnel-row').hidden = group || !(server && server.shared) || !isAdmin();
  $('conn-own-field').hidden = group || connectionMode !== 'propia';
  $('conn-probe-row').hidden = group || connectionMode !== 'directo';
  $('conn-tailscale-row').hidden = group || connectionMode !== 'tailscale' || Boolean(extra.tailscale && extra.tailscale.installed);
  $('conn-new').hidden = !(group || connectionMode === 'playit') || !state.tunnel.address || !isAdmin();
  $('conn-name').hidden = group || connectionMode === 'propia' || connectionMode === 'tailscale';
  // El puerto es del server (de todos): solo lo cambia un admin.
  $('conn-port').disabled = isActive(server) || !isAdmin();
}

function openConnection() {
  const server = selected();
  if (!server) return;
  const conn = connectionOf(server);
  connectionMode = conn.mode;
  $('conn-own').value = conn.own || '';
  $('conn-domain').value = conn.duckdns ? conn.duckdns.domain : '';
  $('conn-token').value = '';
  $('conn-token').placeholder = conn.duckdns ? 'Token guardado (dejalo vacío para no cambiarlo)' : 'Token de duckdns.org';
  $('conn-port').value = server.port || 25565;
  $('conn-probe-text').textContent = '';
  renderConnectionModes();
  syncConnection();
  openModal('modal-connection');
}

async function saveConnection() {
  const server = selected();
  const patch = { mode: connectionMode, own: $('conn-own').value };
  if (!$('conn-name').hidden) patch.duckdns = { domain: $('conn-domain').value, token: $('conn-token').value };
  if (!$('conn-port').disabled) patch.port = Number($('conn-port').value);
  const saved = await run(() => api.call('connection:set', server.id, patch));
  if (!saved) return;
  closeModal('modal-connection');
  await reloadServers();
  render();
  toast(isActive(server) ? 'Guardado. Reconectando…' : 'Guardado. Se usa la próxima vez que lo prendas.');
}

async function newPlayitAddress() {
  const server = selected();
  closeModal('modal-connection');
  const ok = await confirmDialog({ title: 'Pedir otra dirección', text: 'playit te da una dirección nueva y la de ahora deja de andar para siempre. Vas a tener que pasarle la nueva a tus amigos.', okLabel: 'Cambiar la dirección', tone: 'red' });
  if (!ok) return;
  const result = await withBusy('Pidiendo otra dirección…', () => api.call('connection:newAddress', server.id));
  if (result) toast(result.address ? `Dirección nueva: ${result.address}` : 'Listo: la dirección nueva aparece cuando prendas el server.');
}

async function shareTunnel() {
  const server = selected();
  const ok = await confirmDialog({ title: 'Una dirección para todos', text: 'Tu túnel de playit pasa a ser el del grupo: lo prenda quien lo prenda, se entra siempre por la misma dirección. Los del grupo pueden usar tu túnel (no tu cuenta de Minecraft).', okLabel: 'Usar mi túnel para todos' });
  if (!ok) return;
  const status = await run(() => api.call('shared:shareTunnel', server.id));
  if (!status) return;
  state.shared[server.id] = status;
  closeModal('modal-connection');
  render();
  toast('Listo: ahora el server tiene una sola dirección para todos.');
}

async function unshareTunnel() {
  const server = selected();
  closeModal('modal-connection');
  const ok = await confirmDialog({ title: 'Sacar el túnel del grupo', text: 'Cada compu vuelve a dar su propia dirección según lo que elija acá (Tailscale, playit, directo…). La dirección del túnel deja de andar para este server hasta que lo vuelvas a activar.', okLabel: 'Sacar el túnel del grupo', tone: 'red' });
  if (!ok) return openConnection();
  const status = await run(() => api.call('shared:unshareTunnel', server.id));
  if (!status) return;
  state.shared[server.id] = status;
  render();
  openConnection();
  toast('Listo: elegí cómo entran tus amigos (por ejemplo Tailscale) y guardá.');
}

async function probeDirect() {
  $('conn-probe-text').textContent = 'Preguntándole al router…';
  const result = await run(() => api.call('connection:probe'));
  $('conn-probe-text').textContent = result ? `${result.ok ? '✓' : '✕'} ${result.text}` : '';
}

// Chat de voz en la tarjeta de la dirección.
function renderVoice(running) {
  const t = state.tunnel;
  const text = $('voice-text');
  text.hidden = !(running && (t.voiceAddress || t.voiceError));
  text.className = `check${t.voiceError ? ' bad' : ' ok'}`;
  text.textContent = t.voiceError ? `El chat de voz no tiene túnel: ${t.voiceError}` : t.voiceAddress ? '✓ El chat de voz tiene su propio túnel. Cada uno necesita el mod: "Preparar mi Minecraft".' : '';
}

// ---------- Fotos ----------

let photoTimer = null;

function showPhoto(e) {
  const box = $('photo-pop');
  $('photo-pop-img').src = e.thumb;
  $('photo-pop-text').textContent = `${e.by || 'Alguien'} subió una foto`;
  box.hidden = false;
  clearTimeout(photoTimer);
  photoTimer = setTimeout(() => {
    box.hidden = true;
  }, 8000);
  box.onclick = async () => {
    box.hidden = true;
    const server = state.servers.find((s) => s.id === e.serverId);
    if (!server) return;
    await selectServer(server.id);
    showTab('group');
  };
}

async function addPhotos(paths, hidden = false) {
  const server = selected();
  if (!server || !isAdmin()) return;
  // Si se está viendo un grupo de fotos, las nuevas van a ese.
  const viewing = gallery.serverId === server.id ? gallery.group : null;
  // Viendo las privadas, lo que se sube o arrastra también es privado.
  if (hidden || viewing === PRIVATE_GROUP) {
    const added = await run(() => api.call('group:addPhotos', server.id, paths, null, true));
    if (added) toast(added === 1 ? 'Foto privada guardada: la ves solo vos, en esta compu.' : `${added} fotos privadas guardadas: las ves solo vos, en esta compu.`);
    return;
  }
  const group = viewing;
  const where = group ? ` a "${photoGroupName(group)}"` : '';
  const count = await run(() => api.call('group:addPhotos', server.id, paths, group));
  if (count) toast(count === 1 ? `Foto subida${where}.` : `${count} fotos subidas${where}.`);
}

// ---------- Directo entre compus ----------

let joiningId = null;

function renderP2P(p2p) {
  state.p2p = p2p;
  const pending = Object.entries(p2p.groups).find(([, g]) => !g.joined);
  $('joining').hidden = !pending;
  joiningId = pending ? pending[0] : null;
  if (pending) {
    const g = pending[1];
    $('joining-text').textContent = !g.peers ? 'Buscando la compu de tu amigo… Tiene que tener Bloque abierto.' : g.percent ? `Bajando el server de tu amigo: ${g.percent}%` : 'Conectado con tu amigo. Empezando a bajar el server…';
  }
  const server = selected();
  if (server && currentTab() === 'settings') renderShareLive(server);
}

function bindConnection() {
  api.call('p2p:state').then(renderP2P).catch(() => {});
  api.on('p2p:state', renderP2P);
  api.on('p2p:joined', async (e) => {
    await reloadServers();
    await selectServer(e.serverId);
    toast(`Ya tenés "${e.name}". Lo podés prender cuando quieras.`);
  });
  $('joining-cancel').addEventListener('click', async () => {
    const ok = joiningId && (await confirmDialog({ title: '¿Cancelar?', text: 'Se deja de bajar el server. Te podés volver a sumar con el mismo código.', okLabel: 'Cancelar la descarga', tone: 'red' }));
    if (ok) await run(() => api.call('p2p:cancel', joiningId));
  });
  for (const id of ['conn-open', 'conn-open-unlinked']) $(id).addEventListener('click', openConnection);
  $('conn-cancel').addEventListener('click', () => closeModal('modal-connection'));
  $('conn-save').addEventListener('click', saveConnection);
  $('conn-new').addEventListener('click', newPlayitAddress);
  $('conn-probe').addEventListener('click', probeDirect);
  $('conn-share-tunnel').addEventListener('click', shareTunnel);
  $('conn-unshare-tunnel').addEventListener('click', unshareTunnel);
  $('conn-tailscale').addEventListener('click', () => run(() => api.call('tailscale:download')));
  $('tailscale-invite').addEventListener('click', () => run(() => api.call('open:external', 'tailscaleShare')));
  $('conn-duck').addEventListener('click', () => run(() => api.call('open:external', 'duckdns')));
  $('photos-add').addEventListener('click', () => addPhotos());
  $('photos-add-private').addEventListener('click', () => addPhotos(undefined, true));
  $('app-log').addEventListener('click', () => run(() => api.call('app:log')));
  const card = $('photos-card');
  card.addEventListener('dragover', (e) => e.preventDefault());
  card.addEventListener('drop', (e) => {
    e.preventDefault();
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    if (paths.length) addPhotos(paths);
  });
  api.on('group:photos', (e) => {
    if (e.thumb) showPhoto(e);
  });
}
