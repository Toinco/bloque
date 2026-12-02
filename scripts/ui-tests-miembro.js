// Cómo ve Bloque alguien que no es admin (ver ui-test.js, con --miembro).
(async () => {
  const log = [];
  let passed = 0;
  let failed = 0;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (id) => {
    const n = document.getElementById(id);
    return Boolean(n && n.getClientRects().length);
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
    await wait(700);
  };
  const shows = (...ids) => ids.forEach((id) => { if (!visible(id)) throw new Error(`falta ${id}`); });
  const hides = (...ids) => ids.forEach((id) => {
    if (!document.getElementById(id)) throw new Error(`no existe ${id}`);
    if (visible(id)) throw new Error(`se ve ${id}`);
  });
  const denied = async (channel, ...args) => {
    let error = null;
    await window.bloque.call(channel, ...args).catch((err) => (error = err.message));
    if (error !== 'Solo un admin puede hacer eso.') throw new Error(`${channel}: ${error || 'pasó'}`);
  };
  const id = (await window.bloque.call('servers:list'))[0].id;

  await check('Puede prender y unirse; no crear', () => { shows('power', 'join-shared', 'role-note'); hides('new-server'); });
  await check('Consola sin comandos', async () => { await tab('console'); shows('console'); hides('command-form'); });
  await check('Chat sin filtro', async () => { await tab('chat'); shows('chat-form'); hides('filter-toggle', 'filter-edit'); });
  await check('Jugadores solo para mirar', async () => {
    await tab('people');
    shows('wl-list', 'stats-table');
    hides('wl-form', 'wl-toggle', 'health-toggle');
    if (document.querySelector('.role-select:not(:disabled)')) throw new Error('se puede cambiar el rol');
    if ([...document.querySelectorAll('#wl-list .btn')].some((b) => b.getClientRects().length)) throw new Error('se puede quitar a alguien');
  });
  await check('Grupo: ve las fotos y vota', async () => {
    await tab('group');
    shows('photos-grid', 'vote-form');
    if (document.querySelectorAll('#photos-grid .photo-open').length !== 3) throw new Error('faltan fotos');
    hides('photos-add', 'agenda-form', 'party-grid', 'welcome-save');
    shows('photos-pick', 'photo-group-new');
    document.querySelector('.photo-save').click();
    await wait(200);
    document.getElementById('photo-save-name').value = 'De un miembro';
    document.getElementById('photo-save-form').requestSubmit();
    await wait(500);
    document.getElementById('photo-save-close').click();
    await wait(600);
    const group = [...document.querySelectorAll('#photo-groups button')].find((b) => b.textContent === 'De un miembro (1)');
    if (!group) throw new Error('no pudo guardar en un grupo');
    group.click();
    await wait(500);
    shows('photo-group-rename');
    hides('photo-group-remove');
  });
  await check('Mundo solo para mirar', async () => {
    await tab('world');
    shows('w-difficulty', 'mapeditor-open', 'export-zip');
    hides('world-save', 'import-zip', 'reset-end', 'prune-scan', 'version-check', 'type-change', 'world-new-toggle');
    if (!document.querySelector('#tab-world .world-card').inert) throw new Error('los ajustes se pueden tocar');
  });
  await check('Mods, rendimiento e historial solo para mirar', async () => {
    await tab('mods');
    hides('mods-search', 'mods-add-file', 'mods-folder');
    await tab('perf');
    shows('lag-find');
    hides('optimize', 'spark-find', 'javatune-toggle');
    await tab('backups');
    shows('backup-list', 'activity-list');
    hides('backup-now', 'backup-auto', 'cloud-set');
  });
  await check('En Ajustes solo la memoria de su compu', async () => {
    await tab('settings');
    shows('set-ram', 'save-settings');
    hides('set-name', 'set-offline', 'auto-restart');
    onShortcut('new');
    await wait(200);
    hides('modal-create');
  });
  await check('Puede elegir cómo entran a su compu, sin tocar el puerto', async () => {
    document.getElementById('conn-open').click();
    await wait(300);
    shows('conn-modes');
    if (!document.getElementById('conn-port').disabled) throw new Error('puede cambiar el puerto');
    closeModal('modal-connection');
  });
  await check('Ajustes de la app: sí los suyos, no los del admin', async () => {
    document.getElementById('open-app-settings').click();
    await wait(500);
    shows('app-sounds');
    hides('app-import', 'app-export', 'app-cf-key', 'invites-card');
    closeModal('modal-app');
  });
  await check('Aunque se salte la interfaz, no puede cambiar nada', async () => {
    await denied('server:command', 'op yo');
    await denied('servers:update', id, { name: 'x' });
    await denied('connection:set', id, { mode: 'playit', port: 25570 });
    await denied('servers:delete', id);
    await denied('servers:create', {});
    await denied('world:set', id, {});
    await denied('players:setAdmin', id, 'yo', true);
    await denied('group:addPhotos', id, []);
    await denied('photoGroups:remove', id, 'x');
    await denied('backups:restore', id, 'x');
    await denied('invites:setAdmin', 'yo', true);
    await denied('client:prepare', id, { forGroup: true });
    await denied('client:groupExtras', id, { sodium: true });
    await denied('diagnose:fix', id, { kind: 'ram', ramMb: 1024 });
  });
  await check('Puede elegir mods, texturas y shaders solo para él, pero no para todos', async () => {
    const info = await window.bloque.call('personal:list', id);
    if (!Array.isArray(info.items)) throw new Error('sin lista');
    await tab('mods');
    shows('mods-mine-open');
    document.getElementById('mods-mine-open').click();
    await wait(1500);
    shows('prep-personal', 'prep-personal-search');
    hides('prep-group-panel');
    closeModal('modal-prepare');
  });
  await check('Puede votar', async () => Boolean(await window.bloque.call('group:vote', id, '21:30')));
  await check('El código BLOQUE-… se puede pegar entero', async () => {
    const input = document.getElementById('join-code');
    const code = `BLOQUE-${'A'.repeat(56)}-${'0'.repeat(32)}-${'F'.repeat(32)}`;
    input.value = code;
    input.dispatchEvent(new Event('input'));
    if (input.value !== code) throw new Error(input.value);
    input.value = 'ab12c3d4e5';
    input.dispatchEvent(new Event('input'));
    if (input.value !== 'AB12C-3D4E5') throw new Error(input.value);
  });
  await check('Sin errores en la consola de la ventana', () => {
    if (window.__bloqueErrors.length) throw new Error(window.__bloqueErrors.join(' | '));
  });
  return { passed, failed, log };
})();
