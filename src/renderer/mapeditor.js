// Editor visual del mapa: el mundo visto desde arriba (dibujado por Bloque a
// partir de las regiones), con el spawn, el borde del mundo y las zonas
// protegidas encima. Se arrastra para moverse, la rueda o +/− para el zoom.

const mapEd = {
  info: null,
  tiles: new Map(), // "x,z" → { img, ready } | 'none'
  cx: 0, // centro de la vista, en bloques
  cz: 0,
  scale: 0.5, // píxeles de pantalla por bloque
  tool: 'move',
  drag: null,
  zones: [],
  hover: null,
  serverId: null,
};

function mapCanvas() {
  return $('map-canvas');
}

function toWorld(px, py) {
  const c = mapCanvas();
  return { x: mapEd.cx + (px - c.width / 2) / mapEd.scale, z: mapEd.cz + (py - c.height / 2) / mapEd.scale };
}

function toScreen(x, z) {
  const c = mapCanvas();
  return { x: (x - mapEd.cx) * mapEd.scale + c.width / 2, y: (z - mapEd.cz) * mapEd.scale + c.height / 2 };
}

async function openMapEditor() {
  const server = selected();
  if (!server) return;
  mapEd.serverId = server.id;
  mapEd.tiles = new Map();
  openModal('modal-mapeditor');
  $('map-note').textContent = 'Cargando el mapa…';
  const info = await run(() => api.call('world:mapInfo', server.id));
  if (!info) return closeModal('modal-mapeditor');
  mapEd.info = info;
  mapEd.zones = (info.zones || []).map((z) => ({ ...z, allowed: [...(z.allowed || [])] }));
  mapEd.cx = info.spawn.x;
  mapEd.cz = info.spawn.z;
  mapEd.scale = 0.5;
  setMapTool('move');
  $('map-note').textContent = info.regions.length
    ? `${isActive(server) ? 'El server está prendido: el spawn y el borde se aplican al momento. ' : 'Los cambios del spawn y el borde se aplican la próxima vez que prendas el server. '}Las partes grises todavía no se generaron.`
    : 'Este mundo todavía no se generó: prendé el server una vez para ver el mapa.';
  resizeMap();
  renderMapSide();
  drawMap();
  mapCanvas().focus();
}

function resizeMap() {
  const c = mapCanvas();
  const rect = c.getBoundingClientRect();
  c.width = Math.max(200, Math.floor(rect.width));
  c.height = Math.max(200, Math.floor(rect.height));
}

function tileFor(x, z) {
  const key = `${x},${z}`;
  if (mapEd.tiles.has(key)) return mapEd.tiles.get(key);
  const exists = mapEd.info.regions.some((r) => r.x === x && r.z === z);
  if (!exists) {
    mapEd.tiles.set(key, 'none');
    return 'none';
  }
  const entry = { img: new Image(), ready: false };
  mapEd.tiles.set(key, entry);
  api
    .call('map:tile', mapEd.serverId, 'overworld', x, z)
    .then((data) => {
      if (!data) return;
      entry.img.onload = () => {
        entry.ready = true;
        drawMap();
      };
      entry.img.src = data;
    })
    .catch(() => {});
  return entry;
}

function drawMap() {
  const c = mapCanvas();
  if (!mapEd.info || $('modal-mapeditor').hidden) return;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = mapEd.scale < 1;
  const css = getComputedStyle(document.documentElement);
  ctx.fillStyle = css.getPropertyValue('--bg-2') || '#151a21';
  ctx.fillRect(0, 0, c.width, c.height);
  const tl = toWorld(0, 0);
  const br = toWorld(c.width, c.height);
  for (let rx = Math.floor(tl.x / 512); rx <= Math.floor(br.x / 512); rx++) {
    for (let rz = Math.floor(tl.z / 512); rz <= Math.floor(br.z / 512); rz++) {
      const tile = tileFor(rx, rz);
      const p = toScreen(rx * 512, rz * 512);
      const size = 512 * mapEd.scale;
      if (tile === 'none') continue;
      if (tile.ready) ctx.drawImage(tile.img, p.x, p.y, size, size);
      else {
        ctx.fillStyle = 'rgba(127,127,127,0.15)';
        ctx.fillRect(p.x, p.y, size, size);
      }
    }
  }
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
    ctx.fillStyle = '#fff';
    ctx.shadowColor = 'rgba(0,0,0,0.8)';
    ctx.shadowBlur = 3;
    ctx.fillText(z.name, a.x + 4, a.y + 14);
    ctx.shadowBlur = 0;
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
  ctx.fillStyle = '#fff';
  ctx.shadowColor = 'rgba(0,0,0,0.8)';
  ctx.shadowBlur = 3;
  ctx.fillText('Spawn', s.x + 10, s.y + 4);
  ctx.shadowBlur = 0;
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
  $('mapeditor-close').addEventListener('click', () => closeModal('modal-mapeditor'));
  const zoom = (factor) => {
    mapEd.scale = Math.max(0.0625, Math.min(8, mapEd.scale * factor));
    drawMap();
  };
  $('map-zoom-in').addEventListener('click', () => zoom(2));
  $('map-zoom-out').addEventListener('click', () => zoom(0.5));
  c.addEventListener('wheel', (e) => {
    e.preventDefault();
    const before = toWorld(e.offsetX, e.offsetY);
    mapEd.scale = Math.max(0.0625, Math.min(8, mapEd.scale * (e.deltaY < 0 ? 1.25 : 0.8)));
    const after = toWorld(e.offsetX, e.offsetY);
    mapEd.cx += before.x - after.x;
    mapEd.cz += before.z - after.z;
    drawMap();
  });
  c.addEventListener('mousedown', (e) => {
    const w = toWorld(e.offsetX, e.offsetY);
    if (mapEd.tool === 'spawn') return mapClickSpawn(w);
    mapEd.drag = { start: w, end: w, px: e.offsetX, py: e.offsetY, cx: mapEd.cx, cz: mapEd.cz };
    if (mapEd.tool === 'move') c.style.cursor = 'grabbing';
  });
  c.addEventListener('mousemove', (e) => {
    const w = toWorld(e.offsetX, e.offsetY);
    $('map-coords').textContent = `X ${Math.round(w.x)}, Z ${Math.round(w.z)}`;
    if (!mapEd.drag) return;
    if (mapEd.tool === 'move') {
      mapEd.cx = mapEd.drag.cx - (e.offsetX - mapEd.drag.px) / mapEd.scale;
      mapEd.cz = mapEd.drag.cz - (e.offsetY - mapEd.drag.py) / mapEd.scale;
    } else mapEd.drag.end = w;
    drawMap();
  });
  const finish = () => {
    const d = mapEd.drag;
    mapEd.drag = null;
    if (!d) return;
    if (mapEd.tool === 'move') {
      c.style.cursor = 'grab';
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
  c.addEventListener('mouseup', finish);
  c.addEventListener('mouseleave', () => {
    if (mapEd.drag && mapEd.tool === 'move') finish();
  });
  c.addEventListener('keydown', (e) => {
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
    if (!$('modal-mapeditor').hidden) {
      resizeMap();
      drawMap();
    }
  });
}

bindMapEditor();
