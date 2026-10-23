// Pantalla de entrada: solo pasan los que tienen un código de invitación.
const $ = (id) => document.getElementById(id);

const MESSAGES = {
  code: 'Bloque es solo para invitados. Poné el código que te pasó Thiago.',
  wrong: 'Ese código no existe. Revisalo o pedile uno a Thiago.',
  denied: 'Tu código ya no está habilitado. Pedile uno nuevo a Thiago.',
  offline: 'No se pudo comprobar el código. Revisá la conexión a internet y probá de nuevo.',
};

function render(status) {
  if (status.ok) return;
  $('intro').textContent = MESSAGES[status.reason] || MESSAGES.code;
  $('intro').className = status.reason === 'code' ? '' : 'error';
}

async function enter() {
  const code = $('code').value.trim();
  if (!code) return $('code').focus();
  $('enter').disabled = true;
  $('enter').textContent = 'Comprobando…';
  try {
    render(await window.gate.enter(code));
  } catch {
    render({ reason: 'offline' });
  } finally {
    $('enter').disabled = false;
    $('enter').textContent = 'Entrar';
  }
}

$('enter').addEventListener('click', enter);
$('code').addEventListener('keydown', (e) => e.key === 'Enter' && enter());
window.gate.status().then(render);
$('code').focus();
