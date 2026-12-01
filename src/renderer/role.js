// Lo que se ve según el rol. Los admins ven todo; los miembros ven lo mismo
// pero sin los botones que cambian cosas (los esconde styles.css con
// body.member). Esto es solo lo visual: quien decide es core/roles.js.

const isAdmin = () => state.admin !== false;

// Arreglos que puede tocar un miembro (los demás cambian el server).
const MEMBER_FIXES = ['retry-tunnel', 'reinstall-java', 'open-crash', 'link-tunnel', 'disk'];
const canFix = (fix) => isAdmin() || MEMBER_FIXES.includes(fix.kind);

// Se pueden mirar, pero no tocar.
const READ_ONLY = ['#tab-world .world-card', '#welcome-card', '#profile-invited'];

const tabAllowed = (name) => {
  const tab = document.querySelector(`.tab[data-tab="${name}"]`);
  return Boolean(tab) && !tab.hidden;
};

// En Ajustes, a un miembro solo le sirve la parte de los compartidos.
function renderRoleTabs() {
  const server = selected();
  document.querySelector('.tab[data-tab="settings"]').hidden = !isAdmin() && !(server && server.shared);
  if (!tabAllowed(currentTab())) showTab('console');
}

function applyRole(admin) {
  state.admin = admin;
  document.body.classList.toggle('member', !admin);
  $('role-note').hidden = admin;
  for (const selector of READ_ONLY) document.querySelector(selector).inert = !admin;
  $('empty-title').textContent = admin ? 'Armá tu server' : 'Sumate al server';
  $('empty-text').textContent = admin
    ? 'Elegís la versión, lo prendés y le pasás la dirección a tus amigos. Sin tocar el router.'
    : 'Pedile el código del server a tu admin y pegalo acá. Después lo podés prender cuando quieras.';
}

api.on('role:changed', ({ admin }) => {
  if (admin === state.admin) return;
  applyRole(admin);
  if (!admin) for (const m of document.querySelectorAll('.modal')) if (!m.hidden && m.id !== 'busy') closeModal(m.id);
  render();
  if (selected()) showTab(currentTab());
  toast(admin ? 'Ahora sos admin: podés cambiar todo.' : 'Ya no sos admin: podés mirar y prender el server.');
});
