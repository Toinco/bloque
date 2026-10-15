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
        if (saved[key] !== undefined && typeof saved[key] === typeof DEFAULTS[key]) this.values[key] = saved[key];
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
      this.values[key] = key === 'curseforgeKey' ? value.trim().slice(0, 200) : value;
    }
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(this.values, null, 2));
    await fs.promises.rename(tmp, this.file);
    this.emit('change', this.get());
    return this.get();
  }
}

module.exports = { Settings };
