const crypto = require('crypto');
const { EventEmitter } = require('events');

// Avisos al celular con ntfy (ntfy.sh, gratis y sin cuenta): cada server tiene
// un "tema" con un nombre difícil de adivinar. Quien instala la app ntfy en el
// celular y se suscribe a ese tema recibe un aviso cuando se prende el server,
// cuando entra alguien, etc.
//
// También sirve al revés: publicar "prender" o "apagar" en el tema de control
// (el mismo nombre con "-control") desde el celular le pide a Bloque que lo haga.

const BASE = 'https://ntfy.sh';

function newTopic() {
  return `bloque-${crypto.randomBytes(9).toString('base64url').replace(/[^A-Za-z0-9]/g, '').toLowerCase()}`;
}

function validTopic(topic) {
  return /^[A-Za-z0-9_-]{8,64}$/.test(String(topic || ''));
}

async function publish(topic, { title, message, tags = [], priority = 3, click } = {}) {
  if (!validTopic(topic)) return;
  await fetch(BASE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic, title: String(title || 'Bloque').slice(0, 120), message: String(message || '').slice(0, 1000), tags, priority, ...(click ? { click } : {}) }),
    signal: AbortSignal.timeout(10000),
  }).catch(() => {});
}

// Escucha el tema de control. Emite 'command' con 'prender' o 'apagar'.
class NtfyControl extends EventEmitter {
  constructor(topic) {
    super();
    this.topic = `${topic}-control`;
    this.controller = null;
    this.stopped = true;
  }

  start() {
    if (!validTopic(this.topic)) return;
    this.stopped = false;
    this.loop().catch(() => {});
  }

  async loop() {
    // Solo cuentan los mensajes nuevos, no los viejos del tema.
    let since = String(Math.floor(Date.now() / 1000));
    while (!this.stopped) {
      this.controller = new AbortController();
      try {
        const res = await fetch(`${BASE}/${this.topic}/json?since=${since}`, { signal: this.controller.signal });
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) {
            let event;
            try {
              event = JSON.parse(line);
            } catch {
              continue;
            }
            if (event.event !== 'message') continue;
            since = event.id;
            const word = String(event.message || '').trim().toLowerCase();
            if (['prender', 'encender', 'start', 'on'].includes(word)) this.emit('command', 'prender');
            if (['apagar', 'stop', 'off'].includes(word)) this.emit('command', 'apagar');
          }
        }
      } catch {
        // Corte de conexión: se vuelve a intentar.
      }
      if (!this.stopped) await new Promise((r) => setTimeout(r, 15000));
    }
  }

  stop() {
    this.stopped = true;
    if (this.controller) this.controller.abort();
  }
}

module.exports = { newTopic, validTopic, publish, NtfyControl };
