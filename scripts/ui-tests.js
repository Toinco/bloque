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

  await check('Mundo: editor del mapa abre y cierra', async () => {
    await tab('world');
    document.getElementById('mapeditor-open').click();
    await wait(800);
    if (!visible('modal-mapeditor')) return false;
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

  await check('Sin errores en la consola de la ventana', () => !(window.__bloqueErrors || []).length || (() => { throw new Error(window.__bloqueErrors.join(' | ')); })());

  return { passed, failed, log };
})();
