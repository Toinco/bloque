// Editor visual del mapa: el mundo visto desde arriba (dibujado por Bloque a
// partir de las regiones), con el spawn, el borde del mundo y las zonas
// protegidas encima. Se arrastra para moverse, la rueda o +/− para el zoom.

const mapEd = {
  info: null,
  known: new Set(), // regiones que existen: "x,z"
  tiles: new Map(), // "x,z" o "x,z,chica" → { bitmap, loading, stale, failed }
  loading: 0,
  opened: 0, // cambia cada vez que se abre, para ignorar respuestas viejas
  frame: null,
  width: 200, // tamaño de la vista, en píxeles de pantalla
  height: 200,
  cx: 0, // centro de la vista, en bloques
  cz: 0,
  scale: 0.5, // píxeles de pantalla por bloque
  tool: 'move',
  drag: null,
  zones: [],
  cursor: null,
  serverId: null,
};

// De lejos se usan imágenes de 128 × 128 en vez de 512 × 512.
const MAP_SMALL_BELOW = 0.2;
const MAP_LOADING_MAX = 4;
const MAP_KEEP_BIG = 60;
const MAP_KEEP_SMALL = 1200;

function mapCanvas() {
  return $('map-canvas');
}

function toWorld(px, py) {
  return { x: mapEd.cx + (px - mapEd.width / 2) / mapEd.scale, z: mapEd.cz + (py - mapEd.height / 2) / mapEd.scale };
}

function toScreen(x, z) {
  return { x: (x - mapEd.cx) * mapEd.scale + mapEd.width / 2, y: (z - mapEd.cz) * mapEd.scale + mapEd.height / 2 };
}

function clearMapTiles() {
  for (const t of mapEd.tiles.values()) if (t.bitmap) t.bitmap.close();
  mapEd.tiles = new Map();
  mapEd.loading = 0;
}

async function openMapEditor() {
  const server = selected();
  if (!server) return;
  const opened = ++mapEd.opened;
  mapEd.serverId = server.id;
  mapEd.info = null;
  mapEd.drag = null;
  mapEd.cursor = null;
  clearMapTiles();
  resetMapMarks();
  openModal('modal-mapeditor');
  $('map-note').textContent = 'Cargando el mapa…';
  const info = await run(() => api.call('world:mapInfo', server.id));
  if (opened !== mapEd.opened) return;
  if (!info) return closeModal('modal-mapeditor');
  mapEd.info = info;
  mapEd.known = new Set(info.regions.map((r) => `${r.x},${r.z}`));
  mapEd.zones = (info.zones || []).map((z) => ({ ...z, allowed: [...(z.allowed || [])] }));
  mapEd.cx = info.spawn.x;
  mapEd.cz = info.spawn.z;
  mapEd.scale = 0.5;
  setMapTool('move');
  $('map-note').textContent = info.regions.length
    ? `${isActive(server) ? 'El server está prendido: el spawn y el borde se aplican al momento. ' : 'Los cambios del spawn y el borde se aplican la próxima vez que prendas el server. '}Lo que se ve vacío todavía no se generó.`
    : server.shared
      ? 'En esta compu todavía no está el mundo, así que no se ve el dibujo. Igual podés marcar lugares con sus coordenadas.'
      : 'Este mundo todavía no se generó: prendé el server una vez para ver el mapa.';
  resizeMap();
  renderMapSide();
  drawMap();
  mapCanvas().focus();
  loadMapMarks();
}

function resizeMap() {
  const c = mapCanvas();
  const rect = c.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  mapEd.width = Math.max(200, Math.floor(rect.width));
  mapEd.height = Math.max(200, Math.floor(rect.height));
  c.width = Math.round(mapEd.width * dpr);
  c.height = Math.round(mapEd.height * dpr);
}

const mapTileKey = (x, z, small) => (small ? `${x},${z},chica` : `${x},${z}`);

async function loadMapTile(x, z, small, quick) {
  const key = mapTileKey(x, z, small);
  const { opened } = mapEd;
  const entry = mapEd.tiles.get(key) || { bitmap: null };
  entry.loading = true;
  entry.small = small;
  mapEd.tiles.set(key, entry);
  mapEd.loading++;
  try {
    const tile = await api.call('map:tile', mapEd.serverId, 'overworld', x, z, { small, quick });
    const bitmap = tile ? await createImageBitmap(new Blob([tile.image], { type: 'image/png' })) : null;
    if (opened !== mapEd.opened) {
      if (bitmap) bitmap.close();
      return;
    }
    if (entry.bitmap) entry.bitmap.close();
    entry.bitmap = bitmap;
    entry.stale = Boolean(tile && tile.stale);
    entry.failed = !tile;
  } catch {
    entry.stale = false;
    entry.failed = true;
  } finally {
    entry.loading = false;
    if (opened === mapEd.opened) {
      mapEd.loading--;
      drawMap();
    }
  }
}

// Carga lo que falta de lo que se está viendo, del centro hacia afuera. Lo que
// tiene una imagen vieja se vuelve a dibujar después, cuando ya se ve todo.
function pumpMapTiles(visible, small) {
  if (mapEd.loading >= MAP_LOADING_MAX) return;
  const mid = { x: mapEd.cx / 512 - 0.5, z: mapEd.cz / 512 - 0.5 };
  const todo = [];
  for (const { x, z } of visible) {
    const t = mapEd.tiles.get(mapTileKey(x, z, small));
    if (t && (t.loading || t.failed || (t.bitmap && !t.stale))) continue;
    todo.push({ x, z, stale: Boolean(t && t.stale), far: (x - mid.x) ** 2 + (z - mid.z) ** 2 });
  }
  todo.sort((a, b) => a.stale - b.stale || a.far - b.far);
  for (const t of todo.slice(0, MAP_LOADING_MAX - mapEd.loading)) loadMapTile(t.x, t.z, small, !t.stale);
}

// Para no llenar la memoria, se sueltan las imágenes que hace más que no se ven.
function trimMapTiles() {
  for (const [small, keep] of [[false, MAP_KEEP_BIG], [true, MAP_KEEP_SMALL]]) {
    const list = [...mapEd.tiles].filter(([, t]) => t.small === small && t.bitmap && !t.loading);
    if (list.length <= keep) continue;
    list.sort((a, b) => (a[1].seen || 0) - (b[1].seen || 0));
    for (const [key, t] of list.slice(0, list.length - keep)) {
      // Nunca las de este cuadro.
      if (t.seen === mapEd.frames) break;
      t.bitmap.close();
      mapEd.tiles.delete(key);
    }
  }
}

// Junta todos los cambios en un solo dibujo por cuadro de pantalla.
function drawMap() {
  if (mapEd.frame) return;
  mapEd.frame = requestAnimationFrame(() => {
    mapEd.frame = null;
    paintMap();
  });
}

function mapLabel(ctx, label, x, y) {
  ctx.lineJoin = 'round';
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(0,0,0,0.75)';
  ctx.strokeText(label, x, y);
  ctx.fillStyle = '#fff';
  ctx.fillText(label, x, y);
}

function paintMap() {
  const c = mapCanvas();
  if (!mapEd.info || $('modal-mapeditor').hidden) return;
  mapEd.frames = (mapEd.frames || 0) + 1;
  $('map-coords').textContent = mapEd.cursor ? `X ${Math.round(mapEd.cursor.x)}, Z ${Math.round(mapEd.cursor.z)}` : '';
  const ctx = c.getContext('2d');
  const dpr = c.width / mapEd.width;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingEnabled = mapEd.scale * dpr < 1;
  const tl = toWorld(0, 0);
  const br = toWorld(mapEd.width, mapEd.height);
  const small = mapEd.scale < MAP_SMALL_BELOW;
  const visible = [];
  // Bordes redondeados a píxeles enteros: sin rayitas entre una imagen y otra.
  const snap = (v) => Math.round(v * dpr) / dpr;
  for (let x = Math.floor(tl.x / 512); x <= Math.floor(br.x / 512); x++) {
    for (let z = Math.floor(tl.z / 512); z <= Math.floor(br.z / 512); z++) {
      if (!mapEd.known.has(`${x},${z}`)) continue;
      visible.push({ x, z });
      const best = mapEd.tiles.get(mapTileKey(x, z, small));
      const other = mapEd.tiles.get(mapTileKey(x, z, !small));
      const tile = best && best.bitmap ? best : other && other.bitmap ? other : null;
      const a = toScreen(x * 512, z * 512);
      const b = toScreen((x + 1) * 512, (z + 1) * 512);
      const [x0, y0] = [snap(a.x), snap(a.y)];
      const [w, h] = [snap(b.x) - x0, snap(b.y) - y0];
      if (tile) {
        tile.seen = mapEd.frames;
        ctx.drawImage(tile.bitmap, x0, y0, w, h);
      } else if (!(best && best.failed)) {
        ctx.fillStyle = 'rgba(127,127,127,0.12)';
        ctx.fillRect(x0, y0, w, h);
      }
    }
  }
  pumpMapTiles(visible, small);
  trimMapTiles();
  // Borde del mundo
  const border = mapEd.drag && mapEd.tool === 'border' ? squareFromDrag(mapEd.drag) : mapEd.info.border;
  if (border) {
    const a = toScreen(border.x - border.size / 2, border.z - border.size / 2);
    ctx.strokeStyle = '#e5533d';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.strokeRect(a.x, a.y, border.size * mapEd.scale, border.size * mapEd.scale);
    ctx.setLineDash([]);
  }
  // Zonas
  const zones = [...mapEd.zones];
  if (mapEd.drag && mapEd.tool === 'zone') zones.push({ ...rectFromDrag(mapEd.drag), name: 'Zona nueva', enabled: true });
  ctx.font = '600 12px system-ui, sans-serif';
  for (const z of zones) {
    const a = toScreen(Math.min(z.x1, z.x2), Math.min(z.z1, z.z2));
    const w = Math.abs(z.x2 - z.x1) * mapEd.scale;
    const h = Math.abs(z.z2 - z.z1) * mapEd.scale;
    ctx.fillStyle = z.enabled === false ? 'rgba(150,150,150,0.18)' : 'rgba(242,193,78,0.22)';
    ctx.fillRect(a.x, a.y, w, h);
    ctx.strokeStyle = z.enabled === false ? '#999' : '#f2c14e';
    ctx.lineWidth = 2;
    ctx.strokeRect(a.x, a.y, w, h);
    mapLabel(ctx, z.name, a.x + 4, a.y + 14);
  }
  // Spawn
  const s = toScreen(mapEd.info.spawn.x, mapEd.info.spawn.z);
  ctx.fillStyle = '#5ee0d6';
  ctx.strokeStyle = '#0b1a19';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(s.x, s.y, 7, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  mapLabel(ctx, 'Spawn', s.x + 10, s.y + 4);
  paintMapMarks(ctx);
}

function rectFromDrag(d) {
  return { x1: Math.round(d.start.x), z1: Math.round(d.start.z), x2: Math.round(d.end.x), z2: Math.round(d.end.z) };
}

function squareFromDrag(d) {
  const size = Math.max(16, Math.round(Math.max(Math.abs(d.end.x - d.start.x), Math.abs(d.end.z - d.start.z))));
  return { x: Math.round((d.start.x + d.end.x) / 2), z: Math.round((d.start.z + d.end.z) / 2), size };
}

function setMapTool(tool) {
  mapEd.tool = tool;
  setSegment($('map-tools'), 'tool', tool);
  mapCanvas().style.cursor = tool === 'move' ? 'grab' : 'crosshair';
}

function renderMapSide() {
  const info = mapEd.info;
  $('map-spawn').textContent = `X ${info.spawn.x}, Z ${info.spawn.z}${info.pendingWorld && info.pendingWorld.spawn ? ' (se aplica al prender)' : ''}`;
  $('map-border').textContent = info.border ? `${info.border.size.toLocaleString('es')} × ${info.border.size.toLocaleString('es')} bloques, centrado en X ${info.border.x}, Z ${info.border.z}` : 'Sin borde (el mundo es casi infinito)';
  $('map-border-off').hidden = !info.border;
  $('map-spawn-undo').hidden = !info.canUndoSpawn;
  $('map-zones').replaceChildren(
    ...(mapEd.zones.length
      ? mapEd.zones.map((z, i) => {
          const box = el('div', 'zone-item');
          const name = el('input');
          name.type = 'text';
          name.maxLength = 40;
          name.value = z.name;
          name.setAttribute('aria-label', 'Nombre de la zona');
          name.addEventListener('input', () => {
            z.name = name.value;
            drawMap();
          });
          const allowed = el('input');
          allowed.type = 'text';
          allowed.placeholder = 'Quiénes pueden construir (nombres separados por coma)';
          allowed.value = z.allowed.join(', ');
          allowed.addEventListener('input', () => {
            z.allowed = allowed.value.split(/[,\s]+/).filter(Boolean);
          });
          const row = el('div', 'row');
          const on = el('label', 'check-inline');
          const check = el('input');
          check.type = 'checkbox';
          check.checked = z.enabled !== false;
          check.addEventListener('change', () => {
            z.enabled = check.checked;
            drawMap();
          });
          on.append(check, document.createTextNode(' Activa'));
          row.append(
            on,
            el('span', 'muted small', `${Math.abs(z.x2 - z.x1)} × ${Math.abs(z.z2 - z.z1)}`),
            button('Ver', 'btn btn-ghost', () => {
              mapEd.cx = (z.x1 + z.x2) / 2;
              mapEd.cz = (z.z1 + z.z2) / 2;
              drawMap();
            }),
            button('Borrar', 'btn btn-ghost', async () => {
              const [gone] = mapEd.zones.splice(i, 1);
              renderMapSide();
              drawMap();
              if (!(await mapSaveZones(`Zona "${gone.name}" borrada.`))) {
                mapEd.zones.splice(i, 0, gone);
                renderMapSide();
                drawMap();
              }
            }),
          );
          box.append(name, allowed, row);
          return box;
        })
      : [emptyRow('Ninguna. Tocá "Nueva zona" y arrastrá sobre el mapa.')]),
  );
}

async function mapClickSpawn(world) {
  const result = await run(() => sharedCall(selected(), 'world:setSpawn', mapEd.serverId, { x: world.x, z: world.z }));
  if (!result) return;
  mapEd.info.spawn = { x: Math.round(world.x), z: Math.round(world.z), y: result.y };
  if (!result.applied) mapEd.info.pendingWorld = { ...(mapEd.info.pendingWorld || {}), spawn: true };
  mapEd.info.canUndoSpawn = true;
  renderMapSide();
  drawMap();
  setMapTool('move');
  toast(result.applied ? 'Spawn cambiado.' : 'Spawn guardado: se aplica cuando prendas el server.');
}

async function mapUndoSpawn() {
  const result = await run(() => sharedCall(selected(), 'world:undoSpawn', mapEd.serverId));
  if (!result) return;
  mapEd.info.spawn = { ...mapEd.info.spawn, ...result.spawn };
  if (mapEd.info.pendingWorld) {
    if (result.pending) mapEd.info.pendingWorld.spawn = true;
    else delete mapEd.info.pendingWorld.spawn;
  }
  mapEd.info.canUndoSpawn = Boolean(result.pending);
  mapEd.cx = result.spawn.x;
  mapEd.cz = result.spawn.z;
  renderMapSide();
  drawMap();
  toast(result.applied ? 'El spawn volvió a donde estaba.' : result.pending ? 'El spawn vuelve a donde estaba cuando prendas el server.' : 'Cambio del spawn cancelado.');
}

// Guarda las zonas como están en la lista (al borrar una, se guarda al toque).
async function mapSaveZones(message) {
  const saved = await run(() => sharedCall(selected(), 'world:setZones', mapEd.serverId, mapEd.zones));
  if (!saved) return false;
  mapEd.zones = saved;
  renderMapSide();
  drawMap();
  if (message) toast(message);
  return true;
}

async function mapSetBorder(border) {
  const result = await run(() => sharedCall(selected(), 'world:setBorder', mapEd.serverId, border));
  if (!result) return;
  mapEd.info.border = border;
  renderMapSide();
  drawMap();
  setMapTool('move');
  toast(result.applied ? (border ? 'Borde puesto.' : 'Borde sacado.') : 'Guardado: se aplica cuando prendas el server.');
}

function bindMapEditor() {
  const c = mapCanvas();
  segmented($('map-tools'), 'tool', setMapTool);
  $('mapeditor-open').addEventListener('click', openMapEditor);
  $('mapeditor-close').addEventListener('click', async () => {
    if (await leaveMapMark()) closeModal('modal-mapeditor');
  });
  const zoomTo = (scale, px, py) => {
    const before = toWorld(px, py);
    mapEd.scale = Math.max(0.03125, Math.min(8, scale));
    const after = toWorld(px, py);
    mapEd.cx += before.x - after.x;
    mapEd.cz += before.z - after.z;
    drawMap();
  };
  const zoom = (factor) => zoomTo(mapEd.scale * factor, mapEd.width / 2, mapEd.height / 2);
  $('map-zoom-in').addEventListener('click', () => zoom(2));
  $('map-zoom-out').addEventListener('click', () => zoom(0.5));
  // El trackpad manda muchos movimientos chiquitos y la rueda pocos grandes: el
  // zoom sigue el tamaño del movimiento.
  c.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const delta = e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY;
      zoomTo(mapEd.scale * Math.exp(Math.max(-0.35, Math.min(0.35, -delta * 0.003))), e.offsetX, e.offsetY);
    },
    { passive: false },
  );
  c.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !mapEd.info) return;
    const w = toWorld(e.offsetX, e.offsetY);
    if (mapEd.tool === 'spawn') return mapClickSpawn(w);
    if (mapEd.tool === 'mark') return startMapMark(w);
    c.setPointerCapture(e.pointerId);
    mapEd.drag = { start: w, end: w, px: e.offsetX, py: e.offsetY, cx: mapEd.cx, cz: mapEd.cz, moved: false };
    if (mapEd.tool === 'move') c.style.cursor = 'grabbing';
  });
  c.addEventListener('pointermove', (e) => {
    if (!mapEd.info) return;
    const d = mapEd.drag;
    if (d && Math.hypot(e.offsetX - d.px, e.offsetY - d.py) > 4) d.moved = true;
    if (d && mapEd.tool === 'move' && d.moved) {
      mapEd.cx = d.cx - (e.offsetX - d.px) / mapEd.scale;
      mapEd.cz = d.cz - (e.offsetY - d.py) / mapEd.scale;
    }
    const w = toWorld(e.offsetX, e.offsetY);
    mapEd.cursor = w;
    if (d && mapEd.tool !== 'move') d.end = w;
    if (!d && mapEd.tool === 'move') c.style.cursor = mapMarkAt(e.offsetX, e.offsetY) ? 'pointer' : 'grab';
    drawMap();
  });
  const finish = () => {
    const d = mapEd.drag;
    mapEd.drag = null;
    if (!d) return;
    if (mapEd.tool === 'move') {
      c.style.cursor = 'grab';
      const mark = !d.moved && mapMarkAt(d.px, d.py);
      if (mark) showMapMark(mark.id);
      return;
    }
    if (mapEd.tool === 'zone') {
      const r = rectFromDrag(d);
      if (Math.abs(r.x2 - r.x1) < 4 || Math.abs(r.z2 - r.z1) < 4) return drawMap();
      mapEd.zones.push({ id: `z${Date.now().toString(36)}`, name: `Zona ${mapEd.zones.length + 1}`, ...r, allowed: [], enabled: true });
      renderMapSide();
      setMapTool('move');
      toast('Zona agregada. Escribí quiénes pueden construir ahí y tocá "Guardar zonas".');
    }
    if (mapEd.tool === 'border') {
      const sq = squareFromDrag(d);
      if (sq.size < 32) return drawMap();
      mapSetBorder(sq);
    }
    drawMap();
  };
  c.addEventListener('pointerup', finish);
  c.addEventListener('pointercancel', () => {
    mapEd.drag = null;
    drawMap();
  });
  // Al cerrar la ventana se suelta la memoria de las imágenes.
  new MutationObserver(() => {
    if (!$('modal-mapeditor').hidden) return;
    mapEd.opened++;
    clearMapTiles();
    resetMapMarks();
  }).observe($('modal-mapeditor'), { attributes: true, attributeFilter: ['hidden'] });
  c.addEventListener('keydown', (e) => {
    if (!mapEd.info) return;
    const step = 64 / mapEd.scale;
    if (e.key === 'ArrowLeft') mapEd.cx -= step;
    else if (e.key === 'ArrowRight') mapEd.cx += step;
    else if (e.key === 'ArrowUp') mapEd.cz -= step;
    else if (e.key === 'ArrowDown') mapEd.cz += step;
    else if (e.key === '+' || e.key === '=') return zoom(2);
    else if (e.key === '-') return zoom(0.5);
    else return;
    e.preventDefault();
    drawMap();
  });
  $('map-border-off').addEventListener('click', () => mapSetBorder(null));
  $('map-zones-save').addEventListener('click', () => mapSaveZones(isActive(selected()) ? 'Zonas guardadas y activas.' : 'Zonas guardadas: se activan cuando prendas el server.'));
  $('map-spawn-undo').addEventListener('click', mapUndoSpawn);
  window.addEventListener('resize', () => {
    if (!$('modal-mapeditor').hidden && mapEd.info) {
      resizeMap();
      drawMap();
    }
  });
}

bindMapEditor();
