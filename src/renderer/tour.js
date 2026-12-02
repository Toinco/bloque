// Recorrido guiado: la primera vez que se abre cada pestaña, unos pasos cortos
// señalan lo más importante. Se puede saltear o desactivar en los ajustes.

const TOURS = {
  console: [
    ['console', 'Acá aparece todo lo que pasa en el server. Las líneas de error se pueden tocar para ver qué significan.'],
    ['command-input', 'Escribí comandos del juego sin entrar (Tab completa, ↑ repite el anterior).'],
    ['console-filters', 'Filtrá para ver solo el chat, quién entró o los errores.'],
  ],
  chat: [
    ['filter-toggle', 'El botón del filtro: apagado, cada uno escribe lo que quiere; prendido, se tapan los insultos.'],
    ['chat-input', 'Escribile a los que están jugando sin abrir Minecraft.'],
  ],
  people: [
    ['wl-toggle', 'Con la lista activada, solo entran los que agregues.'],
    ['wl-list', 'Tocá el nombre de un jugador para ver su perfil, sus logros, quién lo invitó y para avisarle, silenciarlo o banearlo un rato.'],
  ],
  group: [
    ['vote-form', 'Votá a qué hora querés jugar hoy. Cuando la mitad del grupo coincide, Bloque avisa a todos.'],
    ['agenda-form', 'Agendá partidas: hay recordatorio en la compu y en Discord.'],
    ['party-grid', 'Eventos de un clic para jugar todos juntos.'],
    ['computers-list', 'Si tu compu anda lenta, desde acá le pasás el server prendido a la de un amigo.'],
  ],
  world: [
    ['mapeditor-open', 'El mapa visto desde arriba: marcá el spawn, el borde y zonas que nadie puede romper.'],
    ['world-new-toggle', 'Varios mundos por server. Para uno nuevo podés buscar la semilla con vista previa.'],
    ['reset-end', 'Reiniciá el Nether o el End sin tocar el mundo normal.'],
  ],
  mods: [
    ['mods-query', 'Buscá e instalá gratis desde Modrinth: solo aparece lo compatible.'],
    ['mods-check', 'Antes de prender, Bloque revisa que no falten dependencias ni haya mods que choquen.'],
  ],
  perf: [
    ['lag-find', 'Si hay lag, esto busca la causa (granjas, ítems tirados, memoria).'],
    ['spark-find', 'Y esto mide con spark qué mod o plugin come más tiempo.'],
    ['javatune-toggle', 'Bloque puede probar versiones de Java y quedarse con la más rápida.'],
  ],
  backups: [
    ['backup-now', 'Los backups ahora guardan solo lo que cambió: entran cientos ocupando poco.'],
    ['cloud-set', 'También se pueden copiar a Google Drive o Dropbox.'],
  ],
  settings: [
    ['set-ram', 'La memoria que usa el server.'],
    ['bot-save', 'Conectá un bot de Discord para tener el chat del juego en Discord y prenderlo con /prender.'],
    ['clone-server', 'Probá mods o versiones nuevas en una copia, sin riesgo.'],
  ],
};

const tour = { steps: [], i: 0, name: null };

function maybeTour(name) {
  const s = state.settings;
  if (s.tutorialsOff || (s.tutorialsSeen || []).includes(name) || !TOURS[name]) return;
  if ([...document.querySelectorAll('.modal')].some((m) => !m.hidden)) return;
  const steps = TOURS[name].filter(([id]) => {
    const node = $(id);
    return node && node.getClientRects().length;
  });
  if (!steps.length) return;
  tour.steps = steps;
  tour.i = 0;
  tour.name = name;
  $('tour').hidden = false;
  showTourStep();
  requestAnimationFrame(followTour);
}

// Pone el recuadro y el cartel sobre el paso actual. Algunas pestañas (Mundo)
// terminan de cargar y se acomodan después de abrirse, y el scroll es suave:
// por eso el recuadro sigue al botón cuadro a cuadro mientras el recorrido está abierto.
function placeTour() {
  const [id] = tour.steps[tour.i] || [];
  const target = id && $(id);
  if (!target) return;
  const r = target.getBoundingClientRect();
  const key = `${r.left}|${r.top}|${r.width}|${r.height}|${window.innerWidth}|${window.innerHeight}`;
  if (key === tour.lastKey) return;
  tour.lastKey = key;
  const spot = $('tour-spot');
  spot.style.left = `${r.left - 6}px`;
  spot.style.top = `${r.top - 6}px`;
  spot.style.width = `${r.width + 12}px`;
  spot.style.height = `${r.height + 12}px`;
  const bubble = $('tour-bubble');
  const below = r.bottom + bubble.offsetHeight + 28 < window.innerHeight;
  bubble.style.top = `${below ? r.bottom + 14 : Math.max(12, r.top - bubble.offsetHeight - 14)}px`;
  bubble.style.left = `${Math.min(window.innerWidth - bubble.offsetWidth - 12, Math.max(12, r.left))}px`;
}

function followTour() {
  if ($('tour').hidden) return;
  placeTour();
  requestAnimationFrame(followTour);
}

function showTourStep() {
  const [id, text] = tour.steps[tour.i];
  const target = $(id);
  // Si el paso desapareció (la pestaña cambió), se termina el recorrido.
  if (!target || !target.getClientRects().length) return endTour();
  $('tour-text').textContent = text;
  $('tour-count').textContent = `${tour.i + 1} de ${tour.steps.length}`;
  $('tour-next').textContent = tour.i === tour.steps.length - 1 ? 'Entendido' : 'Siguiente';
  target.scrollIntoView({ block: 'center', behavior: state.settings.reduceMotion ? 'auto' : 'smooth' });
  tour.lastKey = null;
  placeTour();
  $('tour-next').focus({ preventScroll: true });
}

function endTour() {
  $('tour').hidden = true;
  if (!tour.name) return;
  const seen = [...new Set([...(state.settings.tutorialsSeen || []), tour.name])];
  tour.name = null;
  saveAppSetting({ tutorialsSeen: seen });
}

$('tour-next').addEventListener('click', () => {
  if (tour.i < tour.steps.length - 1) {
    tour.i++;
    showTourStep();
  } else endTour();
});
$('tour-skip').addEventListener('click', endTour);
document.addEventListener('keydown', (e) => {
  if (!$('tour').hidden && e.key === 'Escape') endTour();
});

// La capa del recorrido tapa toda la ventana y se queda con la rueda del mouse:
// sin esto no se puede bajar mientras está abierto. Se pasa el scroll al
// contenedor que de verdad scrollea (el del paso actual), y el recuadro lo sigue solo.
function scrollerOf(node) {
  for (let el = node && node.parentElement; el; el = el.parentElement) {
    const oy = getComputedStyle(el).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight) return el;
  }
  return document.scrollingElement;
}

$('tour').addEventListener(
  'wheel',
  (e) => {
    if (e.target.closest('#tour-bubble')) return;
    const [id] = tour.steps[tour.i] || [];
    const scroller = scrollerOf(id && $(id));
    if (!scroller) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? scroller.clientHeight : 1;
    scroller.scrollBy({ top: e.deltaY * unit, left: e.deltaX * unit });
  },
  { passive: false },
);
