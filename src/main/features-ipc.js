const os = require('os');
const fs = require('fs');
const path = require('path');
const { shell, dialog, nativeImage, BrowserWindow } = require('electron');

const { makeId, writeJson, readJson } = require('./core/servers');
const { isProxy, listVersions } = require('./core/versions');
const { supportsAddons, listInstalled, listDisabled, setEnabled, applyEnabledSet } = require('./core/addons');
const { worldFolders } = require('./core/backups');
const { playerStats } = require('./core/stats');
const tools = require('./core/tools');
const spark = require('./core/spark');
const javatune = require('./core/javatune');
const datapack = require('./core/datapack');
const { randomSeed } = require('./core/seeds');
const bedrock = require('./core/bedrock');
const moderation = require('./core/moderation');
const { DiscordBot, escapeMarkdown } = require('./core/discordbot');
const ntfy = require('./core/ntfy');
const { cleanTime } = require('./core/community');
const { MapMarks } = require('./core/mapmarks');
const { EVENTS: PARTY_EVENTS } = require('./core/party');
const { Sleeper, wakeOnLan } = require('./core/sleeper');
const network = require('./core/network');
const modcheck = require('./core/modcheck');
const { syncFromShared, extrasSupported, SHADERS, companionList, readGroupExtras, gameDirFor } = require('./core/client');
const waypoints = require('./core/waypoints');
const mcupdates = require('./core/mcupdates');
const photowire = require('./core/photowire');
const applog = require('./core/applog');
const tailscale = require('./core/tailscale');
const transfer = require('./core/transfer');
const { cloudRoots } = require('./core/shared');

// Segunda parte de las funciones nuevas: canales de la ventana y tareas
// periódicas. Ver features.js.

const short = (name) => String(name || '').replace(/\s*\(.*\)\s*$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MC_CHECK_MS = 6 * 3600 * 1000;
const BOT_RETRY_MS = 10 * 60 * 1000;

module.exports = function featuresIpc(deps) {
  const { ctx, maps, health, community, party, pool, seedPreview, web, bots, controls, grant, phone, botSay, tellraw, filterOut, machineIsLeader, checkStatAchievements } = deps;
  const { store, runner, tunnel, backups, shared, settings, activity, worlds } = ctx;
  const dataDir = store.dataDir;
  const marks = new MapMarks({ store, dataDir, machine: () => shared.me(), community });

  let sleeper = null;
  let sleeperId = null;
  let waking = false;
  let mcUpdate = null;
  let lastMcCheck = 0;
  let lastAchievements = 0;
  const photosSince = new Map();
  const notified = new Set();
  const clientHashes = new Map();

  const window = () => BrowserWindow.getAllWindows()[0] || null;

  async function pickFolder(title) {
    const result = await dialog.showOpenDialog(window(), { title, properties: ['openDirectory', 'createDirectory'] });
    return result.canceled ? null : result.filePaths[0];
  }

  async function thumbnail(file, width = 360) {
    const image = nativeImage.createFromPath(file);
    if (image.isEmpty()) return null;
    return image.resize({ width, quality: 'good' }).toDataURL();
  }

  // ---------- Red (Velocity) ----------

  async function startNetwork(meta) {
    // Reinicio programado: los servers de la red siguen prendidos.
    if (pool.state().some((p) => p.status === 'running' || p.status === 'starting')) return;
    const { members, secret } = await network.writeConfig(store, meta);
    const done = [];
    try {
      for (const m of members) {
        if (ctx.isRunning(m.id)) throw new Error(`${m.meta.name} ya está prendido solo. Apagalo para usarlo en la red.`);
        if (!m.meta.eulaAccepted) throw new Error(`Falta aceptar el EULA de ${m.meta.name}: prendelo una vez solo.`);
        if (m.meta.type === 'fabric') await tools.ensureAddon(store, m.id, 'fabricproxy-lite', 'FabricProxy-Lite');
        const fresh = await store.get(m.id);
        await network.configureMember(store, fresh, { port: m.port, secret, on: true });
        done.push(fresh);
        await pool.start(fresh, m.port);
      }
      ctx.send('network:state', pool.state());
      await pool.waitReady();
    } catch (err) {
      await pool.stopAll();
      for (const m of done) await network.configureMember(store, m, { on: false }).catch(() => {});
      throw err;
    }
  }

  async function stopNetwork(meta) {
    await pool.stopAll();
    for (const m of (meta.network && meta.network.members) || []) {
      const member = await store.get(m.id).catch(() => null);
      if (member) await network.configureMember(store, member, { on: false }).catch(() => {});
    }
    ctx.send('network:state', []);
  }

  pool.on('state', (state) => ctx.send('network:state', state));
  pool.on('crash', ({ name, tail }) => {
    ctx.notify('Un server de la red se cayó', `${name}: ${tail.slice(0, 150)}`);
    runner.pushLine(`${name} se cerró con un error: ${tail}`, 'err');
  });

  // ---------- Server dormido ----------

  async function stopSleeper() {
    if (!sleeper) return;
    const s = sleeper;
    sleeper = null;
    sleeperId = null;
    await s.stop().catch(() => {});
  }

  // Duerme el server elegido en Ajustes cuando está apagado y no hay otro prendido.
  async function manageSleeper() {
    const id = settings.get().wakeServer;
    const meta = id ? await store.get(id).catch(() => null) : null;
    const state = runner.state();
    const status = meta && ctx.sharedStatuses()[meta.id];
    const elsewhere = Boolean(status && status.host && !status.hostIsMe);
    const should = meta && meta.eulaAccepted && !runner.proc && !ctx.isStarting() && !elsewhere && !waking && !isProxy(meta) && state.status !== 'starting';
    if (!should) {
      if (sleeper && (!meta || sleeperId !== meta.id || runner.proc || elsewhere)) {
        await stopSleeper();
        // Sin server dormido ni prendido, el túnel no tiene a dónde llevar.
        if (!runner.proc && !ctx.isStarting() && !waking) await tunnel.stop();
      }
      return;
    }
    if (sleeper && sleeperId === meta.id) return;
    await stopSleeper();
    const s = new Sleeper({ port: meta.port, getStatus: () => ({ motd: `💤 ${meta.name}: entrá para despertarlo`, waking }) });
    s.on('wake', async (name) => {
      if (waking) return;
      waking = true;
      ctx.notify(`${name || 'Alguien'} quiere entrar`, `Prendiendo ${meta.name}…`);
      activity.log(meta, 'wake', { player: name }).catch(() => {});
      try {
        await stopSleeper();
        await ctx.startServer(meta.id);
      } catch (err) {
        ctx.notify('No se pudo despertar el server', err.message);
      } finally {
        waking = false;
      }
    });
    try {
      await s.start();
      sleeper = s;
      sleeperId = meta.id;
      // El túnel queda prendido para que la dirección responda.
      if (tunnel.state().linked || (meta.shared && (await shared.tunnelSecret(meta)))) {
        ctx.startTunnel(meta, meta.shared ? await shared.tunnelSecret(meta) : null).catch(() => {});
      }
      ctx.send('sleeper:state', { serverId: meta.id, sleeping: true });
    } catch {
      // Puerto ocupado: se reintenta en la próxima vuelta.
    }
  }

  // ---------- Discord y celular (pedidos para prender) ----------

  function botFile(id) {
    return path.join(dataDir, 'bots', `${id}.json`);
  }

  async function botConfig(meta) {
    const local = await readJson(botFile(meta.id));
    if (local && local.token) return local;
    if (meta.shared && fs.existsSync(path.join(meta.shared.folder, 'discord-bot.json'))) return readJson(path.join(meta.shared.folder, 'discord-bot.json'));
    return null;
  }

  async function botHandlers(meta) {
    const fresh = () => store.get(meta.id);
    return {
      prender: async (user) => {
        if (ctx.isRunning(meta.id)) return `**${meta.name}** ya está prendido.${tunnel.state().address ? ` Entrá con \`${tunnel.state().address}\`` : ''}`;
        if (runner.proc) return 'En esta compu hay otro server prendido.';
        await ctx.startServer(meta.id);
        activity.log(meta, 'remote-start', { by: `${user} (Discord)` }).catch(() => {});
        for (let i = 0; i < 120 && runner.state().status === 'starting'; i++) await sleep(1000);
        return runner.state().status === 'running' ? `🟢 **${meta.name}** está prendido. ${tunnel.state().address ? `Entrá con \`${tunnel.state().address}\`` : ''}` : `Lo estoy prendiendo… (${runner.state().status})`;
      },
      apagar: async (user, { admin }) => {
        if (!ctx.isRunning(meta.id)) return `**${meta.name}** ya está apagado.`;
        const playing = runner.state().players;
        if (playing.length && !admin) return `No lo apago: están jugando ${playing.join(', ')}. (Un admin del Discord sí puede.)`;
        ctx.sayToAll(await fresh(), `${user} apagó el server desde Discord.`);
        await sleep(2000);
        await ctx.stopServer();
        return `⚫ Apagué **${meta.name}**.`;
      },
      estado: async () => {
        if (ctx.isRunning(meta.id)) return `🟢 **${meta.name}** está prendido · ${runner.state().players.length} jugando${tunnel.state().address ? ` · \`${tunnel.state().address}\`` : ''}`;
        const s = ctx.sharedStatuses()[meta.id];
        if (s && s.host) return `🟢 Lo tiene prendido ${short(s.host)}${s.address ? ` · \`${s.address}\`` : ''}`;
        return `⚫ **${meta.name}** está apagado. Usá /prender.`;
      },
      jugadores: async () => {
        const list = ctx.isRunning(meta.id) ? runner.state().players : (ctx.sharedStatuses()[meta.id] || {}).players || [];
        return list.length ? `Jugando: ${list.join(', ')}` : 'No hay nadie jugando.';
      },
      votar: async (user, hora) => {
        const v = await community.vote(await fresh(), { time: hora, name: user, source: 'discord' });
        const top = v.slots[0];
        return `🗳 ${user} quiere jugar a las ${cleanTime(hora)}.${top ? ` Por ahora: ${top.count} de ${v.group} a las ${top.time}.` : ''}`;
      },
    };
  }

  async function refreshBot(meta, { force = false } = {}) {
    const config = await botConfig(meta).catch(() => null);
    const status = ctx.sharedStatuses()[meta.id];
    const elsewhere = Boolean(status && status.host && !status.hostIsMe);
    // El bot corre en la compu que tiene el server prendido; si está apagado,
    // en la que acepta pedidos para prender.
    const want = Boolean(config && config.token && config.channelId && !elsewhere && (ctx.isRunning(meta.id) || settings.get().remoteStart));
    const current = bots.get(meta.id);
    if (!want) {
      if (current) {
        current.stop();
        bots.delete(meta.id);
        ctx.send('discord:state', { serverId: meta.id, status: 'off' });
      }
      return;
    }
    // Con un error (por ejemplo, falta un permiso), se prueba de nuevo cada 10 minutos:
    // Discord anula el token de los bots que insisten demasiadas veces.
    const same = current && current.token === config.token && current.channelId === config.channelId;
    if (same && !force && (current.status !== 'error' || Date.now() - current.statusAt < BOT_RETRY_MS)) return;
    if (current) current.stop();
    const bot = new DiscordBot({ token: config.token, channelId: config.channelId, handlers: await botHandlers(meta) });
    bots.set(meta.id, bot);
    bot.on('status', (s) => ctx.send('discord:state', { serverId: meta.id, ...s }));
    bot.on('chat', async ({ name, text }) => {
      if (!ctx.isRunning(meta.id) || runner.state().status !== 'running') return;
      const fresh = await store.get(meta.id);
      const clean = filterOut(fresh, text);
      tellraw(fresh, '@a', [{ text: `[Discord] ${name}: `, color: 'blue' }, { text: clean, color: 'white' }]);
      ctx.pushChat(meta.id, { name: `${name} (Discord)`, text: clean, at: new Date().toISOString(), fromApp: true });
    });
    bot.start().catch((err) => {
      bot.setStatus('error', err.message);
    });
  }

  async function refreshControl(meta) {
    const status = ctx.sharedStatuses()[meta.id];
    const elsewhere = Boolean(status && status.host && !status.hostIsMe);
    const want = Boolean(meta.ntfyTopic && settings.get().remoteStart && !elsewhere);
    const current = controls.get(meta.id);
    if (!want) {
      if (current) {
        current.stop();
        controls.delete(meta.id);
      }
      return;
    }
    if (current && current.topic === `${meta.ntfyTopic}-control`) return;
    if (current) current.stop();
    const control = new ntfy.NtfyControl(meta.ntfyTopic);
    control.on('command', async (command) => {
      try {
        if (command === 'prender' && !runner.proc) {
          await ctx.startServer(meta.id);
          ntfy.publish(meta.ntfyTopic, { title: `Prendiendo ${meta.name}`, message: 'Lo pediste desde el celular.', tags: ['hourglass'] });
        }
        if (command === 'apagar' && ctx.isRunning(meta.id)) {
          await ctx.stopServer();
        }
      } catch (err) {
        ntfy.publish(meta.ntfyTopic, { title: 'No se pudo', message: err.message, tags: ['warning'] });
      }
    });
    control.start();
    controls.set(meta.id, control);
  }

  async function manageRemote() {
    for (const meta of await store.list().catch(() => [])) {
      await refreshBot(meta).catch(() => {});
      await refreshControl(meta).catch(() => {});
    }
  }

  // ---------- Tareas periódicas ----------

  // Cada 15 segundos (como las automatizaciones de main.js).
  async function tick() {
    const state = runner.state();
    if (state.serverId && state.status === 'running') {
      const meta = await store.get(state.serverId).catch(() => null);
      if (meta) {
        // Baneos temporales vencidos.
        const { expired, moderation: next } = moderation.expiredBans(meta);
        if (expired.length) {
          for (const name of expired) runner.sendCommand(`pardon ${name}`, { echo: false });
          await store.setFlags(meta.id, (m) => ({ moderation: moderation.expiredBans(m).moderation || next }));
        }
        if (Date.now() - lastAchievements > 10 * 60 * 1000) {
          lastAchievements = Date.now();
          await checkStatAchievements(meta).catch(() => {});
        }
      }
    }
  }

  // ---------- Fotos al instante ----------

  const photoListeners = new Map(); // id → PhotoListener
  const photoQueue = [];
  let photoBusy = false;
  let photoTimer = null;

  // Cada 3 segundos mira si hay capturas nuevas (F2) y las manda a todos.
  async function photoTick() {
    if (photoBusy || !settings.get().collectPhotos) return;
    photoBusy = true;
    try {
      for (const meta of await store.list().catch(() => [])) {
        if (isProxy(meta)) continue;
        if (!photosSince.has(meta.id)) photosSince.set(meta.id, Date.now() - 7 * 24 * 3600 * 1000);
        // Las de la carpeta común del juego cuentan solo si el server está
        // prendido (acá o en la compu de un amigo), y desde ese momento.
        const status = ctx.sharedStatuses()[meta.id];
        const startedAt = ctx.isRunning(meta.id) ? runner.state().startedAt : status && status.host ? status.startedAt : null;
        const added = await community.collectPhotos(meta, { since: photosSince.get(meta.id), defaultSince: startedAt ? Date.parse(startedAt) : null }).catch(() => []);
        if (added.length) await announcePhotos(meta, added);
      }
    } finally {
      photoBusy = false;
    }
  }

  async function lightCopy(file) {
    const image = nativeImage.createFromPath(file);
    if (image.isEmpty()) return null;
    const { width } = image.getSize();
    return (width > 1600 ? image.resize({ width: 1600, quality: 'good' }) : image).toJPEG(80);
  }

  // Foto nueva de esta compu: a la galería, a los Bloque de los amigos, al chat
  // del juego y a Discord.
  async function announcePhotos(meta, files) {
    ctx.send('group:photos', { serverId: meta.id, added: files.length });
    const me = await shared.me();
    const by = short(me.name);
    // Solo las de recién: al abrir Bloque puede haber viejas sin juntar.
    const fresh = [];
    for (const file of files) {
      const stat = await fs.promises.stat(file).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs < 10 * 60 * 1000) fresh.push(file);
    }
    for (const file of fresh.slice(-8)) {
      const jpeg = await lightCopy(file).catch(() => null);
      if (!jpeg) continue;
      if (meta.shared && settings.get().instantPhotos) {
        photowire.send(meta.shared.sharedId, { name: path.basename(file), by, machineId: me.id, at: new Date().toISOString() }, jpeg).catch((err) => applog.log('fotos', err.message));
      }
      discordPhoto(meta, by, jpeg).catch(() => {});
    }
    if (fresh.length) tellPhoto(meta, by, fresh.length);
  }

  function tellPhoto(meta, by, count = 1) {
    if (!ctx.isRunning(meta.id) || runner.state().status !== 'running') return;
    tellraw(meta, '@a', [{ text: `[Fotos] ${by} subió ${count === 1 ? 'una foto' : `${count} fotos`}. Se ${count === 1 ? 've' : 'ven'} en Bloque → Grupo.`, color: 'light_purple' }]);
  }

  async function discordPhoto(meta, by, jpeg) {
    const url = meta.discordWebhook;
    if (!url || !/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(url)) return;
    const form = new FormData();
    form.append('payload_json', JSON.stringify({ username: 'Bloque', content: `📸 **${escapeMarkdown(by)}** subió una foto.`, allowed_mentions: { parse: [] } }));
    form.append('files[0]', new Blob([jpeg], { type: 'image/jpeg' }), 'foto.jpg');
    await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) });
  }

  function refreshPhotoListeners(servers) {
    const on = settings.get().instantPhotos;
    const wanted = new Set(on ? servers.filter((m) => m.shared && m.shared.sharedId).map((m) => m.id) : []);
    for (const [id, listener] of photoListeners) {
      if (wanted.has(id)) continue;
      listener.stop();
      photoListeners.delete(id);
    }
    for (const meta of servers) {
      if (!wanted.has(meta.id) || photoListeners.has(meta.id)) continue;
      const listener = new photowire.PhotoListener(meta.shared.sharedId);
      listener.on('photo', (photo) => {
        photoQueue.push([meta.id, photo]);
        drainPhotos().catch(() => {});
      });
      listener.start();
      photoListeners.set(meta.id, listener);
    }
  }

  let draining = false;
  async function drainPhotos() {
    if (draining) return;
    draining = true;
    try {
      while (photoQueue.length) {
        const [id, photo] = photoQueue.shift();
        const me = await shared.me();
        if (photo.header.machineId === me.id) continue;
        const meta = await store.get(id).catch(() => null);
        if (photo.header.hide) {
          if (meta && (await community.recallPhoto(meta, photo.header).catch(() => false))) ctx.send('group:photos', { serverId: id, removed: 1 });
          continue;
        }
        const file = meta && (await community.saveInstant(meta, photo).catch(() => null));
        if (!file) continue;
        const recent = Date.now() - Date.parse(photo.header.at) < 5 * 60 * 1000;
        ctx.send('group:photos', { serverId: id, added: 1, by: photo.header.by, thumb: recent ? await thumbnail(file, 640).catch(() => null) : null, name: path.basename(file) });
        if (recent) {
          ctx.notify(`${photo.header.by} subió una foto`, `${meta.name}: abrí Bloque → Grupo para verla.`);
          tellPhoto(meta, photo.header.by);
        }
      }
    } finally {
      draining = false;
    }
  }

  function stopPhotos() {
    clearInterval(photoTimer);
    for (const l of photoListeners.values()) l.stop();
    photoListeners.clear();
  }

  // Cada 20 segundos (junto con el repaso de los compartidos).
  async function slowTick() {
    const servers = await store.list().catch(() => []);
    const me = await shared.me();
    for (const meta of servers) {
      // Las compus del grupo: esta compu avisa que está.
      if (meta.shared) community.beat(meta).catch(() => {});

      // Baneos vencidos con el server apagado: se sacan del archivo.
      if (!ctx.isRunning(meta.id)) {
        const { expired, moderation: next } = moderation.expiredBans(meta);
        if (expired.length && !meta.shared) {
          await moderation.pardonInFile(store.dir(meta.id), expired);
          await store.setFlags(meta.id, { moderation: next });
        }
      }

      // Mudanza: otra compu me pasa el server.
      if (meta.shared && settings.get().acceptHandoff) {
        const handoff = await shared.pendingHandoff(meta).catch(() => null);
        const status = ctx.sharedStatuses()[meta.id];
        if (handoff && !runner.proc && !(status && status.host && !status.hostIsMe)) {
          const key = `handoff:${meta.id}:${handoff.at}`;
          if (!notified.has(key)) ctx.notify(`${short(handoff.fromName)} te pasó ${meta.name}`, 'Lo estoy prendiendo en esta compu…');
          notified.add(key);
          // El mundo puede tardar en terminar de llegar: se prueba de nuevo en la
          // próxima vuelta, mientras el pedido siga vigente (15 minutos).
          if (!ctx.isStarting()) {
            ctx
              .startServer(meta.id)
              .then(() => shared.clearHandoff(meta))
              .catch((err) => {
                if (!notified.has(`${key}:error`)) ctx.notify('Todavía no se pudo recibir el server', `${err.message} Sigo probando.`);
                notified.add(`${key}:error`);
              });
          }
        }
      }

      // Mods de los amigos al día.
      if (meta.shared && fs.existsSync(path.join(meta.shared.folder, 'cliente', 'mods.json'))) {
        const known = clientHashes.has(meta.id) ? clientHashes.get(meta.id) : meta.clientModsHash || null;
        const result = await syncFromShared(meta.shared.folder, meta, known).catch(() => null);
        if (result && result.changed) {
          clientHashes.set(meta.id, result.hash);
          await store.setFlags(meta.id, { clientModsHash: result.hash });
          ctx.notify('Mods actualizados', `Tu Minecraft ya tiene los mods nuevos de ${meta.name} (${result.count}).`);
        } else if (result && result.needsFullPrepare && !notified.has(`prepare:${meta.id}:${meta.mcVersion}`)) {
          notified.add(`prepare:${meta.id}:${meta.mcVersion}`);
          ctx.notify(`${meta.name} cambió de versión`, 'Abrí Bloque y tocá "Preparar mi Minecraft" para seguir entrando.');
        }
      }

      // Waypoints del mapa (Simple Map): el mod los guarda según la dirección
      // con la que se entra, y con Tailscale cambia según quién lo prenda. Se
      // juntan los de todas las direcciones de este server (ver waypoints.js).
      {
        const addresses = [];
        const status = ctx.sharedStatuses()[meta.id];
        if (status && status.address) addresses.push(status.address);
        const t = tunnel.state();
        if (ctx.isRunning(meta.id) && t.status === 'online' && t.address) addresses.push(t.address);
        await waypoints.sync({ dataDir, meta, gameDir: gameDirFor(meta), addresses }).catch((err) => applog.log('waypoints', err.message));
      }

      // El grupo recomienda shaders o mods nuevos para el juego de cada uno.
      if (meta.shared) {
        const group = await readGroupExtras(meta.shared.folder);
        const key = group && `extras:${meta.id}:${group.hash}`;
        if (group && group.machineId !== me.id && meta.groupExtrasSeen !== group.hash && !notified.has(key)) {
          notified.add(key);
          await store.setFlags(meta.id, { groupExtrasSeen: group.hash });
          ctx.notify(`${group.by} eligió los extras del grupo`, `${meta.name}: ${group.text}. Tocá "Preparar mi Minecraft" para tenerlos.`);
        }
      }

      // Votación: cuando la mitad del grupo quiere jugar a la misma hora.
      const votes = await community.votes(meta).catch(() => null);
      if (votes && votes.slots.length) {
        const top = votes.slots[0];
        const needed = Math.max(2, Math.ceil(votes.group / 2));
        const key = `vote:${meta.id}:${votes.date}:${top.time}`;
        if (top.count >= needed && !notified.has(key)) {
          notified.add(key);
          const text = `${top.count} de ${votes.group} quieren jugar a las ${top.time}: ${top.names.join(', ')}.`;
          ctx.notify(`¡Se juega a las ${top.time}!`, `${meta.name}: ${text}`);
          if (await machineIsLeader(meta)) {
            botSay(meta, `🗳 ¡Se juega a las **${top.time}**! ${escapeMarkdown(text)}`);
            phone(meta, `Se juega a las ${top.time}`, text, ['tada']);
            ctx.discord(meta, `🗳 ¡Se juega a las **${top.time}**! ${text}`);
          }
        }
      }

      // Agenda: aviso 15 minutos antes y a la hora.
      const events = await community.agenda(meta).catch(() => []);
      for (const e of events) {
        const left = Date.parse(e.at) - Date.now();
        for (const [mark, label] of [
          [15 * 60 * 1000, 'en 15 minutos'],
          [0, 'ahora'],
        ]) {
          const key = `agenda:${e.id}:${mark}`;
          if (left <= mark && left > mark - 10 * 60 * 1000 && !notified.has(key)) {
            notified.add(key);
            ctx.notify(`${e.title} ${label}`, `${meta.name}${e.by ? ` · la agendó ${e.by}` : ''}`);
            if (await machineIsLeader(meta)) {
              botSay(meta, `📅 **${escapeMarkdown(e.title)}** ${label}.`);
              phone(meta, `${e.title} ${label}`, meta.name, ['calendar']);
              ctx.discord(meta, `📅 **${e.title}** ${label} en ${meta.name}.`);
            }
            if (mark === 0 && e.autoStart && e.byMachine === me.id && !runner.proc) ctx.startServer(meta.id).catch(() => {});
          }
        }
      }
    }

    refreshPhotoListeners(servers);

    // Versión nueva de Minecraft (cada 6 horas).
    if (Date.now() - lastMcCheck > MC_CHECK_MS) {
      lastMcCheck = Date.now();
      checkMinecraft(servers).catch(() => {});
    }

    await manageSleeper().catch(() => {});
    await manageRemote().catch(() => {});
  }

  async function checkMinecraft(servers) {
    const latest = await mcupdates.latestRelease();
    if (!latest) return;
    const known = settings.get().lastKnownRelease;
    if (!known) {
      await settings.set({ lastKnownRelease: latest });
      return;
    }
    if (latest !== known || (mcUpdate && mcUpdate.version === latest)) {
      const report = await mcupdates.report(servers, latest);
      const isNew = latest !== known;
      mcUpdate = report;
      ctx.send('mc:update', report);
      if (isNew) {
        await settings.set({ lastKnownRelease: latest });
        const lines = report.servers.map((s) => `${s.name}: ${s.addons ? `${s.ready} de ${s.addons} mods listos` : s.typeReady ? 'listo' : `${s.type} todavía no la tiene`}`);
        ctx.notify(`Salió Minecraft ${latest}`, lines.slice(0, 3).join(' · ') || 'Abrí Bloque para ver si tus servers ya pueden pasarse.');
      }
    }
  }

  // ---------- Canales de la ventana ----------

  function register(handle) {
    const { mutate, requireStopped, isRunning } = ctx;

    // Cómo van los waypoints del mapa (Simple Map) en el juego de esta compu.
    handle('waypoints:status', (id) => waypoints.status(dataDir, String(id || '')));

    // Spark: qué mod o plugin causa el lag.
    handle('spark:profile', async (id, seconds) => {
      const meta = await store.get(id);
      if (!spark.sparkSupported(meta)) throw new Error('El perfilador necesita un server con plugins o mods (Paper, Purpur, Fabric, Forge o NeoForge).');
      if (!spark.sparkBundled(meta)) {
        const { installed } = await mutate(id, () => tools.ensureAddon(store, id, 'spark', 'spark'));
        if (installed) return { needsRestart: isRunning(id), installed: true };
      }
      if (!isRunning(id)) throw new Error('Prendé el server para medir.');
      const result = await spark.profile(runner, Math.max(20, Math.min(120, Number(seconds) || 40)));
      return { findings: spark.findings(result), sources: result.sources };
    });

    // Prueba automática de Java.
    handle('javatune:state', async (id) => javatune.state(await store.get(id)));
    handle('javatune:set', async (id, on) => {
      const meta = await store.get(id);
      if (on && !javatune.eligible(meta)) throw new Error('Esta versión o tipo de server no informa cuánto tarda cada tick, así que no se puede comparar.');
      const tune = { ...(meta.javaTune || {}), on: Boolean(on) };
      if (on && tune.chosen) Object.assign(tune, { chosen: null, results: {} });
      await store.setFlags(id, { javaTune: tune });
      return javatune.state(await store.get(id));
    });
    handle('javatune:reset', async (id) => {
      await store.setFlags(id, { javaTune: null, javaOverride: null });
      return javatune.state(await store.get(id));
    });

    // Backups: miniaturas, borrar y nube.
    handle('backups:thumb', async (id, file) => {
      const name = path.basename(String(file).replace(/^inc:/, '')).replace(/\.json$/, '.png');
      const target = path.join(backups.thumbsDir(id), name);
      return fs.existsSync(target) ? `data:image/png;base64,${(await fs.promises.readFile(target)).toString('base64')}` : null;
    });
    handle('backups:remove', (id, file) => backups.remove(id, file));
    handle('backups:cloud', async (id) => {
      const meta = await store.get(id);
      return { folder: meta.cloudBackup ? meta.cloudBackup.folder : null, suggestions: cloudRoots().slice(0, 6), list: await backups.listCloud(meta).catch(() => []) };
    });
    handle('backups:cloudSet', async (id, off) => {
      if (off) return store.setFlags(id, { cloudBackup: null });
      const folder = await pickFolder('Elegí una carpeta de Google Drive, Dropbox, OneDrive o iCloud para los backups');
      if (!folder) return null;
      const meta = await store.setFlags(id, { cloudBackup: { folder } });
      return backups.mirror(meta);
    });
    handle('backups:mirror', async (id) => backups.mirror(await store.get(id)));
    handle('backups:cloudRestore', async (id, file) => {
      requireStopped(id, 'restaurar un backup');
      const meta = await store.get(id);
      return mutate(id, () => backups.restore(id, file, { from: backups.cloudFolder(meta) }));
    });

    // Modo prueba: clonar el server y aplicar lo probado al real.
    handle('servers:clone', async (id) => {
      requireStopped(id, 'clonarlo');
      const meta = await store.get(id);
      const newId = makeId(`${meta.name} prueba`);
      const from = store.dir(id);
      const to = store.dir(newId);
      busyNote('Copiando el server…');
      await fs.promises.cp(from, to, { recursive: true, filter: (src) => !/[\\/](logs|crash-reports|bluemap)([\\/]|$)/.test(src.slice(from.length)) });
      const copy = { ...meta, id: newId, name: `${meta.name} (prueba)`.slice(0, 40), testOf: id, createdAt: new Date().toISOString() };
      for (const key of ['shared', 'discordWebhook', 'ntfyTopic', 'cloudBackup', 'javaTune']) delete copy[key];
      await writeJson(path.join(to, 'bloque.json'), copy);
      activity.log(meta, 'clone', { to: copy.name }).catch(() => {});
      return copy;
    });
    handle('servers:applyTest', async (testId) => {
      const test = await store.get(testId);
      if (!test.testOf) throw new Error('Este server no es una copia de prueba.');
      requireStopped(testId, 'aplicar los cambios');
      requireStopped(test.testOf, 'aplicar los cambios');
      return mutate(test.testOf, async () => {
        const real = await store.get(test.testOf);
        const realDir = store.dir(real.id);
        const testDir = store.dir(testId);
        if ((await worldFolders(realDir).catch(() => [])).length) await backups.create(real.id, { label: 'antes-de-aplicar-prueba' });
        // Lo que se lleva: el server en sí, mods, plugins y configuración. El mundo no.
        const names = ['server.jar', 'libraries', 'mods', 'mods-desactivados', 'plugins', 'plugins-desactivados', 'config', 'user_jvm_args.txt', 'bukkit.yml', 'spigot.yml', 'paper.yml', 'purpur.yml'];
        for (const name of await fs.promises.readdir(testDir)) if (/^(forge|neoforge)-.*\.jar$/i.test(name)) names.push(name);
        for (const name of names) {
          const src = path.join(testDir, name);
          const dst = path.join(realDir, name);
          if (!fs.existsSync(src)) continue;
          await fs.promises.rm(dst, { recursive: true, force: true });
          await fs.promises.cp(src, dst, { recursive: true });
        }
        const testWorld = path.join(await store.worldDir(testId), 'datapacks');
        if (fs.existsSync(testWorld)) {
          const realDatapacks = path.join(await store.worldDir(real.id), 'datapacks');
          await fs.promises.rm(realDatapacks, { recursive: true, force: true });
          await fs.promises.cp(testWorld, realDatapacks, { recursive: true });
        }
        const keys = ['type', 'mcVersion', 'releaseTime', 'javaMajor', 'loaderVersion', 'launch', 'addons', 'modProfiles', 'activeModProfile', 'javaArgs', 'gamerules', 'bluemap', 'bedrock'];
        const patch = Object.fromEntries(keys.filter((k) => test[k] !== undefined).map((k) => [k, test[k]]));
        patch.healthApplied = null;
        const updated = await store.setFlags(real.id, patch);
        activity.log(updated, 'apply-test', { from: test.name }).catch(() => {});
        return updated;
      });
    });

    // Mudanza a otra compu del grupo.
    handle('handoff:computers', async (id) => {
      const meta = await store.get(id);
      if (!meta.shared) return [];
      return community.computers(meta);
    });
    handle('handoff:request', async (id, machineId) => {
      const meta = await store.get(id);
      if (!meta.shared) throw new Error('Solo se pueden pasar los servers compartidos.');
      if (!isRunning(id)) throw new Error('El server tiene que estar prendido en esta compu.');
      const target = (await community.computers(meta)).find((c) => c.id === machineId && c.online && !c.me);
      if (!target) throw new Error('Esa compu no tiene Bloque abierto ahora.');
      await shared.requestHandoff(meta, target);
      ctx.sayToAll(meta, `El server se muda a la compu de ${short(target.name)}. En 15 segundos se apaga; volvé a entrar en un minuto con la misma dirección.`);
      activity.log(meta, 'handoff', { to: target.name }).catch(() => {});
      setTimeout(() => ctx.stopServer().catch(() => {}), 15000);
      return { to: target.name, sameAddress: Boolean(await shared.tunnelSecret(meta)) };
    });

    // Server dormido y despertar compus.
    handle('wake:set', async (id, on) => {
      await settings.set({ wakeServer: on ? id : settings.get().wakeServer === id ? '' : settings.get().wakeServer });
      await manageSleeper();
      return { wakeServer: settings.get().wakeServer, sleeping: Boolean(sleeper) };
    });
    handle('wake:state', () => ({ wakeServer: settings.get().wakeServer, sleeping: Boolean(sleeper), serverId: sleeperId }));
    handle('wake:computer', async (id, machineId) => {
      const meta = await store.get(id);
      const target = (await community.computers(meta)).find((c) => c.id === machineId);
      if (!target || !target.mac) throw new Error('No sé la dirección de red de esa compu (tiene que haber abierto Bloque al menos una vez).');
      await wakeOnLan(target.mac);
      return target.name;
    });

    // Red con Velocity.
    handle('network:candidates', async () => (await store.list()).filter((m) => network.memberSupported(m) && !m.shared && !m.testOf).map((m) => ({ id: m.id, name: m.name, type: m.type, mcVersion: m.mcVersion, eulaAccepted: m.eulaAccepted })));
    handle('network:create', async ({ name, members, defaultId, onlineMode = true }) => {
      if (!Array.isArray(members) || !members.length) throw new Error('Elegí al menos un server para la red.');
      const versions = await listVersions('velocity');
      const version = (versions.find((v) => v.stable) || versions[0]).id;
      const meta = await store.create({ name: name || 'Mi red', type: 'velocity', mcVersion: version, ramMb: 1024, onlineMode }, (p) => ctx.send('install:progress', p));
      const list = [];
      for (const id of new Set(members)) {
        const m = await store.get(id);
        list.push({ id, alias: network.alias(m.name) });
      }
      try {
        await store.setFlags(meta.id, { eulaAccepted: true, network: { members: list, default: defaultId || members[0], secret: network.newSecret() } });
        ctx.send('install:progress', { step: 'network' });
        await network.firstRun(store, await store.get(meta.id));
        await network.writeConfig(store, await store.get(meta.id));
      } catch (err) {
        await fs.promises.rm(store.dir(meta.id), { recursive: true, force: true });
        throw err;
      }
      activity.log(meta, 'create', { network: true }).catch(() => {});
      return store.get(meta.id);
    });
    handle('network:update', async (id, { members, defaultId }) => {
      requireStopped(id, 'cambiar la red');
      const meta = await store.get(id);
      const list = [];
      for (const mid of new Set(members)) {
        const m = await store.get(mid);
        list.push({ id: mid, alias: network.alias(m.name) });
      }
      await store.setFlags(id, { network: { ...meta.network, members: list, default: defaultId || members[0] } });
      await network.writeConfig(store, await store.get(id));
      return store.get(id);
    });
    handle('network:state', () => pool.state());

    // Mapa, zonas, spawn y borde del mundo.
    handle('world:mapInfo', (id) => maps.worldInfo(id));
    handle('map:tile', (id, dim, x, z, { small, quick } = {}) => maps.tileImage(id, dim || 'overworld', Number(x), Number(z), { small: Boolean(small), quick: Boolean(quick) }));
    // Marcas del mapa (privadas y del grupo) y sus fotos.
    handle('marks:list', async (id) => marks.list(await store.get(id)));
    handle('marks:save', async (id, mark) => marks.save(await store.get(id), mark));
    handle('marks:remove', async (id, markId) => marks.remove(await store.get(id), markId));
    handle('marks:importPhotos', async (id, paths) => {
      let files = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && path.isAbsolute(p)) : null;
      if (!files) {
        const result = await dialog.showOpenDialog(window(), { title: 'Elegí tus fotos', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Fotos', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] });
        if (result.canceled || !result.filePaths.length) return null;
        files = result.filePaths;
      }
      return marks.importPhotos(await store.get(id), files);
    });
    handle('marks:thumb', async (id, photo) => {
      const file = await marks.photoPath(await store.get(id), photo);
      return file ? thumbnail(file, 320) : null;
    });
    handle('marks:openPhoto', async (id, photo) => {
      const file = await marks.photoPath(await store.get(id), photo);
      if (!file) throw new Error('Esa foto ya no está.');
      const error = await shell.openPath(file);
      if (error) throw new Error(error);
    });
    handle('map:regions', (id, dim) => maps.regions(id, dim));
    handle('world:setZones', async (id, zones) => {
      const clean = (Array.isArray(zones) ? zones : []).slice(0, 30).map((z, i) => ({
        id: String(z.id || `z${i}`).slice(0, 12),
        name: String(z.name || `Zona ${i + 1}`).slice(0, 40),
        x1: Math.round(Number(z.x1) || 0),
        z1: Math.round(Number(z.z1) || 0),
        x2: Math.round(Number(z.x2) || 0),
        z2: Math.round(Number(z.z2) || 0),
        allowed: (Array.isArray(z.allowed) ? z.allowed : []).map((n) => String(n).trim()).filter((n) => /^\.?[A-Za-z0-9_]{1,16}$/.test(n)).slice(0, 50),
        enabled: z.enabled !== false,
      }));
      const meta = await mutate(id, () => store.setFlags(id, { zones: clean }));
      if (datapack.supported(meta) && (await worldFolders(store.dir(id)).catch(() => [])).length) {
        await datapack.write(await store.worldDir(id), meta);
        if (isRunning(id) && runner.state().status === 'running') {
          runner.sendCommand('reload', { echo: false });
          runner.sendCommand('datapack enable "file/bloque"', { echo: false });
        }
      }
      return clean;
    });
    // Pone el spawn en un punto. La primera vez se guarda dónde estaba, para
    // poder volver atrás con "Volver al spawn anterior".
    async function applySpawn(id, spawn) {
      if (isRunning(id) && runner.state().status === 'running') {
        runner.sendCommand(`setworldspawn ${spawn.x} ${spawn.y || 100} ${spawn.z}`, { echo: false });
        // Así el mapa (que lee el mundo guardado) ya muestra el cambio.
        runner.sendCommand('save-all', { echo: false });
        return true;
      }
      await mutate(id, () => store.setFlags(id, (m) => ({ pendingWorld: { ...(m.pendingWorld || {}), spawn } })));
      return false;
    }
    handle('world:setSpawn', async (id, { x, z }) => {
      const sx = Math.round(Number(x));
      const sz = Math.round(Number(z));
      const y = (await maps.surfaceY(id, sx, sz).catch(() => null)) || null;
      const meta = await store.get(id);
      if (!meta.originalSpawn) {
        const info = await maps.worldInfo(id, { raw: true }).catch(() => null);
        if (info) await mutate(id, () => store.setFlags(id, { originalSpawn: info.spawn }));
      }
      const applied = await applySpawn(id, { x: sx, y: y || 80, z: sz });
      return { applied, y };
    });
    // Deshace el cambio del spawn: vuelve a donde estaba antes del primer cambio.
    handle('world:undoSpawn', async (id) => {
      const meta = await store.get(id);
      const running = isRunning(id) && runner.state().status === 'running';
      const original = meta.originalSpawn;
      if (!running && meta.pendingWorld && meta.pendingWorld.spawn) {
        // Todavía no se aplicó: alcanza con olvidarlo.
        await mutate(id, () =>
          store.setFlags(id, (m) => {
            const pending = { ...(m.pendingWorld || {}) };
            delete pending.spawn;
            return { pendingWorld: Object.keys(pending).length ? pending : null };
          }),
        );
        const info = await maps.worldInfo(id, { raw: true }).catch(() => null);
        if (info && original && info.spawn.x === original.x && info.spawn.z === original.z) await mutate(id, () => store.setFlags(id, { originalSpawn: null }));
        return { spawn: info ? info.spawn : original, applied: false, pending: false };
      }
      if (!original) throw new Error('El spawn no se cambió desde Bloque: no hay uno anterior al que volver.');
      const applied = await applySpawn(id, original);
      await mutate(id, () => store.setFlags(id, { originalSpawn: null }));
      return { spawn: original, applied, pending: !applied };
    });
    handle('world:setBorder', async (id, border) => {
      const value = border ? { x: Math.round(Number(border.x) || 0), z: Math.round(Number(border.z) || 0), size: Math.max(16, Math.min(59999968, Math.round(Number(border.size) || 2000))) } : 'off';
      if (isRunning(id) && runner.state().status === 'running') {
        if (value === 'off') runner.sendCommand('worldborder set 59999968', { echo: false });
        else {
          runner.sendCommand(`worldborder center ${value.x} ${value.z}`, { echo: false });
          runner.sendCommand(`worldborder set ${value.size}`, { echo: false });
        }
        runner.sendCommand('save-all', { echo: false });
        return { applied: true };
      }
      await mutate(id, () => store.setFlags(id, (m) => ({ pendingWorld: { ...(m.pendingWorld || {}), border: value } })));
      return { applied: false };
    });

    // Nether, End y chunks sin visitar.
    handle('world:resetDimension', async (id, dim) => {
      requireStopped(id, 'reiniciar esa dimensión');
      return mutate(id, async () => {
        // Sin backup no se borra nada (salvo que todavía no haya mundo).
        if ((await worldFolders(store.dir(id)).catch(() => [])).length) await backups.create(id, { label: `antes-de-reiniciar-${dim === 'end' ? 'end' : 'nether'}` });
        const result = await worlds.resetDimension(id, dim);
        activity.log(await store.get(id), 'reset-dim', { dim }).catch(() => {});
        return result;
      });
    });
    handle('world:pruneScan', (id, opts) => worlds.pruneWalk(id, { ...(opts || {}), apply: false }));
    handle('world:prune', async (id, opts) => {
      requireStopped(id, 'borrar chunks');
      return mutate(id, async () => {
        await backups.create(id, { label: 'antes-de-borrar-chunks' });
        const result = await worlds.pruneWalk(id, { ...(opts || {}), apply: true });
        activity.log(await store.get(id), 'prune', { chunks: result.chunks }).catch(() => {});
        return result;
      });
    });

    // Semillas con vista previa.
    handle('seeds:random', () => randomSeed());
    handle('seeds:preview', async (id, { seed, levelType }) => {
      const meta = await store.get(id);
      if (!meta.eulaAccepted) throw new Error('Primero aceptá el EULA de Minecraft (se pide la primera vez que prendés el server).');
      return seedPreview.run({ mcVersion: meta.mcVersion, seed, levelType }, (p) => ctx.send('install:progress', p));
    });
    handle('seeds:cancel', () => seedPreview.cancel());

    // Bedrock con Chunker.
    handle('bedrock:importWorld', async (id, { asNew, name }) => {
      requireStopped(id, 'importar un mundo');
      const result = await dialog.showOpenDialog(window(), { title: 'Elegí el mundo de Bedrock (.mcworld)', properties: ['openFile'], filters: [{ name: 'Mundo de Bedrock', extensions: ['mcworld', 'zip'] }] });
      if (result.canceled) return null;
      const meta = await store.get(id);
      const conv = await bedrock.importMcworld(dataDir, result.filePaths[0], meta.mcVersion, (p) => ctx.send('install:progress', p));
      try {
        return await mutate(id, async () => {
          if (!asNew && (await worldFolders(store.dir(id)).catch(() => [])).length) await backups.create(id, { label: 'antes-de-importar' });
          const imported = await worlds.import(id, conv.dir, { asNew, name: name || path.basename(result.filePaths[0]).replace(/\.(mcworld|zip)$/i, '').replace(/[^\w -]/g, '').slice(0, 30) || 'bedrock' });
          await store.setFlags(id, { healthApplied: null });
          activity.log(meta, 'import', { world: `${imported.name} (Bedrock)` }).catch(() => {});
          return imported;
        });
      } finally {
        await conv.cleanup();
      }
    });
    handle('bedrock:exportWorld', async (id) => {
      const meta = await store.get(id);
      const result = await dialog.showSaveDialog(window(), { title: 'Guardar el mundo para Bedrock', defaultPath: `${meta.name}.mcworld`, filters: [{ name: 'Mundo de Bedrock', extensions: ['mcworld'] }] });
      if (result.canceled) return null;
      const staging = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bloque-mcworld-'));
      try {
        if (isRunning(id)) await backups.pauseSaving();
        let folder;
        try {
          folder = await worlds.stageExport(id, staging);
        } finally {
          if (isRunning(id) && runner.proc) runner.sendCommand('save-on', { echo: false });
        }
        return await bedrock.exportMcworld(dataDir, folder, result.filePath, (p) => ctx.send('install:progress', p));
      } finally {
        await fs.promises.rm(staging, { recursive: true, force: true });
      }
    });

    // Grupo: compus, votación, agenda, fotos.
    handle('group:overview', async (id) => {
      const meta = await store.get(id);
      const [computers, votes, agenda] = await Promise.all([community.computers(meta).catch(() => []), community.votes(meta).catch(() => null), community.agenda(meta).catch(() => [])]);
      return { computers, votes, agenda, shared: Boolean(meta.shared) };
    });
    handle('group:vote', async (id, time) => {
      const meta = await store.get(id);
      const result = await community.vote(meta, { time });
      if (await machineIsLeader(meta)) botSay(meta, `🗳 ${escapeMarkdown(short((await shared.me()).name))} quiere jugar a las ${cleanTime(time)}.`);
      return result;
    });
    handle('group:unvote', async (id) => community.unvote(await store.get(id)));
    handle('group:addEvent', async (id, event) => {
      const meta = await store.get(id);
      const list = await community.addEvent(meta, event);
      const added = list.find((e) => e.title === String(event.title || 'Partida').trim().slice(0, 80)) || list[list.length - 1];
      if (added) {
        const when = new Date(added.at).toLocaleString('es', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
        ctx.discord(meta, `📅 Nueva partida: **${added.title}**, el ${when}.`);
        botSay(meta, `📅 Nueva partida: **${escapeMarkdown(added.title)}**, el ${when}.`);
        phone(meta, `Nueva partida: ${added.title}`, when, ['calendar']);
      }
      return list;
    });
    handle('group:removeEvent', async (id, eventId) => community.removeEvent(await store.get(id), eventId));
    handle('group:photos', async (id, { group, limit, publicOnly } = {}) => community.gallery(await store.get(id), { thumb: (file) => thumbnail(file), group, limit, publicOnly }));
    handle('photoGroups:create', async (id, name) => community.createPhotoGroup(await store.get(id), name));
    handle('photoGroups:rename', async (id, groupId, name) => community.renamePhotoGroup(await store.get(id), groupId, name));
    handle('photoGroups:remove', async (id, groupId) => community.removePhotoGroup(await store.get(id), groupId));
    handle('photoGroups:set', async (id, groupId, names, on) => community.setInPhotoGroup(await store.get(id), groupId, names, on));
    handle('group:setPhotosPrivate', async (id, names, on) => {
      const meta = await store.get(id);
      const changed = await community.setPhotosPrivate(meta, names, Boolean(on));
      if (on && meta.shared && settings.get().instantPhotos) {
        const me = await shared.me();
        for (const name of changed) photowire.recall(meta.shared.sharedId, { name, machineId: me.id, at: new Date().toISOString() }).catch((err) => applog.log('fotos', err.message));
      }
      ctx.send('group:photos', { serverId: id });
      return changed.length;
    });
    // Con `groupId`, las fotos subidas quedan además en ese grupo. Con `hidden`,
    // quedan privadas: no se avisan ni salen de esta compu.
    handle('group:addPhotos', async (id, paths, groupId, hidden) => {
      let files = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && path.isAbsolute(p)) : null;
      if (!files) {
        const result = await dialog.showOpenDialog(window(), { title: 'Elegí las fotos', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Fotos', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] });
        if (result.canceled || !result.filePaths.length) return null;
        files = result.filePaths;
      }
      const meta = await store.get(id);
      const added = await community.addPhotos(meta, files.slice(0, 20), { hidden: Boolean(hidden) });
      if (hidden) {
        ctx.send('group:photos', { serverId: id });
        return added.length;
      }
      if (groupId) await community.setInPhotoGroup(meta, groupId, added.map((f) => path.basename(f)), true).catch(() => {});
      await announcePhotos(meta, added);
      return added.length;
    });
    handle('group:openPhoto', async (id, name) => {
      const error = await shell.openPath(community.photoPath(await store.get(id), name));
      if (error) throw new Error(error);
    });
    handle('group:photosFolder', async (id) => {
      const dir = community.photosDir(await store.get(id));
      await fs.promises.mkdir(dir, { recursive: true });
      await shell.openPath(dir);
    });

    // Perfil de cada amigo.
    handle('players:profile', async (id, name) => {
      const meta = await store.get(id);
      const stats = (await playerStats(store, id).catch(() => [])).find((p) => String(p.name).toLowerCase() === String(name).toLowerCase()) || null;
      const ach = stats ? await datapack.playerAchievements(await store.worldDir(id), stats.uuid) : { ours: [], vanilla: 0 };
      const all = datapack.achievements(meta);
      const mod = moderation.state(meta);
      const lower = String(name).toLowerCase();
      return {
        name,
        skin: meta.onlineMode ? await community.skin(name) : null,
        stats,
        achievements: all.map((a) => ({ key: a.key, title: a.title, text: a.text, done: ach.ours.includes(a.key) || ((meta.achievementsGranted || {})[a.key] || []).includes(lower) })),
        vanillaAdvancements: ach.vanilla,
        invitedBy: (meta.invitedBy || {})[lower] || null,
        muted: mod.mutes[lower] && mod.mutes[lower] > Date.now() ? mod.mutes[lower] : null,
        banned: mod.bans[lower] || null,
        history: mod.log.filter((e) => String(e.player || '').toLowerCase() === lower).slice(0, 30),
        online: isRunning(id) && runner.state().players.some((p) => p.toLowerCase() === lower),
        pluginReady: moderation.pluginSupported(meta),
      };
    });
    handle('players:setInvitedBy', async (id, name, by) =>
      mutate(id, async () => {
        const meta = await store.get(id);
        const invitedBy = { ...(meta.invitedBy || {}) };
        const clean = String(by || '').trim().slice(0, 40);
        if (clean) invitedBy[String(name).toLowerCase()] = clean;
        else delete invitedBy[String(name).toLowerCase()];
        return store.setFlags(id, { invitedBy });
      }),
    );

    // Moderación.
    const me = async () => short((await shared.me()).name);
    handle('mod:warn', async (id, name, reason) => {
      if (!isRunning(id)) throw new Error('El server tiene que estar prendido para avisarle.');
      const meta = await store.get(id);
      for (const c of moderation.warnCommands(meta, name, reason)) runner.sendCommand(c, { echo: false });
      const by = await me();
      return store.setFlags(id, (m) => ({ moderation: moderation.withLog(m, { type: 'warn', player: moderation.cleanName(name), reason: reason || '', by }) }));
    });
    handle('mod:kick', async (id, name, reason) => {
      if (!isRunning(id)) throw new Error('El server tiene que estar prendido.');
      const by = await me();
      runner.sendCommand(`kick ${moderation.cleanName(name)} ${String(reason || 'Te echaron del server.').replace(/[\r\n]/g, ' ').slice(0, 100)}`, { echo: false });
      return store.setFlags(id, (m) => ({ moderation: moderation.withLog(m, { type: 'kick', player: moderation.cleanName(name), reason: reason || '', by }) }));
    });
    handle('mod:mute', async (id, name, minutes, reason) => {
      const meta = await store.get(id);
      if (!moderation.pluginSupported(meta)) throw new Error('Silenciar necesita un server Paper, Purpur o Folia (usa el plugin BloqueChat, que viene con la app).');
      const by = await me();
      let result = { installed: false };
      // El plugin va adentro del cambio: en un compartido apagado también se sube.
      const updated = await mutate(id, async () => {
        const saved = await store.setFlags(id, (m) => ({ moderation: moderation.mute(m, name, minutes, by, reason) }));
        result = await moderation.syncPlugin(store.dir(id), saved, ctx.binDir);
        return saved;
      });
      if (isRunning(id)) tellraw(updated, moderation.cleanName(name), [{ text: `Te silenciaron por ${minutes} minutos.`, color: 'red' }]);
      return { meta: updated, needsRestart: result.installed && isRunning(id) };
    });
    handle('mod:unmute', async (id, name) => {
      const by = await me();
      return mutate(id, async () => {
        const saved = await store.setFlags(id, (m) => ({ moderation: moderation.unmute(m, name, by) }));
        await moderation.syncPlugin(store.dir(id), saved, ctx.binDir).catch(() => {});
        return saved;
      });
    });
    handle('mod:ban', async (id, name, minutes, reason) => {
      const clean = moderation.cleanName(name);
      const by = await me();
      // Todo adentro del cambio: en un compartido apagado, el baneo se sube con lo demás.
      return mutate(id, async () => {
        if (isRunning(id)) runner.sendCommand(`ban ${clean} ${String(reason || `Baneado por ${minutes} minutos`).replace(/[\r\n]/g, ' ').slice(0, 100)}`, { echo: false });
        else {
          const file = path.join(store.dir(id), 'banned-players.json');
          // Sin su número de cuenta el juego ignora el baneo: mejor avisar que no se pudo.
          const who = await ctx.players.identity(id, clean);
          const list = ((await readJson(file)) || []).filter((e) => String(e && e.name).toLowerCase() !== clean.toLowerCase());
          list.push({ uuid: who.uuid, name: who.name, created: new Date().toISOString().replace('T', ' ').replace(/\..*$/, ' +0000'), source: 'Bloque', expires: 'forever', reason: reason || 'Baneado por un rato' });
          await writeJson(file, list);
        }
        return store.setFlags(id, (m) => ({ moderation: moderation.tempBan(m, clean, minutes, by, reason) }));
      });
    });
    handle('mod:unban', async (id, name) => {
      const clean = moderation.cleanName(name);
      const by = await me();
      return mutate(id, async () => {
        if (isRunning(id)) runner.sendCommand(`pardon ${clean}`, { echo: false });
        else await moderation.pardonInFile(store.dir(id), [clean]);
        return store.setFlags(id, (m) => ({ moderation: moderation.unban(m, clean, by) }));
      });
    });
    handle('mod:log', async (id) => moderation.state(await store.get(id)).log);

    // Filtro del chat (el botón).
    handle('chatfilter:set', async (id, cfg) => {
      const meta = await store.get(id);
      const words = (list) => (Array.isArray(list) ? list : String(list || '').split(/[\n,]+/)).map((w) => String(w).trim()).filter(Boolean).slice(0, 300);
      const next = {
        on: cfg.on !== undefined ? Boolean(cfg.on) : Boolean(meta.chatFilter && meta.chatFilter.on),
        extra: cfg.extra !== undefined ? words(cfg.extra) : (meta.chatFilter && meta.chatFilter.extra) || [],
        allow: cfg.allow !== undefined ? words(cfg.allow) : (meta.chatFilter && meta.chatFilter.allow) || [],
        action: ['avisar', 'echar', 'nada'].includes(cfg.action) ? cfg.action : (meta.chatFilter && meta.chatFilter.action) || 'avisar',
      };
      const updated = await mutate(id, () => store.setFlags(id, { chatFilter: next }));
      const result = await moderation.syncPlugin(store.dir(id), updated, ctx.binDir).catch(() => ({ installed: false }));
      return { filter: next, plugin: moderation.pluginSupported(updated), needsRestart: Boolean(result.installed && isRunning(id)) };
    });

    // Bienvenida y reglas.
    handle('welcome:set', async (id, w) =>
      mutate(id, async () => {
        const meta = await store.get(id);
        return store.setFlags(id, {
          welcome: { ...(meta.welcome || {}), on: Boolean(w.on), message: String(w.message || '').slice(0, 200), rules: String(w.rules || '').slice(0, 1500), rulesOnce: w.rulesOnce !== false },
        });
      }),
    );

    // Modo fiesta.
    handle('party:events', () => PARTY_EVENTS);
    handle('party:start', (id, kind, opts) => party.start(id, kind, opts));
    handle('party:stop', () => party.stop());
    handle('party:state', () => party.state());

    // Discord (bot) y celular (ntfy).
    handle('discord:botGet', async (id) => {
      const meta = await store.get(id);
      const config = await botConfig(meta).catch(() => null);
      const bot = bots.get(id);
      return { configured: Boolean(config && config.token), channelId: config ? config.channelId : '', shared: Boolean(meta.shared && fs.existsSync(path.join(meta.shared.folder, 'discord-bot.json'))), status: bot ? bot.status : 'off', error: bot ? bot.error : null, appId: bot ? bot.appId : null };
    });
    handle('discord:botSet', async (id, { token, channelId, share }) => {
      const meta = await store.get(id);
      // token vacío: sacar el bot. Sin token: se cambian los demás datos y queda el de antes.
      if (token === '') {
        await fs.promises.rm(botFile(id), { force: true });
        if (meta.shared) await fs.promises.rm(path.join(meta.shared.folder, 'discord-bot.json'), { force: true });
        await refreshBot(meta);
        return { configured: false };
      }
      const before = await botConfig(meta);
      if (!token && !(before && before.token)) throw new Error('Pegá el token del bot.');
      const config = { token: String(token || before.token).trim(), channelId: String(channelId || '').replace(/\D/g, '') };
      if (!/^[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}$/.test(config.token)) throw new Error('Ese no parece el token de un bot. Copialo de discord.com/developers → tu app → Bot → Reset Token.');
      if (!config.channelId) throw new Error('Falta el ID del canal (clic derecho en el canal → Copiar ID; hay que activar el modo desarrollador en Discord).');
      // Se prueba antes de guardar.
      const probe = new DiscordBot({ ...config, handlers: {} });
      await probe.rest('GET', `/channels/${config.channelId}`).catch((err) => {
        throw new Error(err.status === 401 ? 'El token no es válido.' : 'El bot no ve ese canal: invitalo a tu servidor de Discord primero.');
      });
      await writeJson(botFile(id), config).catch(async () => {
        await fs.promises.mkdir(path.dirname(botFile(id)), { recursive: true });
        await writeJson(botFile(id), config);
      });
      if (meta.shared && share) await writeJson(path.join(meta.shared.folder, 'discord-bot.json'), config);
      await refreshBot(meta, { force: true });
      const app = await probe.rest('GET', '/oauth2/applications/@me').catch(() => null);
      return { configured: true, invite: app ? DiscordBot.inviteUrl(app.id) : null };
    });
    handle('discord:invite', async (id) => {
      const meta = await store.get(id);
      const config = await botConfig(meta);
      if (!config) throw new Error('Primero guardá el token del bot.');
      const app = await new DiscordBot({ ...config, handlers: {} }).rest('GET', '/oauth2/applications/@me');
      await shell.openExternal(DiscordBot.inviteUrl(app.id));
    });
    handle('ntfy:setup', async (id, off) => {
      const meta = await store.get(id);
      const topic = off ? '' : meta.ntfyTopic || ntfy.newTopic();
      const updated = await mutate(id, () => store.setFlags(id, { ntfyTopic: topic }));
      await refreshControl(updated);
      if (topic) await ntfy.publish(topic, { title: `Bloque: ${meta.name}`, message: 'Listo: vas a recibir acá los avisos del server.', tags: ['wave'] });
      return { topic };
    });
    handle('ntfy:test', async (id) => {
      const meta = await store.get(id);
      if (!meta.ntfyTopic) throw new Error('Primero activá los avisos al celular.');
      await ntfy.publish(meta.ntfyTopic, { title: 'Prueba de Bloque', message: `Si ves esto, los avisos de ${meta.name} funcionan.`, tags: ['white_check_mark'] });
    });
    handle('remote:refresh', () => manageRemote());

    // Perfiles de mods.
    handle('mods:all', async (id) => {
      const meta = await store.get(id);
      if (!supportsAddons(meta)) return { active: [], disabled: [], profiles: {}, current: null };
      const dir = store.dir(id);
      return { active: await listInstalled(dir, meta), disabled: await listDisabled(dir, meta), profiles: meta.modProfiles || {}, current: meta.activeModProfile || null };
    });
    handle('mods:setEnabled', async (id, file, on) => {
      requireStopped(id, on ? 'activar mods' : 'desactivar mods');
      return mutate(id, async () => {
        const meta = await store.get(id);
        await setEnabled(store.dir(id), meta, file, on);
        return store.setFlags(id, { activeModProfile: null });
      });
    });
    handle('mods:saveProfile', async (id, name) => {
      const clean = String(name || '').trim().slice(0, 30);
      if (!clean) throw new Error('Ponele un nombre al perfil.');
      return mutate(id, async () => {
        const meta = await store.get(id);
        const files = (await listInstalled(store.dir(id), meta)).map((m) => m.file);
        return store.setFlags(id, { modProfiles: { ...(meta.modProfiles || {}), [clean]: files }, activeModProfile: clean });
      });
    });
    handle('mods:applyProfile', async (id, name) => {
      requireStopped(id, 'cambiar de perfil de mods');
      return mutate(id, async () => {
        const meta = await store.get(id);
        const files = (meta.modProfiles || {})[name];
        if (!files) throw new Error('Ese perfil no existe.');
        await applyEnabledSet(store.dir(id), meta, files);
        return store.setFlags(id, { activeModProfile: name });
      });
    });
    handle('mods:deleteProfile', async (id, name) =>
      mutate(id, async () => {
        const meta = await store.get(id);
        const profiles = { ...(meta.modProfiles || {}) };
        delete profiles[name];
        return store.setFlags(id, { modProfiles: profiles, activeModProfile: meta.activeModProfile === name ? null : meta.activeModProfile });
      }),
    );
    handle('mods:check', async (id) => {
      const meta = await store.get(id);
      return modcheck.check(store.dir(id), meta);
    });
    handle('mods:fix', async (id, fix) => {
      if (!fix || fix.kind !== 'disable') return null;
      requireStopped(id, 'desactivar mods');
      return mutate(id, async () => setEnabled(store.dir(id), await store.get(id), fix.file, false));
    });
    handle('client:extras', async (id) => {
      const meta = await store.get(id);
      const group = meta.shared ? await readGroupExtras(meta.shared.folder) : null;
      const companions = await companionList(store.dir(id), meta).catch(() => []);
      return { supported: extrasSupported(meta), shaders: SHADERS, companions, group, shared: Boolean(meta.shared) };
    });

    // Versiones nuevas de Minecraft.
    handle('mc:update', () => mcUpdate);
    handle('mc:check', async () => {
      lastMcCheck = Date.now();
      await checkMinecraft(await store.list());
      return mcUpdate;
    });

    // Panel para el celular.
    const webState = () => ({ on: web.running, port: settings.get().webPort, pin: web.pin, lan: ctx.lanAddress(), error: web.error || null });
    handle('web:state', async () => ({ ...webState(), tailscale: await tailscale.status().catch(() => ({ installed: false })) }));
    handle('web:set', async (on) => {
      await settings.set({ webPanel: Boolean(on) });
      web.error = null;
      if (on) {
        await web.start(settings.get().webPort).catch((err) => {
          web.error = err.code === 'EADDRINUSE' ? `El puerto ${settings.get().webPort} está ocupado.` : err.message;
        });
      } else await web.stop();
      return webState();
    });
    handle('web:newPin', () => {
      web.newPin();
      return webState();
    });

    // Tailscale.
    handle('tailscale:status', () => tailscale.status());
    handle('tailscale:download', () => shell.openExternal(tailscale.DOWNLOAD));

    // Historial de salud.
    handle('health:days', (id) => health.days(id));

    // Pasar Bloque a otra compu.
    handle('app:export', async (opts) => {
      const result = await dialog.showSaveDialog(window(), { title: 'Guardar la configuración de Bloque', defaultPath: `Bloque-${new Date().toISOString().slice(0, 10)}.bloque`, filters: [{ name: 'Configuración de Bloque', extensions: ['bloque'] }] });
      if (result.canceled) return null;
      if (runner.proc && opts && opts.withWorlds) throw new Error('Apagá el server para exportar los mundos.');
      return { ...(await transfer.exportAll(dataDir, result.filePath, opts || {})), path: result.filePath };
    });
    handle('app:import', async (opts) => {
      if (runner.proc) throw new Error('Apagá el server antes de importar.');
      const result = await dialog.showOpenDialog(window(), { title: 'Elegí el archivo .bloque', properties: ['openFile'], filters: [{ name: 'Configuración de Bloque', extensions: ['bloque', 'zip'] }] });
      if (result.canceled) return null;
      const out = await transfer.importAll(dataDir, result.filePaths[0], opts || {});
      if (opts && opts.settings !== false) await settings.load();
      await tunnel.init().catch(() => {});
      // Los compartidos se vuelven a ubicar solos si la carpeta está en esta compu.
      for (const meta of await store.list()) {
        if (meta.shared && meta.shared.needsRelocate) await shared.relocate(meta.id).catch(() => {});
      }
      return out;
    });
    handle('shared:relocate', (id) => shared.relocate(id));
  }

  function busyNote(text) {
    ctx.send('install:progress', { step: 'note', text });
  }

  async function shutdown() {
    stopPhotos();
    for (const bot of bots.values()) bot.stop();
    for (const c of controls.values()) c.stop();
    await stopSleeper();
    await web.stop().catch(() => {});
    await pool.stopAll().catch(() => {});
    seedPreview.cancel();
  }

  async function startup() {
    photoTimer = setInterval(() => photoTick().catch(() => {}), 3000);
    if (settings.get().webPanel) {
      await web.start(settings.get().webPort).catch((err) => {
        web.error = err.message;
      });
    }
    setTimeout(() => manageRemote().catch(() => {}), 5000);
  }

  // Captura del mapa en cada backup (para la línea de tiempo) y copia a la nube.
  backups.onCreated = async (id, entry) => {
    try {
      const png = await maps.overview(id);
      if (png) {
        await fs.promises.mkdir(backups.thumbsDir(id), { recursive: true });
        await fs.promises.writeFile(path.join(backups.thumbsDir(id), path.basename(entry.file.replace(/^inc:/, '')).replace(/\.json$/, '.png')), png);
        ctx.send('backups:changed', { serverId: id, status: 'thumb' });
      }
    } catch {
      // Sin captura: el backup queda igual.
    }
    const meta = await store.get(id).catch(() => null);
    if (meta && meta.cloudBackup) {
      backups
        .mirror(meta)
        .then(() => ctx.send('backups:changed', { serverId: id, status: 'cloud' }))
        .catch((err) => ctx.send('backups:changed', { serverId: id, status: 'cloud-failed', error: err.message }));
    }
  };

  party.on('state', (state) => ctx.send('party:state', state));
  party.on('winners', async ({ id, kind, winners }) => {
    const meta = await store.get(id).catch(() => null);
    if (!meta) return;
    for (const name of winners) await grant(meta, name, 'fiestero').catch(() => {});
    activity.log(meta, 'party', { kind, winners: winners.join(', ') }).catch(() => {});
    botSay(meta, `🏆 ${PARTY_EVENTS[kind].label}: ganó ${winners.map(escapeMarkdown).join(', ')}.`);
  });

  return { register, tick, slowTick, startNetwork, stopNetwork, stopSleeper, manageSleeper, manageRemote, refreshBot, shutdown, startup };
};
