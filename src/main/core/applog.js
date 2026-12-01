const fs = require('fs');
const path = require('path');

// Registro de la app (bloque.log): lo que pasó con el túnel, el reposo y los
// errores de Bloque, para poder entender después por qué algo falló. Se guarda
// solo en esta compu.

const MAX_BYTES = 1024 * 1024;

let file = null;

function init(dataDir) {
  file = path.join(dataDir, 'bloque.log');
  try {
    if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.viejo`);
  } catch {
    // Todavía no existe.
  }
}

// Las claves (playit, DuckDNS, webhooks) nunca quedan escritas en el registro.
function clean(text) {
  return String(text)
    .replace(/\b[0-9a-f]{32,}\b/gi, '[clave]')
    .replace(/(token|secret|key)=[^&\s]+/gi, '$1=[clave]')
    .replace(/(webhooks\/)\S+/gi, '$1[clave]');
}

function log(area, text) {
  if (!file) return;
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} [${area}] ${clean(text).slice(0, 2000)}\n`);
  } catch {
    // Sin lugar o sin permiso: el registro no es imprescindible.
  }
}

module.exports = { init, log, clean, path: () => file };
