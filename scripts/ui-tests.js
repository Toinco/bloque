// Se ejecuta adentro de la ventana de Bloque (ver ui-test.js). Devuelve
// { passed, failed, log }.
(async () => {
  const log = [];
  let passed = 0;
  let failed = 0;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (id) => {
    const n = document.getElementById(id);
    return Boolean(n && !n.hidden && n.getClientRects().length);
  };
  async function check(name, fn) {
    try {
      const ok = await fn();
      if (ok === false) throw new Error('no se cumplió');
      passed++;
      log.push(`✓ ${name}`);
    } catch (err) {
      failed++;
      log.push(`✕ ${name}: ${err.message}`);
    }
  }
  const tab = async (name) => {
    document.querySelector(`.tab[data-tab="${name}"]`).click();
    await wait(400);
  };
  const close = async (id) => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await wait(150);
    if (!document.getElementById(id).hidden) throw new Error(`${id} no se cerró con Escape`);
  };

  await check('Lista de servers', () => document.querySelectorAll('.server-item').length === 2);
  await check('Waypoints del mapa: avisa que hay que cerrar el juego', async () => {
    await wait(500);
    const line = document.getElementById('waypoints-status');
    return visible('waypoints-status') && /7 waypoints/.test(line.textContent) && /Cerrá el Minecraft/.test(line.textContent);
  });
  await check('Hay nueve pestañas', () => document.querySelectorAll('.tab').length === 9);

  for (const name of ['console', 'chat', 'people', 'group', 'world', 'mods', 'perf', 'backups', 'settings']) {
    await check(`Pestaña ${name}`, async () => {
      await tab(name);
      return visible(`tab-${name}`) && document.querySelector(`.tab[data-tab="${name}"]`).getAttribute('aria-selected') === 'true';
    });
  }

  await check('Flechas cambian de pestaña', async () => {
    const first = document.querySelector('.tab[data-tab="console"]');
    first.click();
    first.focus();
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await wait(300);
    return document.querySelector('.tab.active').dataset.tab === 'chat';
  });

  await check('Botón del filtro del chat', async () => {
    await tab('chat');
    const toggle = document.getElementById('filter-toggle');
    toggle.click();
    await wait(1200);
    const on = /prendido/.test(document.getElementById('filter-title').textContent);
    toggle.click();
    await wait(1200);
    return on && /apagado/.test(document.getElementById('filter-title').textContent);
  });

  await check('Ventana de palabras del filtro', async () => {
    document.getElementById('filter-edit').click();
    await wait(200);
    if (!visible('modal-filter')) return false;
    // En Paper no se muestra la opción de avisar/echar.
    if (!document.getElementById('filter-action-row').hidden) throw new Error('sobra la opción para servers sin plugin');
    await close('modal-filter');
  });

  await check('Perfil de un jugador', async () => {
    await tab('people');
    await wait(500);
    const link = document.querySelector('.player-link');
    if (!link) throw new Error('no hay nombres para tocar');
    link.click();
    // El perfil busca la skin en los servidores de Mojang: puede tardar.
    for (let i = 0; i < 40 && !document.querySelectorAll('.achievement').length; i++) await wait(250);
    if (!visible('modal-profile')) return false;
    if (document.getElementById('profile-name').textContent !== 'Toinco') throw new Error('nombre equivocado');
    if (!document.querySelectorAll('.achievement').length) throw new Error(`sin logros (${document.getElementById('toast').textContent})`);
    await close('modal-profile');
  });

  await check('Grupo: votar', async () => {
    await tab('group');
    document.getElementById('vote-time').value = '21:30';
    document.getElementById('vote-form').requestSubmit();
    await wait(800);
    return /21:30/.test(document.getElementById('vote-slots').textContent);
  });

  await check('Grupo: agendar', async () => {
    const at = new Date(Date.now() + 3 * 24 * 3600 * 1000);
    at.setSeconds(0, 0);
    const pad = (n) => String(n).padStart(2, '0');
    document.getElementById('agenda-title').value = 'Matar al dragón';
    document.getElementById('agenda-at').value = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
    document.getElementById('agenda-form').requestSubmit();
    await wait(800);
    return /Matar al dragón/.test(document.getElementById('agenda-list').textContent);
  });

  await check('Grupo: eventos de fiesta', () => document.querySelectorAll('.party-card').length === 3);

  await check('Grupo: guardar fotos en grupos', async () => {
    const $ = (id) => document.getElementById(id);
    const photos = () => document.querySelectorAll('#photos-grid .photo').length;
    const groups = () => [...document.querySelectorAll('#photo-groups button')].map((b) => b.textContent).join(' | ');
    const expect = (what, want) => { if (what !== want) throw new Error(`${what} ≠ ${want}`); };
    expect(photos(), 3);
    document.querySelector('.photo-save').click();
    await wait(200);
    $('photo-save-name').value = 'Ubicaciones copadas';
    $('photo-save-form').requestSubmit();
    await wait(500);
    if (!document.querySelector('#photo-save-list input').checked) throw new Error('no quedó tildado');
    await close('modal-photo-save');
    await wait(600);
    expect(groups(), 'Todas (3) | Ubicaciones copadas (1)');
    // Elegir varias
    $('photos-pick').click();
    document.querySelectorAll('.photo-open').forEach((b) => b.click());
    $('photo-pick-save').click();
    await wait(200);
    if (!document.querySelector('#photo-save-list input').indeterminate) throw new Error('debería estar a medias');
    document.querySelector('#photo-save-list input').click();
    await wait(400);
    $('photo-save-close').click();
    await wait(600);
    expect(groups(), 'Todas (3) | Ubicaciones copadas (3)');
    // Ver el grupo, sacar una y cambiarle el nombre
    document.querySelectorAll('#photo-groups button')[1].click();
    await wait(500);
    $('photos-pick').click();
    document.querySelector('.photo-open').click();
    $('photo-pick-out').click();
    await wait(700);
    expect(photos(), 2);
    $('photo-group-rename').click();
    $('photo-group-name').value = 'Bases';
    $('photo-group-form').requestSubmit();
    await wait(700);
    expect(groups(), 'Todas (3) | Bases (2)');
    // Grupo vacío, y borrarlo
    $('photo-group-new').click();
    $('photo-group-name').value = 'Otro';
    $('photo-group-form').requestSubmit();
    await wait(700);
    expect(photos(), 0);
    $('photo-group-remove').click();
    await wait(200);
    $('confirm-ok').click();
    await wait(700);
    expect(groups(), 'Todas (3) | Bases (2)');
    return photos() === 3;
  });

  await check('Grupo: foto privada y volver a mostrarla', async () => {
    const $ = (id) => document.getElementById(id);
    const groups = () => [...document.querySelectorAll('#photo-groups button')].map((b) => b.textContent).join(' | ');
    document.querySelector('.photo-lock').click();
    await wait(700);
    if (!/Privadas \(1\)/.test(groups())) throw new Error(groups());
    const card = document.querySelector('.photo.private');
    if (!card || card.querySelector('.photo-save')) throw new Error('no quedó privada');
    [...document.querySelectorAll('#photo-groups button')].find((b) => /Privadas/.test(b.textContent)).click();
    await wait(500);
    if (document.querySelectorAll('#photos-grid .photo').length !== 1 || !$('photo-group-tools').hidden) throw new Error('vista de privadas');
    document.querySelector('.photo-lock').click();
    await wait(300);
    $('confirm-ok').click();
    await wait(800);
    return !/Privadas/.test(groups()) && document.querySelectorAll('#photos-grid .photo').length === 3;
  });

  await check('Mundo: editor del mapa abre y cierra', async () => {
    await tab('world');
    document.getElementById('mapeditor-open').click();
    await wait(800);
    if (!visible('modal-mapeditor')) return false;
    await close('modal-mapeditor');
  });

  await check('Mapa: marca privada con una foto del grupo', async () => {
    const $ = (id) => document.getElementById(id);
    $('mapeditor-open').click();
    await wait(800);
    document.querySelector('#map-tools [data-tool="mark"]').click();
    const canvas = $('map-canvas');
    const box = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, clientX: box.left + box.width / 2 + 50, clientY: box.top + box.height / 2, bubbles: true }));
    await wait(200);
    if (!visible('mark-form')) throw new Error('no se abrió la marca');
    if (!$('mark-scope').querySelector('[data-scope="private"]').classList.contains('active')) throw new Error('tendría que arrancar privada');
    if (!$('mark-scope').querySelector('[data-scope="group"]').disabled) throw new Error('sin compartir no hay grupo');
    $('mark-name').value = 'Mi casa';
    $('mark-name').dispatchEvent(new Event('input'));
    $('mark-icons').querySelector('[data-icon="casa"]').click();
    $('mark-photo-group').click();
    await wait(700);
    $('mark-picker').querySelector('.photo-open').click();
    await wait(400);
    if ($('mark-photos').children.length !== 1) throw new Error('no se adjuntó la foto');
    $('mark-save').click();
    await wait(700);
    const items = document.querySelectorAll('.mark-item');
    if (items.length !== 1 || !/Mi casa/.test(items[0].textContent) || !/Solo vos · 1 foto/.test(items[0].textContent)) throw new Error('lista: ' + $('marks-list').textContent);
    items[0].click();
    await wait(500);
    if (!$('mark-photos').querySelector('img')) throw new Error('no se ve la foto');
    $('mark-remove').click();
    await wait(200);
    $('confirm-ok').click();
    await wait(600);
    if (document.querySelectorAll('.mark-item').length) throw new Error('no se borró');
    await close('modal-mapeditor');
  });

  await check('Mundo: ventana de semillas', async () => {
    document.getElementById('world-new-toggle').click();
    await wait(100);
    document.getElementById('seed-open').click();
    await wait(200);
    if (!visible('modal-seed')) return false;
    document.getElementById('seed-random').click();
    await wait(300);
    if (!/^-?\d+$/.test(document.getElementById('seed-input').value)) throw new Error('la semilla al azar no es un número');
    await close('modal-seed');
  });

  await check('Mods: perfiles y revisión', async () => {
    await tab('mods');
    await wait(600);
    return visible('modprofiles-row') && visible('mods-check');
  });

  await check('Texturas: en Paper se pueden agregar varias', async () => {
    document.querySelector('#mods-kinds [data-kind="resourcepack"]').click();
    await wait(600);
    const title = document.getElementById('mods-installed-title').textContent;
    const note = document.getElementById('mods-note').textContent;
    document.querySelector('#mods-kinds [data-kind="addon"]').click();
    await wait(300);
    return title === 'Packs de texturas del server' && note.includes('/texturas');
  });

  await check('Rendimiento: prueba de Java y salud', async () => {
    await tab('perf');
    await wait(600);
    return visible('javatune-toggle') && /Todavía sin datos|días/.test(document.getElementById('health-summary').textContent);
  });

  await check('Historial: nube', async () => {
    await tab('backups');
    await wait(500);
    return visible('cloud-set');
  });

  await check('Ajustes: bot, celular, dormido y prueba', async () => {
    await tab('settings');
    await wait(500);
    return visible('bot-save') && visible('ntfy-setup') && visible('wake-toggle') && visible('clone-server') && document.getElementById('network-card').hidden;
  });

  await check('Explicación de errores', () => {
    const e = explainLine('java.lang.OutOfMemoryError: Java heap space');
    return e && /memoria/i.test(e.title);
  });

  await check('Ajustes de la app: accesibilidad y panel', async () => {
    document.getElementById('open-app-settings').click();
    await wait(500);
    if (!visible('modal-app')) return false;
    if (document.querySelectorAll('#font-scale button').length !== 3) throw new Error('faltan los tamaños de letra');
    if (!visible('web-toggle') || !visible('app-export')) throw new Error('faltan el panel o exportar');
    await close('modal-app');
  });

  await check('El foco vuelve al cerrar una ventana', async () => {
    const btn = document.getElementById('open-app-settings');
    btn.focus();
    btn.click();
    await wait(300);
    if (!document.getElementById('modal-app').contains(document.activeElement)) throw new Error('el foco no entró a la ventana');
    await close('modal-app');
    return document.activeElement === btn;
  });

  await check('Nuevo server: tipos Purpur y Folia, y modo Red', async () => {
    document.getElementById('new-server').click();
    await wait(300);
    const types = [...document.querySelectorAll('input[name="type"]')].map((r) => r.value);
    const ok = types.includes('purpur') && types.includes('folia') && document.querySelector('[data-mode="network"]');
    await close('modal-create');
    return Boolean(ok);
  });

  await check('Servers Fabric: sin plugin de filtro (avisar/echar)', async () => {
    document.querySelectorAll('.server-item')[1].click();
    await wait(600);
    await tab('chat');
    document.getElementById('filter-edit').click();
    await wait(200);
    const shown = !document.getElementById('filter-action-row').hidden;
    await close('modal-filter');
    return shown;
  });

  await check('Preparar mi Minecraft: "solo para vos" separado de "para todo el grupo"', async () => {
    await tab('mods');
    if (!visible('mods-mine-open')) throw new Error('falta el botón Solo para mí');
    document.getElementById('mods-mine-open').click();
    await wait(1500);
    for (const id of ['prepare-mine', 'prep-personal', 'prep-personal-search']) if (!visible(id)) throw new Error(`falta ${id}`);
    // El server de prueba no está compartido: no hay nada que recomendar al grupo.
    if (visible('prep-group-panel')) throw new Error('se ve el panel del grupo');
    closeModal('modal-prepare');
  });
  await check('Copia de otro a medio llegar: barra y aviso antes de prender', async () => {
    const server = selected();
    const before = { shared: server.shared, status: state.shared[server.id], p2p: state.p2p };
    try {
      server.shared = { p2p: true, sharedId: 'prueba', version: 3, folder: '/no' };
      state.p2p = { running: true, groups: { prueba: { joined: true, peers: 1, need: 5, percent: 40, devices: [] } } };
      const status = (incoming) => ({ available: true, p2p: true, upToDate: false, savedBy: 'ALAN (PC)', savedAt: new Date().toISOString(), players: [], incoming });
      state.shared[server.id] = status({ ready: false, percent: 45, have: 45 * 1024 * 1024, total: 100 * 1024 * 1024, savedBy: 'ALAN (PC)' });
      render();
      if (!visible('shared-progress')) throw new Error('no se ve la barra');
      if (document.getElementById('shared-bar').style.width !== '45%') throw new Error('la barra no está en 45%');
      if (!/ALAN: 45%/.test(document.getElementById('shared-text').textContent)) throw new Error(document.getElementById('shared-text').textContent);
      document.getElementById('power').click();
      await wait(300);
      if (!visible('modal-incoming')) throw new Error('no avisó que falta la última copia');
      if (!/45 MB de 100 MB/.test(document.getElementById('incoming-amount').textContent)) throw new Error('no dice cuánto falta');
      if (visible('incoming-anyway')) throw new Error('ofrece prender igual mientras se baja');
      // La compu de Alan se desconecta: ahora sí se puede prender con la propia.
      state.p2p.groups.prueba.peers = 0;
      renderIncomingModal();
      if (!visible('incoming-anyway')) throw new Error('no ofrece prender con la propia');
      // Termina de llegar: se cierra solo (sin prender, porque no lo pidió).
      state.shared[server.id] = status({ ready: true, percent: 100, have: 1, total: 1 });
      renderIncomingModal();
      await wait(100);
      if (visible('modal-incoming')) throw new Error('no se cerró al llegar');
      if (state.runner.serverId === server.id && state.runner.status !== 'stopped') throw new Error('se prendió sin pedirlo');
    } finally {
      server.shared = before.shared;
      state.p2p = before.p2p;
      if (before.status) state.shared[server.id] = before.status;
      else delete state.shared[server.id];
      if (!document.getElementById('modal-incoming').hidden) closeModal('modal-incoming');
      render();
    }
  });
  await check('Sin errores en la consola de la ventana', () => !(window.__bloqueErrors || []).length || (() => { throw new Error(window.__bloqueErrors.join(' | ')); })());

  return { passed, failed, log };
})();
