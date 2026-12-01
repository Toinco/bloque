const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

// Preferencias de la app en esta compu (no de cada server).
const DEFAULTS = {
  theme: 'overworld', // overworld | nether | end
  sounds: true,
  notifyJoins: true,
  notifyShared: true,
  // Al cerrar la ventana, la app sigue en la barra de menú (o la bandeja).
  keepInTray: true,
  trayHintShown: false,
  wizardDone: false,
  // Comparte la versión instalada de Bloque en las carpetas compartidas, para
  // que las compus de los amigos se actualicen solas.
  shareAppUpdates: true,
  autoInstallUpdates: false,
  // Clave gratuita de la API de CurseForge (console.curseforge.com) para buscar
  // modpacks de ahí. Sin clave, solo Modrinth.
  curseforgeKey: '',
  // Bloque 0.4
  updateChannel: 'estable', // estable | beta
  fontScale: 1, // 1 | 1.15 | 1.3
  highContrast: false,
  reduceMotion: false,
  tutorialsSeen: [],
  tutorialsOff: false,
  lastKnownRelease: '',
  // Panel web para el celular
  webPanel: false,
  webPort: 8765,
  // Responder a pedidos para prender desde Discord o el celular (en esta compu).
  remoteStart: false,
  // Aceptar que otra compu del grupo me pase el server prendido.
  acceptHandoff: true,
  // Juntar las capturas del juego en la galería del grupo.
  collectPhotos: true,
  // Las fotos del grupo llegan al instante (cifradas, por ntfy.sh).
  instantPhotos: true,
  // La compu no se duerme sola mientras el server está prendido.
  keepAwake: true,
  // Server que se despierta solo cuando alguien intenta entrar (en esta compu).
  // Uno solo, porque todos usan el mismo puerto.
  wakeServer: '',
};

class Settings extends EventEmitter {
  constructor(dataDir) {
    super();
    this.file = path.join(dataDir, 'ajustes.json');
    this.values = { ...DEFAULTS };
  }

  async load() {
    try {
      const saved = JSON.parse(await fs.promises.readFile(this.file, 'utf8'));
      for (const key of Object.keys(DEFAULTS)) {
        if (saved[key] !== undefined && typeof saved[key] === typeof DEFAULTS[key] && Array.isArray(saved[key]) === Array.isArray(DEFAULTS[key])) this.values[key] = saved[key];
      }
    } catch {
      // Primera vez: quedan los valores por defecto.
    }
    return this.get();
  }

  get() {
    return { ...this.values };
  }

  async set(patch) {
    for (const [key, value] of Object.entries(patch || {})) {
      if (!(key in DEFAULTS) || typeof value !== typeof DEFAULTS[key]) continue;
      if (key === 'theme' && !['overworld', 'nether', 'end'].includes(value)) continue;
      if (key === 'updateChannel' && !['estable', 'beta'].includes(value)) continue;
      if (key === 'fontScale' && ![1, 1.15, 1.3].includes(value)) continue;
      if (key === 'webPort' && !(Number.isInteger(value) && value >= 1024 && value <= 65535)) continue;
      if (Array.isArray(DEFAULTS[key]) !== Array.isArray(value)) continue;
      this.values[key] = key === 'curseforgeKey' ? value.trim().slice(0, 200) : value;
    }
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    // Dos cambios a la vez no comparten el archivo temporal.
    this.writes = (this.writes || 0) + 1;
    const tmp = `${this.file}.${this.writes}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(this.values, null, 2));
    await fs.promises.rename(tmp, this.file);
    this.emit('change', this.get());
    return this.get();
  }
}

module.exports = { Settings };
