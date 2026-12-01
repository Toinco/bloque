// Utilidades de la interfaz que usan todas las pantallas.

const api = window.bloque;

// Errores sin atrapar (las pruebas automáticas los revisan).
window.__bloqueErrors = [];
window.addEventListener('error', (e) => window.__bloqueErrors.push(String((e.error && e.error.stack) || e.message)));
window.addEventListener('unhandledrejection', (e) => window.__bloqueErrors.push(String((e.reason && (e.reason.stack || e.reason.message)) || e.reason)));
const { blockIcon, landscape, face } = window.pixels;
const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function img(src, className) {
  const node = el('img', className);
  node.alt = '';
  node.src = src;
  return node;
}

function button(label, className, onClick) {
  const node = el('button', className, label);
  node.type = 'button';
  if (onClick) node.addEventListener('click', onClick);
  return node;
}

function emptyRow(text) {
  return el('div', 'list-empty', text);
}

const gb = (mb) => `${(mb / 1024).toLocaleString('es', { maximumFractionDigits: 1 })} GB`;

function formatSize(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toLocaleString('es', { maximumFractionDigits: 1 })} GB`;
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function timeAgo(iso) {
  if (!iso) return '';
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (minutes < 1) return 'recién';
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `hace ${hours} h`;
  const days = Math.round(hours / 24);
  return `hace ${days} día${days === 1 ? '' : 's'}`;
}

function dateTime(iso) {
  return new Date(iso).toLocaleString('es', { dateStyle: 'medium', timeStyle: 'short' });
}

function shortName(name) {
  return String(name || '').replace(/\s*\(.*\)\s*$/, '');
}

let toastTimer = null;
function toast(message, bad = false) {
  const node = $('toast');
  node.textContent = message;
  node.classList.toggle('bad', bad);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, bad ? 7000 : 2800);
}

async function run(action) {
  try {
    return await action();
  } catch (err) {
    toast(err.message, true);
    return undefined;
  }
}

// Pantalla de espera para tareas largas (compartir, sincronizar, instalar).
function busy(text, progress) {
  $('busy-text').textContent = text || '';
  $('busy').hidden = !text;
  const bar = $('busy-progress');
  if (progress && progress.total) {
    bar.hidden = false;
    $('busy-bar').style.width = `${Math.min(100, Math.round((progress.done / progress.total) * 100))}%`;
  } else {
    bar.hidden = true;
  }
}

async function withBusy(text, action) {
  busy(text);
  try {
    return await run(action);
  } finally {
    busy(null);
  }
}

// Al abrir una ventana, el foco va adentro; al cerrarla, vuelve a donde estaba.
const focusStack = [];
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function openModal(id) {
  const modal = $(id);
  if (!modal.hidden) return;
  focusStack.push(document.activeElement);
  modal.hidden = false;
  const first = [...modal.querySelectorAll(FOCUSABLE)].find((n) => n.getClientRects().length);
  if (first) setTimeout(() => first.focus(), 0);
}

function closeModal(id) {
  const modal = $(id);
  if (modal.hidden) return;
  modal.hidden = true;
  const back = focusStack.pop();
  if (back && document.contains(back)) back.focus();
}

// Tab y Shift+Tab no se escapan de la ventana abierta.
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Tab') return;
  const open = [...document.querySelectorAll('.modal')].filter((m) => !m.hidden && m.id !== 'busy');
  const top = open[open.length - 1];
  if (!top) return;
  const items = [...top.querySelectorAll(FOCUSABLE)].filter((n) => n.getClientRects().length);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (document.activeElement === last || !top.contains(document.activeElement))) {
    event.preventDefault();
    first.focus();
  }
});

// Pestañas con las flechas (como pide el patrón de accesibilidad de pestañas).
document.addEventListener('keydown', (event) => {
  const tab = event.target.closest && event.target.closest('.tab');
  if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const tabs = [...document.querySelectorAll('.tab')].filter((t) => !t.hidden);
  let i = tabs.indexOf(tab);
  if (event.key === 'ArrowLeft') i = (i + tabs.length - 1) % tabs.length;
  if (event.key === 'ArrowRight') i = (i + 1) % tabs.length;
  if (event.key === 'Home') i = 0;
  if (event.key === 'End') i = tabs.length - 1;
  event.preventDefault();
  tabs[i].click();
  tabs[i].focus();
});

function confirmDialog({ title, text, okLabel, tone = 'red' }) {
  return new Promise((resolve) => {
    $('confirm-title').textContent = title;
    $('confirm-text').textContent = text;
    $('confirm-ok').textContent = okLabel;
    $('confirm-ok').className = `mc-btn ${tone === 'green' ? 'mc-green' : tone === 'stone' ? 'mc-stone' : 'mc-red'}`;
    openModal('modal-confirm');
    const close = (answer) => {
      closeModal('modal-confirm');
      $('confirm-ok').onclick = null;
      $('confirm-cancel').onclick = null;
      resolve(answer);
    };
    $('confirm-ok').onclick = () => close(true);
    $('confirm-cancel').onclick = () => close(false);
  });
}

// Botones segmentados: devuelve el valor activo y avisa cuando cambia.
function segmented(container, attr, onChange) {
  container.addEventListener('click', (event) => {
    const target = event.target.closest('button');
    if (!target || !container.contains(target)) return;
    for (const b of container.querySelectorAll('button')) b.classList.toggle('active', b === target);
    onChange(target.dataset[attr]);
  });
  return () => {
    const active = container.querySelector('button.active');
    return active ? active.dataset[attr] : null;
  };
}

function setSegment(container, attr, value) {
  for (const b of container.querySelectorAll('button')) b.classList.toggle('active', b.dataset[attr] === value);
}

// ---------- Sonidos ----------
// Sonidos cortos hechos en el momento (sin archivos): parecidos en espíritu a
// los del juego, pero propios.

const sounds = (() => {
  let ctx = null;
  let enabled = true;
  const audio = () => {
    if (!ctx) ctx = new AudioContext();
    return ctx;
  };
  function tone(freq, start, duration, type = 'square', volume = 0.06) {
    const a = audio();
    const osc = a.createOscillator();
    const gain = a.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, a.currentTime + start);
    gain.gain.setValueAtTime(0.0001, a.currentTime + start);
    gain.gain.exponentialRampToValueAtTime(volume, a.currentTime + start + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, a.currentTime + start + duration);
    osc.connect(gain).connect(a.destination);
    osc.start(a.currentTime + start);
    osc.stop(a.currentTime + start + duration + 0.02);
  }
  const PATTERNS = {
    // Acorde que sube: el server prendió.
    on: () => [523, 659, 784, 1047].forEach((f, i) => tone(f, i * 0.09, 0.22, 'square', 0.05)),
    // Dos notas que bajan: se apagó.
    off: () => [659, 440].forEach((f, i) => tone(f, i * 0.12, 0.25, 'triangle', 0.08)),
    // "Pling" de experiencia: alguien entró.
    join: () => {
      tone(1319, 0, 0.12, 'sine', 0.09);
      tone(1760, 0.07, 0.18, 'sine', 0.07);
    },
    // Error.
    bad: () => [220, 196].forEach((f, i) => tone(f, i * 0.14, 0.2, 'sawtooth', 0.04)),
    click: () => tone(880, 0, 0.05, 'square', 0.03),
  };
  return {
    setEnabled(value) {
      enabled = value;
    },
    play(name) {
      if (!enabled || !PATTERNS[name]) return;
      try {
        PATTERNS[name]();
      } catch {
        // Sin audio disponible.
      }
    },
  };
})();
