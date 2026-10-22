// Filtro de palabras del chat. Con el botón apagado el chat es libre; prendido,
// tapa con asteriscos los insultos y groserías.
//
// Se usa en tres lugares con la misma lógica: lo que se escribe desde la app,
// lo que va y viene de Discord, y (con el plugin BloqueChat, en servers Paper,
// Purpur y Folia) lo que se escribe adentro del juego. El plugin repite esta
// misma normalización en Java: si se cambia acá, cambiarla también allá
// (plugin/BloqueChat/src/BloqueChat.java).

// Lista base (español rioplatense y general, e inglés). Se compara palabra por
// palabra, así "computadora" no salta por "puta".
const BASE_WORDS = [
  // español
  'puta', 'puto', 'putita', 'putito', 'putazo', 'hijodeputa', 'hdp', 'pelotudo', 'pelotuda', 'forro', 'forra', 'conchudo', 'conchuda',
  'concha', 'lcdtm', 'chupala', 'chupame', 'pija', 'verga', 'poronga', 'garcha', 'mierda', 'cagon', 'culiado', 'culiao', 'culeado', 'culero',
  'trolo', 'trola', 'maricon', 'marica', 'mogolico', 'mogolica', 'retrasado', 'retrasada', 'pajero', 'pajera', 'zorra', 'gilipollas', 'cabron',
  'cabrona', 'pendejo', 'pendeja', 'mamaguevo', 'malparido', 'malparida', 'coño', 'joder', 'follar', 'cojer', 'coger', 'orto', 'ojete', 'tarado',
  'tarada', 'idiota', 'imbecil', 'estupido', 'estupida',
  // inglés
  'fuck', 'fucker', 'fucking', 'motherfucker', 'shit', 'bitch', 'cunt', 'dick', 'pussy', 'asshole', 'bastard', 'whore', 'slut', 'retard',
  'faggot', 'fag', 'nigger', 'nigga',
];

// Frases de varias palabras (se buscan con las palabras ya normalizadas).
const BASE_PHRASES = ['hijo de puta', 'hija de puta', 'la concha de tu madre', 'la concha de tu hermana', 'la puta madre', 'chupame la', 'son of a bitch'];

// Terminaciones comunes que también cuentan (putos, pelotudos, forros...).
const SUFFIXES = ['', 's', 'es', 'as', 'os', 'ito', 'ita', 'itos', 'itas', 'azo', 'aza', 'ote', 'ota', 'ada', 'ado', 'ing', 'ed', 'er', 'ers'];

const LEET = { 4: 'a', '@': 'a', 3: 'e', '€': 'e', 1: 'i', '!': 'i', '|': 'i', 0: 'o', 5: 's', $: 's', 7: 't', '+': 't' };

// Minúsculas, sin acentos, sin números disfrazados de letras y sin letras repetidas.
function normalize(word) {
  // Los signos al principio o al final son puntuación ("tonto!!"), no letras disfrazadas.
  const lower = String(word)
    .replace(/^[!|+]+|[!|+]+$/g, '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
  let out = '';
  for (const ch of lower) {
    const c = LEET[ch] !== undefined ? LEET[ch] : ch;
    if (!/[a-zñ]/.test(c)) continue;
    if (out[out.length - 1] === c) continue;
    out += c;
  }
  return out;
}

function buildList(extra = [], allow = []) {
  const words = new Set();
  const phrases = [];
  const allowed = new Set(allow.map(normalize).filter(Boolean));
  for (const raw of [...BASE_WORDS, ...extra]) {
    const text = String(raw || '').trim();
    if (!text) continue;
    if (/\s/.test(text)) {
      phrases.push(text.split(/\s+/).map(normalize).filter(Boolean).join(' '));
      continue;
    }
    const w = normalize(text);
    if (w && !allowed.has(w)) words.add(w);
  }
  for (const p of BASE_PHRASES) phrases.push(p.split(/\s+/).map(normalize).join(' '));
  return { words, phrases: [...new Set(phrases)].filter(Boolean), allowed };
}

function matchesWord(norm, list) {
  if (!norm || list.allowed.has(norm)) return false;
  if (list.words.has(norm)) return true;
  for (const suffix of SUFFIXES) {
    if (suffix && norm.endsWith(suffix) && list.words.has(normalize(norm.slice(0, -suffix.length)))) return true;
  }
  return false;
}

// Separa el mensaje en "palabras" (letras, números y los símbolos que se usan
// para disfrazar letras) y el resto.
function tokens(text) {
  return String(text).split(/([\p{L}\p{N}@$!|€+]+)/u);
}

// Tapa las palabras prohibidas. Devuelve { text, changed, hits }.
function censor(text, list) {
  const parts = tokens(text);
  const wordIdx = [];
  for (let i = 1; i < parts.length; i += 2) wordIdx.push(i);
  const norms = wordIdx.map((i) => normalize(parts[i]));
  const hit = new Set();
  wordIdx.forEach((i, k) => {
    if (matchesWord(norms[k], list)) hit.add(k);
  });
  // Frases: secuencias de palabras normalizadas.
  for (const phrase of list.phrases) {
    const words = phrase.split(' ');
    for (let k = 0; k + words.length <= norms.length; k++) {
      if (words.every((w, j) => norms[k + j] === w)) for (let j = 0; j < words.length; j++) hit.add(k + j);
    }
  }
  if (!hit.size) return { text: String(text), changed: false, hits: [] };
  const hits = [];
  for (const k of hit) {
    const i = wordIdx[k];
    hits.push(parts[i]);
    parts[i] = '*'.repeat(Math.max(3, [...parts[i]].length));
  }
  return { text: parts.join(''), changed: true, hits };
}

// Lo que se le pasa al plugin: una palabra o frase normalizada por línea.
function pluginLines(list) {
  return [...list.words, ...list.phrases];
}

class ChatFilter {
  constructor(meta) {
    const cfg = (meta && meta.chatFilter) || {};
    this.on = Boolean(cfg.on);
    this.list = buildList(cfg.extra || [], cfg.allow || []);
  }

  apply(text) {
    if (!this.on) return { text: String(text), changed: false, hits: [] };
    return censor(text, this.list);
  }
}

module.exports = { ChatFilter, normalize, buildList, censor, pluginLines, BASE_WORDS };
