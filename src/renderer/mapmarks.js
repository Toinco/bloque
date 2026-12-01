// Marcas del mapa: cada uno marca lo que quiera y le adjunta fotos. Las
// privadas ("Solo yo") y las fotos propias no salen de esta compu.

const MARK_ICONS = {
  lugar: { label: 'Lugar', emoji: '📍', color: '#5b8def' },
  casa: { label: 'Casa', emoji: '🏠', color: '#c98a4b' },
  aldea: { label: 'Aldea', emoji: '🔔', color: '#e8b84a' },
  mina: { label: 'Mina', emoji: '⛏️', color: '#8b98a8' },
  tesoro: { label: 'Tesoro', emoji: '💎', color: '#3fbfb5' },
  portal: { label: 'Portal', emoji: '🌀', color: '#9b6bdf' },
  granja: { label: 'Granja', emoji: '🌾', color: '#5fbf4a' },
  peligro: { label: 'Peligro', emoji: '💀', color: '#e5533d' },
};
const MARK_POLL_MS = 10000;
const MARK_PHOTOS_MAX = 12;

const mapMarks = {
  list: [],
  shared: false,
  groupReady: false,
  filter: 'all',
  draft: null, // la marca abierta (nueva o existente), con lo que se va cambiando
  picker: null, // elegir fotos de la galería del grupo: { data, group, limit }
  saving: false,
  timer: null,
  thumbs: new Map(), // "clase/foto" → promesa con la miniatura
};

function resetMapMarks() {
  clearInterval(mapMarks.timer);
  Object.assign(mapMarks, { list: [], shared: false, groupReady: false, filter: 'all', draft: null, picker: null, saving: false, timer: null, thumbs: new Map() });
  setSegment($('marks-filter'), 'filter', 'all');
  renderMapMarks();
}

async function loadMapMarks() {
  const { opened, serverId } = mapEd;
  clearInterval(mapMarks.timer);
  const refresh = async (quiet) => {
    const call = () => api.call('marks:list', serverId);
    const data = quiet ? await call().catch(() => null) : await run(call);
    if (!data || opened !== mapEd.opened) return;
    const changed = JSON.stringify([data.marks, data.groupReady]) !== JSON.stringify([mapMarks.list, mapMarks.groupReady]);
    Object.assign(mapMarks, { list: data.marks, shared: data.shared, groupReady: data.groupReady });
    if (!changed && quiet) return;
    // Mientras se está escribiendo una marca no se toca el formulario.
    if (!mapMarks.draft) renderMapMarks();
    drawMap();
  };
  await refresh(false);
  // Las marcas que ponen los demás van apareciendo solas.
  clearInterval(mapMarks.timer);
  if (opened === mapEd.opened) mapMarks.timer = setInterval(() => refresh(true), MARK_POLL_MS);
}

function shownMapMarks() {
  return mapMarks.list.filter((m) => mapMarks.filter === 'all' || m.scope === mapMarks.filter);
}

// ---------- En el mapa ----------

function markPins() {
  const { draft } = mapMarks;
  const list = shownMapMarks().filter((m) => !draft || m.id !== draft.id);
  return draft ? [...list, draft] : list;
}

function mapMarkAt(px, py) {
  let best = null;
  let near = 15;
  for (const m of markPins()) {
    if (!m.id) continue;
    const p = toScreen(m.x, m.z);
    const far = Math.hypot(p.x - px, p.y - py);
    if (far < near) [best, near] = [m, far];
  }
  return best;
}

function paintMapMarks(ctx) {
  const { draft } = mapMarks;
  for (const m of markPins()) {
    const p = toScreen(m.x, m.z);
    if (p.x < -160 || p.y < -20 || p.x > mapEd.width + 20 || p.y > mapEd.height + 20) continue;
    const icon = MARK_ICONS[m.icon] || MARK_ICONS.lugar;
    const open = m === draft;
    const r = open ? 15 : 12;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = icon.color;
    ctx.fill();
    ctx.lineWidth = open ? 3 : 2;
    ctx.strokeStyle = open ? '#fff' : 'rgba(8,11,15,0.85)';
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `${open ? 16 : 13}px system-ui, sans-serif`;
    ctx.fillStyle = '#fff';
    ctx.fillText(icon.emoji, p.x, p.y + 1);
    if (m.scope === 'private') {
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillText('🔒', p.x + r - 1, p.y + r - 2);
    }
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.font = '600 12px system-ui, sans-serif';
    if (open || mapEd.scale >= 0.12) mapLabel(ctx, m.name || 'Marca nueva', p.x + r + 6, p.y + 4);
  }
}

// ---------- Abrir, crear y guardar ----------

function centerMapOn(m) {
  mapEd.cx = m.x;
  mapEd.cz = m.z;
  drawMap();
}

// Antes de salir de una marca con cambios sin guardar, pregunta.
async function leaveMapMark() {
  const d = mapMarks.draft;
  if (!d || JSON.stringify(markInput(d)) === d.saved) return true;
  return confirmDialog({ title: 'Cambios sin guardar', text: 'Si seguís, se pierde lo que cambiaste en esta marca.', okLabel: 'Descartar' });
}

const markInput = (d) => ({ id: d.id, x: d.x, z: d.z, name: d.name, note: d.note, icon: d.icon, scope: d.scope, photos: d.photos });

function openMapDraft(mark) {
  mapMarks.draft = { ...mark, photos: [...mark.photos] };
  mapMarks.draft.saved = JSON.stringify(markInput(mapMarks.draft));
  mapMarks.picker = null;
  renderMapMarks();
  drawMap();
  document.querySelector('.map-side').scrollTop = 0;
}

async function startMapMark(world) {
  setMapTool('move');
  if (!(await leaveMapMark())) return;
  openMapDraft({ id: null, x: Math.round(world.x), z: Math.round(world.z), name: '', note: '', icon: 'lugar', scope: 'private', mine: true, photos: [] });
  // Poner una marca ya cuenta como cambio.
  mapMarks.draft.saved = '';
  $('mark-name').focus();
}

async function showMapMark(id, { center = false } = {}) {
  if (mapMarks.draft && mapMarks.draft.id === id) return;
  if (!(await leaveMapMark())) return;
  const mark = mapMarks.list.find((m) => m.id === id);
  if (!mark) return;
  openMapDraft(mark);
  if (center) centerMapOn(mark);
}

async function closeMapMark() {
  if (!(await leaveMapMark())) return;
  mapMarks.draft = null;
  mapMarks.picker = null;
  renderMapMarks();
  drawMap();
}

async function saveMapMark(event) {
  event.preventDefault();
  const d = mapMarks.draft;
  if (!d || mapMarks.saving) return;
  const { opened } = mapEd;
  mapMarks.saving = true;
  $('mark-save').disabled = true;
  const id = await run(() => api.call('marks:save', mapEd.serverId, markInput(d)));
  $('mark-save').disabled = false;
  mapMarks.saving = false;
  if (!id || opened !== mapEd.opened) return;
  mapMarks.draft = null;
  mapMarks.picker = null;
  await loadMapMarks();
  toast(!d.mine ? 'Tus fotos quedaron guardadas: las ves solo vos.' : d.scope === 'group' ? 'Marca guardada: la ve todo el grupo.' : 'Marca guardada: la ves solo vos.');
}

async function removeMapMark() {
  const d = mapMarks.draft;
  const ok = await confirmDialog({
    title: `Borrar "${d.name}"`,
    text: d.scope === 'group' ? 'Se borra la marca para todo el grupo. Las fotos de la galería no se borran, pero tus fotos privadas de esta marca sí.' : 'Se borran la marca y tus fotos privadas adjuntas. Las fotos de la galería no se borran.',
    okLabel: 'Borrar marca',
  });
  if (!ok || !(await run(() => api.call('marks:remove', mapEd.serverId, d.id)))) return;
  mapMarks.draft = null;
  mapMarks.picker = null;
  await loadMapMarks();
  toast('Marca borrada.');
}

// ---------- Panel ----------

function renderMapMarks() {
  const { draft } = mapMarks;
  $('marks-panel').hidden = Boolean(draft);
  $('mark-form').hidden = !draft;
  for (const node of document.querySelectorAll('.map-world')) node.hidden = Boolean(draft);
  if (draft) return renderMapMarkForm();
  const list = shownMapMarks();
  $('marks-filter').hidden = !mapMarks.shared;
  $('marks-list').replaceChildren(
    ...(list.length
      ? list.map((m) => {
          const item = button('', 'mark-item', () => showMapMark(m.id, { center: true }));
          const icon = MARK_ICONS[m.icon] || MARK_ICONS.lugar;
          const badge = el('span', 'mark-badge', icon.emoji);
          badge.style.background = icon.color;
          const info = el('span', 'mark-info');
          const who = m.scope === 'private' ? '🔒 Solo vos' : m.mine ? 'Del grupo · la pusiste vos' : `Del grupo · ${shortName(m.by)}`;
          const photos = m.photos.length ? ` · ${m.photos.length} foto${m.photos.length === 1 ? '' : 's'}` : '';
          info.append(el('strong', null, m.name), el('span', 'muted small', `X ${m.x}, Z ${m.z}`), el('span', 'muted small', who + photos));
          item.append(badge, info);
          return item;
        })
      : [emptyRow(mapMarks.filter === 'all' ? 'Ninguna. Tocá "Marcar" y después el lugar en el mapa.' : 'No hay marcas de este tipo.')]),
  );
}

function renderMapMarkForm() {
  const d = mapMarks.draft;
  $('mark-title').textContent = !d.id ? 'Marca nueva' : d.mine ? 'Tu marca' : `Marca de ${shortName(d.by)}`;
  for (const key of ['name', 'note', 'x', 'z']) {
    $(`mark-${key}`).value = d[key];
    $(`mark-${key}`).readOnly = !d.mine;
  }
  $('mark-note-field').hidden = !d.mine && !d.note;
  $('mark-icons').hidden = !d.mine;
  for (const b of $('mark-icons').children) {
    b.classList.toggle('active', b.dataset.icon === d.icon);
    b.setAttribute('aria-pressed', String(b.dataset.icon === d.icon));
  }
  $('mark-scope-field').hidden = !d.mine;
  $('mark-remove').hidden = !d.id || !d.mine;
  renderMapMarkScope();
  renderMapMarkPhotos();
}

function renderMapMarkScope() {
  const d = mapMarks.draft;
  setSegment($('mark-scope'), 'scope', d.scope);
  for (const b of $('mark-scope').children) b.setAttribute('aria-pressed', String(b.dataset.scope === d.scope));
  $('mark-scope').querySelector('[data-scope="group"]').disabled = !mapMarks.groupReady && d.scope !== 'group';
  $('mark-scope-note').textContent = d.scope === 'group'
    ? 'La ven todos los del grupo. Tus fotos privadas las seguís viendo solo vos.'
    : `Queda en esta compu: nadie más la puede ver.${mapMarks.groupReady ? '' : mapMarks.shared ? ' Para mostrarla al grupo, falta la carpeta compartida.' : ' Para mostrarla al grupo, primero compartí el server.'}`;
}

function markThumb(photo) {
  const key = `${photo.kind}/${photo.name}`;
  if (!mapMarks.thumbs.has(key)) mapMarks.thumbs.set(key, api.call('marks:thumb', mapEd.serverId, photo).catch(() => null));
  return mapMarks.thumbs.get(key);
}

function renderMapMarkPhotos() {
  const d = mapMarks.draft;
  $('mark-photos').replaceChildren(
    ...d.photos.map((photo, i) => {
      const card = el('div', 'photo');
      const open = el('button', 'photo-open');
      open.type = 'button';
      open.setAttribute('aria-label', 'Ver la foto');
      open.append(el('span', 'photo-meta', photo.kind === 'private' ? '🔒 Solo vos' : 'Del grupo'));
      open.addEventListener('click', () => run(() => api.call('marks:openPhoto', mapEd.serverId, photo)));
      markThumb(photo).then((src) => {
        if (src) return open.prepend(img(src, 'photo-img'));
        open.prepend(el('span', 'mark-photo-gone', 'Esta foto ya no está o todavía no llegó.'));
      });
      card.append(open);
      if (d.mine || photo.kind === 'private') {
        const out = button('×', 'photo-save', () => {
          d.photos.splice(i, 1);
          renderMapMarkPhotos();
        });
        out.setAttribute('aria-label', 'Sacar la foto de la marca');
        card.append(out);
      }
      return card;
    }),
  );
  const full = d.photos.length >= MARK_PHOTOS_MAX;
  $('mark-photo-group').hidden = !d.mine;
  $('mark-photo-group').disabled = full;
  $('mark-photo-own').disabled = full;
  $('mark-photo-group').setAttribute('aria-expanded', String(Boolean(mapMarks.picker)));
  $('mark-save').hidden = false;
  renderMapPicker();
}

async function addOwnPhotos() {
  const d = mapMarks.draft;
  const added = await run(() => api.call('marks:importPhotos', mapEd.serverId));
  if (!added || mapMarks.draft !== d) return;
  d.photos.push(...added.slice(0, MARK_PHOTOS_MAX - d.photos.length));
  renderMapMarkPhotos();
}

// ---------- Elegir fotos de la galería del grupo ----------

async function loadMapPicker() {
  const { picker } = mapMarks;
  const data = await run(() => api.call('group:photos', mapEd.serverId, { group: picker.group, limit: picker.limit, publicOnly: true }));
  if (!data || mapMarks.picker !== picker) return;
  picker.data = data;
  renderMapPicker();
}

function toggleMapPicker() {
  mapMarks.picker = mapMarks.picker ? null : { data: null, group: null, limit: 24 };
  renderMapMarkPhotos();
  if (mapMarks.picker) loadMapPicker();
}

function renderMapPicker() {
  const { picker, draft } = mapMarks;
  const box = $('mark-picker');
  box.hidden = !picker;
  if (!picker) return;
  if (!picker.data) return box.replaceChildren(el('span', 'muted small', 'Cargando las fotos…'));
  const parts = [];
  if (picker.data.groups && picker.data.groups.length) {
    const select = el('select');
    select.setAttribute('aria-label', 'Grupo de fotos');
    for (const g of [{ id: '', name: 'Todas las fotos' }, ...picker.data.groups]) {
      const option = el('option', null, g.name);
      option.value = g.id;
      select.append(option);
    }
    select.value = picker.group || '';
    select.addEventListener('change', () => {
      picker.group = select.value || null;
      picker.limit = 24;
      loadMapPicker();
    });
    parts.push(select);
  }
  if (!picker.data.photos.length) parts.push(emptyRow('Todavía no hay fotos en la galería del grupo.'));
  const grid = el('div', 'mark-photos');
  for (const p of picker.data.photos) {
    const key = p.name.replace(/\.(png|jpe?g|webp)$/i, '');
    const at = draft.photos.findIndex((x) => x.kind === 'group' && x.name === key);
    const card = el('div', `photo${at >= 0 ? ' picked' : ''}`);
    const open = el('button', 'photo-open');
    open.type = 'button';
    open.setAttribute('aria-pressed', String(at >= 0));
    open.setAttribute('aria-label', `Foto de ${p.by ? shortName(p.by) : 'la galería'}, ${timeAgo(p.at)}`);
    if (p.thumb) open.append(img(p.thumb, 'photo-img'));
    open.append(el('span', 'photo-meta', `${p.by ? shortName(p.by) : ''} ${timeAgo(p.at)}`.trim()));
    open.addEventListener('click', () => {
      if (at >= 0) draft.photos.splice(at, 1);
      else if (draft.photos.length >= MARK_PHOTOS_MAX) return toast(`Hasta ${MARK_PHOTOS_MAX} fotos por marca.`, true);
      else draft.photos.push({ kind: 'group', name: key });
      renderMapMarkPhotos();
    });
    card.append(open);
    grid.append(card);
  }
  parts.push(grid);
  if (picker.data.shown > picker.data.photos.length) {
    parts.push(
      button('Ver más', 'btn btn-ghost self-start', () => {
        picker.limit += 24;
        loadMapPicker();
      }),
    );
  }
  parts.push(button('Listo', 'btn self-start', toggleMapPicker));
  box.replaceChildren(...parts);
}

function bindMapMarks() {
  $('mark-icons').replaceChildren(
    ...Object.entries(MARK_ICONS).map(([key, icon]) => {
      const b = button(icon.emoji, 'mark-icon', () => {
        mapMarks.draft.icon = key;
        renderMapMarkForm();
        drawMap();
      });
      b.dataset.icon = key;
      b.title = icon.label;
      b.setAttribute('aria-label', icon.label);
      b.style.setProperty('--mark', icon.color);
      return b;
    }),
  );
  segmented($('marks-filter'), 'filter', (value) => {
    mapMarks.filter = value;
    renderMapMarks();
    drawMap();
  });
  segmented($('mark-scope'), 'scope', (value) => {
    mapMarks.draft.scope = value;
    renderMapMarkScope();
    drawMap();
  });
  for (const key of ['name', 'note']) {
    $(`mark-${key}`).addEventListener('input', () => {
      mapMarks.draft[key] = $(`mark-${key}`).value;
      drawMap();
    });
  }
  for (const key of ['x', 'z']) {
    $(`mark-${key}`).addEventListener('input', () => {
      const value = $(`mark-${key}`).valueAsNumber;
      if (!Number.isFinite(value)) return;
      mapMarks.draft[key] = Math.round(value);
      drawMap();
    });
  }
  // Escape vuelve de la marca a la lista antes de cerrar el mapa.
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || $('modal-mapeditor').hidden) return;
      const asking = !$('modal-confirm').hidden;
      if (!asking && !mapMarks.draft) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (asking) $('confirm-cancel').click();
      else closeMapMark();
    },
    true,
  );
  $('mark-form').addEventListener('submit', saveMapMark);
  $('mark-cancel').addEventListener('click', closeMapMark);
  $('mark-remove').addEventListener('click', removeMapMark);
  $('mark-photo-group').addEventListener('click', toggleMapPicker);
  $('mark-photo-own').addEventListener('click', addOwnPhotos);
  $('mark-center').addEventListener('click', () => centerMapOn(mapMarks.draft));
}

bindMapMarks();
