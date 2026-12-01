const { EventEmitter } = require('events');

// Bot de Discord de dos vías: lo que se escribe en el juego aparece en un canal
// de Discord y al revés, y desde Discord se puede usar /prender, /apagar,
// /estado, /jugadores y /votar.
//
// Cada grupo crea su propio bot (gratis) en discord.com/developers y pega acá
// el token y el canal. Hace falta activar "Message Content Intent" en la
// página del bot para poder leer los mensajes del canal.

const API = 'https://discord.com/api/v10';
const GATEWAY = 'wss://gateway.discord.gg/?v=10&encoding=json';
// GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT
const INTENTS = 1 | (1 << 9) | (1 << 15);
const MANAGE_GUILD = 0x20n;

const COMMANDS = [
  { name: 'prender', description: 'Prende el server de Minecraft' },
  { name: 'apagar', description: 'Apaga el server (si no hay nadie jugando, o si sos admin del Discord)' },
  { name: 'estado', description: '¿Está prendido? ¿Cuál es la dirección?' },
  { name: 'jugadores', description: 'Quién está jugando ahora' },
  {
    name: 'votar',
    description: 'Votá a qué hora querés jugar hoy',
    options: [{ type: 3, name: 'hora', description: 'Por ejemplo 21:00', required: true }],
  },
];

class DiscordBot extends EventEmitter {
  // handlers: { prender(user), apagar(user, { admin }), estado(), jugadores(), votar(user, hora) }
  // Cada uno devuelve el texto de la respuesta.
  constructor({ token, channelId, handlers }) {
    super();
    this.token = String(token || '').trim();
    this.channelId = String(channelId || '').trim();
    this.handlers = handlers;
    this.ws = null;
    this.seq = null;
    this.sessionId = null;
    this.resumeUrl = null;
    this.heartbeat = null;
    this.acked = true;
    this.stopped = false;
    this.appId = null;
    this.botUserId = null;
    this.status = 'off';
    this.error = null;
    this.retry = 0;
  }

  setStatus(status, error = null) {
    this.status = status;
    this.statusAt = Date.now();
    this.error = error;
    this.emit('status', { status, error });
  }

  async rest(method, route, body) {
    const res = await fetch(`${API}${route}`, {
      method,
      headers: { Authorization: `Bot ${this.token}`, 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (https://bloque.app, 1.0) Bloque' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429) {
      const data = await res.json().catch(() => ({}));
      await new Promise((r) => setTimeout(r, Math.min(10000, (data.retry_after || 1) * 1000)));
      return this.rest(method, route, body);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`Discord respondió HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
      err.status = res.status;
      throw err;
    }
    return res.status === 204 ? null : res.json();
  }

  async start() {
    if (!this.token || !this.channelId) throw new Error('Falta el token del bot o el canal.');
    if (typeof WebSocket === 'undefined') throw new Error('Esta versión de la app no puede conectarse a Discord.');
    this.stopped = false;
    // Verifica el token y el canal antes de conectarse.
    const me = await this.rest('GET', '/users/@me').catch((err) => {
      throw new Error(err.status === 401 ? 'El token del bot no es válido. Copialo de nuevo desde discord.com/developers (Bot → Reset Token).' : err.message);
    });
    this.botUserId = me.id;
    const channel = await this.rest('GET', `/channels/${this.channelId}`).catch((err) => {
      throw new Error(err.status === 404 || err.status === 403 ? 'El bot no ve ese canal. Invitalo al servidor de Discord y revisá que el ID del canal sea el correcto.' : err.message);
    });
    this.guildId = channel.guild_id;
    const app = await this.rest('GET', '/oauth2/applications/@me');
    this.appId = app.id;
    if (this.guildId) await this.rest('PUT', `/applications/${this.appId}/guilds/${this.guildId}/commands`, COMMANDS).catch(() => {});
    this.connect(GATEWAY);
  }

  // Enlace para invitar al bot con los permisos justos.
  static inviteUrl(appId) {
    // Ver canales, mandar mensajes, leer historial, usar comandos.
    return `https://discord.com/oauth2/authorize?client_id=${appId}&scope=bot%20applications.commands&permissions=${1024 + 2048 + 65536 + 2147483648}`;
  }

  connect(url) {
    if (this.stopped) return;
    this.setStatus('connecting');
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      this.onPayload(msg).catch(() => {});
    });
    ws.addEventListener('close', (event) => {
      clearInterval(this.heartbeat);
      if (this.ws !== ws || this.stopped) return;
      this.ws = null;
      // 4004: token inválido; 4014: falta activar el permiso de leer mensajes.
      if (event.code === 4004) return this.setStatus('error', 'El token del bot dejó de ser válido.');
      if (event.code === 4014) return this.setStatus('error', 'Activá "Message Content Intent" en discord.com/developers → tu app → Bot, y volvé a conectar.');
      const resume = this.sessionId && ![4007, 4009].includes(event.code);
      if (!resume) this.sessionId = null;
      this.retry++;
      setTimeout(() => this.connect(resume && this.resumeUrl ? `${this.resumeUrl}/?v=10&encoding=json` : GATEWAY), Math.min(30000, 1000 * 2 ** Math.min(this.retry, 5)));
    });
    ws.addEventListener('error', () => {});
  }

  send(op, d) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify({ op, d }));
  }

  async onPayload(msg) {
    if (msg.s) this.seq = msg.s;
    if (msg.op === 10) {
      clearInterval(this.heartbeat);
      this.acked = true;
      this.heartbeat = setInterval(() => {
        if (!this.acked && this.ws) {
          this.ws.close(4000);
          return;
        }
        this.acked = false;
        this.send(1, this.seq);
      }, msg.d.heartbeat_interval);
      if (this.sessionId) this.send(6, { token: this.token, session_id: this.sessionId, seq: this.seq });
      else this.send(2, { token: this.token, intents: INTENTS, properties: { os: process.platform, browser: 'Bloque', device: 'Bloque' } });
    } else if (msg.op === 11) {
      this.acked = true;
    } else if (msg.op === 1) {
      this.send(1, this.seq);
    } else if (msg.op === 7) {
      if (this.ws) this.ws.close(4000);
    } else if (msg.op === 9) {
      if (!msg.d) this.sessionId = null;
      if (this.ws) this.ws.close(4000);
    } else if (msg.op === 0) {
      if (msg.t === 'READY') {
        this.sessionId = msg.d.session_id;
        this.resumeUrl = msg.d.resume_gateway_url;
        this.retry = 0;
        this.setStatus('online');
      } else if (msg.t === 'RESUMED') {
        this.retry = 0;
        this.setStatus('online');
      } else if (msg.t === 'MESSAGE_CREATE') {
        this.onMessage(msg.d);
      } else if (msg.t === 'INTERACTION_CREATE') {
        await this.onInteraction(msg.d);
      }
    }
  }

  onMessage(m) {
    if (m.channel_id !== this.channelId || !m.author || m.author.bot || m.webhook_id) return;
    let text = String(m.content || '');
    // Las menciones llegan como <@123>: se cambian por el nombre.
    for (const u of m.mentions || []) text = text.split(`<@${u.id}>`).join(`@${u.global_name || u.username}`).split(`<@!${u.id}>`).join(`@${u.global_name || u.username}`);
    text = text.replace(/<a?:(\w+):\d+>/g, ':$1:').replace(/[\r\n]+/g, ' ').trim();
    if (!text && m.attachments && m.attachments.length) text = '[mandó una imagen]';
    if (!text) return;
    const name = (m.member && m.member.nick) || m.author.global_name || m.author.username;
    this.emit('chat', { name, text: text.slice(0, 240) });
  }

  async respond(interaction, content) {
    await this.rest('POST', `/interactions/${interaction.id}/${interaction.token}/callback`, { type: 4, data: { content: String(content).slice(0, 1900) } });
  }

  async onInteraction(i) {
    if (i.type !== 2 || !i.data) return;
    const user = (i.member && (i.member.nick || (i.member.user && (i.member.user.global_name || i.member.user.username)))) || (i.user && i.user.username) || 'Alguien';
    const admin = Boolean(i.member && i.member.permissions && (BigInt(i.member.permissions) & MANAGE_GUILD) === MANAGE_GUILD);
    const name = i.data.name;
    const option = (key) => ((i.data.options || []).find((o) => o.name === key) || {}).value;
    try {
      if (name === 'prender' || name === 'apagar') {
        // Prender y apagar tardan (Discord espera 3 segundos): primero se avisa "pensando" y después se edita el mensaje.
        await this.rest('POST', `/interactions/${i.id}/${i.token}/callback`, { type: 5 });
        const text = name === 'prender' ? await this.handlers.prender(user) : await this.handlers.apagar(user, { admin });
        await this.rest('PATCH', `/webhooks/${this.appId}/${i.token}/messages/@original`, { content: String(text).slice(0, 1900) });
        return;
      }
      let text = 'No conozco ese comando.';
      if (name === 'estado') text = await this.handlers.estado();
      if (name === 'jugadores') text = await this.handlers.jugadores();
      if (name === 'votar') text = await this.handlers.votar(user, option('hora'));
      await this.respond(i, text);
    } catch (err) {
      await this.respond(i, `No se pudo: ${err.message}`).catch(() =>
        this.rest('PATCH', `/webhooks/${this.appId}/${i.token}/messages/@original`, { content: `No se pudo: ${err.message}` }).catch(() => {}),
      );
    }
  }

  async say(content) {
    if (this.status !== 'online') return;
    await this.rest('POST', `/channels/${this.channelId}/messages`, { content: String(content).slice(0, 1900), allowed_mentions: { parse: [] } }).catch(() => {});
  }

  stop() {
    this.stopped = true;
    clearInterval(this.heartbeat);
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.close(1000);
      } catch {
        // Ya estaba cerrado.
      }
    }
    this.setStatus('off');
  }
}

// Saca los ** y __ que Discord interpreta como formato (para el chat del juego).
function escapeMarkdown(text) {
  return String(text).replace(/([*_~`|>\\])/g, '\\$1');
}

module.exports = { DiscordBot, escapeMarkdown };
