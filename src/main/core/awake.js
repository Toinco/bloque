const { EventEmitter } = require('events');

// Mientras el server está prendido, la compu no se duerme sola (la pantalla sí
// se puede apagar). Cerrar la tapa de una notebook la duerme igual: eso no se
// puede evitar desde una app, así que ahí se guarda el mundo antes y, al
// volver, se reconecta todo.

class Awake extends EventEmitter {
  constructor({ powerSaveBlocker, powerMonitor }) {
    super();
    this.blocker = powerSaveBlocker;
    this.id = null;
    this.sleptAt = null;
    powerMonitor.on('suspend', () => {
      this.sleptAt = Date.now();
      this.emit('sleep');
    });
    powerMonitor.on('resume', () => {
      const ms = this.sleptAt ? Date.now() - this.sleptAt : 0;
      this.sleptAt = null;
      this.emit('wake', ms);
    });
  }

  set(on) {
    if (on && this.id === null) this.id = this.blocker.start('prevent-app-suspension');
    else if (!on && this.id !== null) {
      this.blocker.stop(this.id);
      this.id = null;
    }
  }

  active() {
    return this.id !== null && this.blocker.isStarted(this.id);
  }
}

module.exports = { Awake };
