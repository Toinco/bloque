const fs = require('fs');
const path = require('path');
const { isProxy } = require('./core/versions');
const { worldFolders } = require('./core/backups');
const { playerStats } = require('./core/stats');
const javatune = require('./core/javatune');
const warmup = require('./core/warmup');
const { Maps } = require('./core/maps');
const datapack = require('./core/datapack');
const { SeedPreview } = require('./core/seeds');
const { ChatFilter } = require('./core/chatfilter');
const texturepacks = require('./core/texturepacks');
const { resourcePackInfo } = require('./core/addons');
const moderation = require('./core/moderation');
const { escapeMarkdown } = require('./core/discordbot');
const ntfy = require('./core/ntfy');
const { Community } = require('./core/community');
const { Party } = require('./core/party');
const network = require('./core/network');
const { publishClientMods } = require('./core/client');
const { HealthLog } = require('./core/healthlog');
const { WebPanel } = require('./core/web');

// Funciones nuevas de Bloque 0.4, separadas de main.js: ganchos para cada
// momento del server (antes de prender, al quedar listo, al apagarse, cuando
// entra alguien…), tareas periódicas y los canales que usa la ventana.
//
// ctx trae lo que ya existe en main.js: store, runner, tunnel, players,
// backups, shared, settings, activity, monitor, worlds, más funciones de ayuda
// (send, notify, mutate, isRunning, requireStopped, startServer, stopServer,
// sayToAll, discord, sharedStatuses, chats, pushChat, myShortName, binDir…).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (name) => String(name || '').replace(/\s*\(.*\)\s*$/, '');

function createFeatures(ctx) {
  const { store, runner, tunnel, backups, shared, settings, activity, monitor, worlds } = ctx;
  const dataDir = store.dataDir;
  const maps = new Maps(store);
  const health = new HealthLog(dataDir);
  const community = new Community({ store, dataDir, machine: () => shared.me() });
  const party = new Party(runner, store);
  const pool = new network.BackendPool(store);
  const seedPreview = new SeedPreview(dataDir);
  const web = new WebPanel(webApi());
  const bots = new Map(); // id → DiscordBot
  const controls = new Map(); // id → NtfyControl
  let session = null; // { id, javaKey, acc, startedAt, slowSince, suggested }
  let lastServerId = null;
  const lastFilterLog = new Map();

  const meOrNull = () => shared.me().catch(() => null);

  // ---------- Ayudas ----------

  async function machineIsLeader(meta) {
    // Quien publica en Discord o el celular por el grupo: la compu que tiene el
    // server prendido o, si está apagado, la de id más chico entre las abiertas.
    const me = await shared.me();
    if (ctx.isRunning(meta.id)) return true;
    const status = ctx.sharedStatuses()[meta.id];
    if (status && status.host) return status.hostIsMe;
    if (!meta.shared) return true;
    const online = (await community.computers(meta).catch(() => [])).filter((c) => c.online);
    if (!online.length) return true;
    return online.map((c) => c.id).sort()[0] === me.id;
  }

  function released(meta, date) {
    return !meta.releaseTime || Date.parse(meta.releaseTime) >= Date.parse(date);
  }

  function tellraw(meta, target, parts) {
    if (!runner.proc) return;
    if (!released(meta, '2014-09-02')) {
      runner.sendCommand(`tell ${target} ${parts.map((p) => p.text).join('')}`, { echo: false });
      return;
    }
    runner.sendCommand(`tellraw ${target} ${JSON.stringify(parts)}`, { echo: false });
  }

  function phone(meta, title, message, tags = []) {
    if (meta && meta.ntfyTopic) machineIsLeader(meta).then((lead) => lead && ntfy.publish(meta.ntfyTopic, { title, message, tags })).catch(() => {});
  }

  function botSay(meta, text) {
    const bot = bots.get(meta.id);
    if (bot) bot.say(text);
  }

  async function grant(meta, name, key) {
    if (!runner.proc || !datapack.supported(meta)) return;
    const lower = name.toLowerCase();
    if (((meta.achievementsGranted || {})[key] || []).includes(lower)) return;
    runner.sendCommand(`advancement grant ${name} only bloque:grupo/${key}`, { echo: false });
    const saved = await store.setFlags(meta.id, (m) => {
      const granted = { ...(m.achievementsGranted || {}) };
      granted[key] = [...new Set([...(granted[key] || []), lower])];
      return { achievementsGranted: granted };
    });
    meta.achievementsGranted = saved.achievementsGranted;
  }

  async function checkStatAchievements(meta) {
    if (!runner.proc || !datapack.supported(meta)) return;
    const online = new Set(runner.state().players.map((n) => n.toLowerCase()));
    const stats = await playerStats(store, meta.id).catch(() => []);
    for (const p of stats) {
      if (!online.has(String(p.name).toLowerCase())) continue;
      if (p.hours >= 10) await grant(meta, p.name, 'diez_horas');
      if (p.hours >= 100) await grant(meta, p.name, 'cien_horas');
      if (p.km >= 100) await grant(meta, p.name, 'caminante');
    }
  }

  // ---------- Antes de prender ----------

  // El server se cierra solo si cree que estuvo "trabado" un minuto, y eso es lo
  // que ve cuando la compu vuelve del reposo. Se le da más margen. Además, Paper
  // intenta reiniciarse con un start.sh que no existe: de eso se ocupa Bloque.
  async function relaxWatchdog(dir, meta, props) {
    if (props['max-tick-time'] === '60000') await store.setProps(meta.id, { 'max-tick-time': 300000 });
    const file = path.join(dir, 'spigot.yml');
    const text = await fs.promises.readFile(file, 'utf8').catch(() => null);
    if (text === null) return;
    const next = text.replace(/^(\s+timeout-time:) 60\s*$/m, '$1 300').replace(/^(\s+restart-on-crash:) true\s*$/m, '$1 false');
    if (next !== text) await fs.promises.writeFile(file, next);
  }

  async function beforeStart(meta) {
    lastServerId = meta.id;
    await ipc.stopSleeper();
    const notes = [];
    if (isProxy(meta)) {
      await ipc.startNetwork(meta);
      return { trial: null, notes: [`Red: ${pool.state().length} servers prendidos detrás de Velocity.`] };
    }
    const dir = store.dir(meta.id);
    // El puerto es de cada compu: el que viaja en un compartido puede ser otro.
    const props = await store.properties(meta.id);
    if (props['server-port'] !== String(meta.port)) await store.setProps(meta.id, { 'server-port': meta.port });
    await relaxWatchdog(dir, meta, props).catch(() => {});
    // Datapack propio (zonas y logros) y plugin del chat. Se relee el server
    // por si recién se marcó que el datapack no anda (reinicio tras una caída).
    const fresh = await store.get(meta.id).catch(() => meta);
    if (datapack.supported(fresh) && (await worldFolders(dir).catch(() => [])).length) {
      await datapack.write(await store.worldDir(meta.id), fresh).catch(() => {});
    } else if (datapack.supported(fresh)) {
      // Mundo nuevo: el datapack se pone apenas se genera, al quedar listo.
      meta.writeDatapackOnReady = true;
    }
    await moderation.syncPlugin(dir, meta, ctx.binDir).catch(() => {});
    await texturepacks.beforeStart(store, meta, { binDir: ctx.binDir, lookup: (project) => resourcePackInfo(meta, project) }).catch((err) => {
      notes.push(`No pude preparar las texturas del server: ${err.message}`);
    });
    // Lista de jugadores y admins con el número correcto para el modo del server.
    await ctx.players.fixUuids(meta.id).catch(() => {});
    if (meta.preload !== false) {
      const w = await warmup.warm(dir, await store.worldName(meta.id)).catch(() => null);
      if (w && w.bytes) notes.push(`Precargué ${Math.round(w.bytes / 1024 / 1024)} MB del mundo (cerca del spawn${w.players ? ` y de ${w.players} jugador${w.players === 1 ? '' : 'es'}` : ''}).`);
    }
    const trial = javatune.trialFor(meta);
    if (trial && !trial.normal) notes.push(`Prueba de Java: esta vez con ${trial.label}. Bloque mide cómo anda y después elige la mejor.`);
    session = { id: meta.id, javaKey: trial ? trial.key : null, acc: { samples: 0, msptSum: 0, msptN: 0, tpsSum: 0, tpsN: 0, players: 0 }, startedAt: Date.now(), slowSince: null, suggested: false };
    return { trial: trial && !trial.normal ? trial : null, notes };
  }

  function afterStart(notes) {
    for (const note of notes || []) runner.pushLine(note, 'info');
  }

  // ---------- Al quedar listo ----------

  async function onReady(id) {
    const meta = await store.get(id).catch(() => null);
    if (!meta || isProxy(meta)) return;
    if (meta.writeDatapackOnReady || datapack.supported(meta)) {
      const wrote = await datapack.write(await store.worldDir(id), meta).catch(() => false);
      if (wrote) {
        runner.sendCommand('reload', { echo: false });
        runner.sendCommand('datapack enable "file/bloque"', { echo: false });
      }
    }
    // Cambios del mapa hechos con el server apagado.
    if (meta.pendingWorld) {
      const p = meta.pendingWorld;
      if (p.spawn) runner.sendCommand(`setworldspawn ${p.spawn.x} ${p.spawn.y || 80} ${p.spawn.z}`, { echo: false });
      if (p.border === 'off') runner.sendCommand('worldborder set 59999968', { echo: false });
      else if (p.border) {
        runner.sendCommand(`worldborder center ${p.border.x} ${p.border.z}`, { echo: false });
        runner.sendCommand(`worldborder set ${p.border.size}`, { echo: false });
      }
      await store.setFlags(id, { pendingWorld: null });
    }
    phone(meta, `${meta.name} está prendido`, tunnel.state().address ? `Entrá con ${tunnel.state().address}` : 'Ya se puede entrar.', ['green_circle']);
    ipc.refreshBot(meta).catch(() => {});
    if (meta.shared) publishClientMods(meta.shared.folder, store.dir(id), meta).catch(() => {});
  }

  // ---------- Al apagarse ----------

  async function onEnded(id, status) {
    // Si enseguida se prende otro, no se toca lo que mide ese.
    const ended = session;
    const meta = await store.get(id).catch(() => null);
    await health.flush(id).catch(() => {});
    if (status === 'crashed') health.event(id, 'crash');
    else health.event(id, 'stop');
    // Si el datapack de Bloque no deja arrancar el mundo, se saca para que el
    // server vuelva a prender (sin zonas ni logros del grupo en esta versión).
    if (meta && status === 'crashed' && datapack.brokeStartup(runner.lines)) {
      await datapack.remove(await store.worldDir(id)).catch(() => {});
      await store.setFlags(id, { datapackOff: { mcVersion: meta.mcVersion, revision: datapack.REVISION } }).catch(() => {});
      runner.pushLine('Bloque sacó su datapack (zonas y logros del grupo) porque no anda con esta versión de Minecraft. Prendé el server de nuevo y va a arrancar.', 'info');
    }
    party.stop();
    if (meta && isProxy(meta)) await ipc.stopNetwork(meta).catch(() => {});
    if (meta && ended && ended.id === id && ended.javaKey) {
      const crashedEarly = status === 'crashed' && Date.now() - ended.startedAt < 3 * 60 * 1000;
      let tune = javatune.record(meta, ended.javaKey, ended.acc, { crashedEarly });
      const result = javatune.evaluate(meta, tune);
      tune = result.tune;
      await store.setFlags(id, { javaTune: tune, ...(result.done ? { javaOverride: result.override } : {}) });
      if (result.done) {
        const text = result.override ? `Me quedé con ${result.winner.label}: cada tick tarda ${Math.round(result.gain * 100)}% menos que con la normal.` : 'La configuración normal de Java fue la mejor: la dejo como está.';
        ctx.notify('Prueba de Java terminada', `${meta.name}: ${text}`);
        activity.log(meta, 'java-tune', { text }).catch(() => {});
      }
    }
    if (meta) phone(meta, `${meta.name} se apagó`, status === 'crashed' ? 'Se cerró con un error.' : 'Ya no está prendido.', [status === 'crashed' ? 'red_circle' : 'black_circle']);
    if (session === ended) session = null;
    if (meta && meta.shared) publishClientMods(meta.shared.folder, store.dir(id), meta).catch(() => {});
    setTimeout(() => ipc.manageSleeper().catch(() => {}), 4000);
    setTimeout(() => ipc.manageRemote().catch(() => {}), 4000);
  }

  // ---------- Jugadores y chat ----------

  async function onJoin(meta, name) {
    phone(meta, `${name} entró a ${meta.name}`, '', ['video_game']);
    botSay(meta, `➕ **${escapeMarkdown(name)}** entró al server.`);
    // Bienvenida y reglas.
    const w = meta.welcome;
    if (w && w.on) {
      await sleep(2500);
      const seen = new Set((w.seen || []).map((n) => n.toLowerCase()));
      const first = !seen.has(name.toLowerCase());
      if (w.message) tellraw(meta, name, [{ text: w.message.replace(/\{jugador\}/gi, name), color: 'gold' }]);
      if (w.rules && (first || !w.rulesOnce)) {
        tellraw(meta, name, [{ text: 'Reglas del server:', color: 'yellow', bold: true }]);
        for (const line of String(w.rules).split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 12)) tellraw(meta, name, [{ text: `• ${line}`, color: 'white' }]);
      }
      if (first) {
        await store.setFlags(meta.id, (m) => ({ welcome: { ...(m.welcome || w), seen: [...new Set([...((m.welcome || w).seen || []), name])].slice(-500) } }));
      }
    }
    // Logros del grupo: los primeros tres en entrar son "fundadores".
    if (datapack.supported(meta)) {
      await sleep(1500);
      const fresh = await store.get(meta.id).catch(() => meta);
      const founders = (fresh.achievementsGranted && fresh.achievementsGranted.fundador) || [];
      if (founders.length < 3) await grant(fresh, name, 'fundador');
      await checkStatAchievements(fresh);
    }
  }

  function onLeave(meta, name) {
    botSay(meta, `➖ **${escapeMarkdown(name)}** salió del server.`);
  }

  // Mensaje de chat de un jugador (ya mostrado en el juego).
  async function onChat(meta, message) {
    if (!message.name) return;
    const filter = new ChatFilter(meta);
    const result = filter.apply(message.text);
    botSay(meta, `**${escapeMarkdown(message.name)}**: ${escapeMarkdown(result.text)}`);
    if (!result.changed) return;
    // Con el plugin, el mensaje ya llegó tapado. Sin plugin, se avisa o se echa.
    if (moderation.pluginSupported(meta) && moderation.pluginPresent(store.dir(meta.id))) return;
    const action = (meta.chatFilter && meta.chatFilter.action) || 'avisar';
    if (action === 'avisar') for (const c of moderation.warnCommands(meta, message.name, 'en este server no se usan esas palabras.')) runner.sendCommand(c, { echo: false });
    if (action === 'echar') runner.sendCommand(`kick ${message.name} No se permiten esas palabras en este server.`, { echo: false });
    const me = await meOrNull();
    await store.setFlags(meta.id, (m) => ({ moderation: moderation.withLog(m, { type: action === 'echar' ? 'filter-kick' : 'filter-warn', player: message.name, text: message.text.slice(0, 200), by: me ? short(me.name) : 'Bloque' }) }));
  }

  // Líneas de la consola: el plugin avisa lo que tapó.
  async function onLine(line) {
    const m = /\[BloqueChat\] filtrado (\S+): (.*)$/.exec(line.text);
    if (!m) return;
    const { serverId } = runner.state();
    const meta = await store.get(serverId).catch(() => null);
    if (!meta) return;
    const key = `${m[1]}:${m[2]}`;
    if (lastFilterLog.get(serverId) === key) return;
    lastFilterLog.set(serverId, key);
    await store.setFlags(serverId, (now) => ({ moderation: moderation.withLog(now, { type: 'filter', player: m[1], text: m[2].slice(0, 200), by: 'Filtro' }) }));
  }

  function onSample(sample) {
    const { serverId } = runner.state();
    if (!serverId) return;
    health.add(serverId, sample);
    if (session && session.id === serverId) {
      const a = session.acc;
      a.samples++;
      a.players += sample.players || 0;
      if (sample.mspt !== null && sample.mspt !== undefined) {
        a.msptSum += sample.mspt;
        a.msptN++;
      }
      if (sample.tps !== null && sample.tps !== undefined) {
        a.tpsSum += sample.tps;
        a.tpsN++;
      }
      // Si el server anda lento hace rato y es compartido, se sugiere pasarlo a otra compu.
      if (sample.tps !== null && sample.tps < 15) session.slowSince = session.slowSince || Date.now();
      else if (sample.tps !== null) session.slowSince = null;
      if (session.slowSince && !session.suggested && Date.now() - session.slowSince > 5 * 60 * 1000) {
        session.suggested = true;
        ctx.send('handoff:suggest', { serverId });
      }
    }
  }

  // Texto que sale de la app o de Discord hacia el juego.
  function filterOut(meta, text) {
    return new ChatFilter(meta).apply(text).text;
  }

  // Segunda parte: canales de la ventana, tareas periódicas, red, server
  // dormido, Discord y el celular.
  const ipc = require('./features-ipc')({
    ctx,
    maps,
    health,
    community,
    party,
    pool,
    seedPreview,
    web,
    bots,
    controls,
    grant,
    phone,
    botSay,
    tellraw,
    filterOut,
    machineIsLeader,
    checkStatAchievements,
    lastServer: () => lastServerId,
  });

  return {
    ...ipc,
    maps,
    health,
    community,
    party,
    pool,
    web,
    beforeStart,
    afterStart,
    onReady,
    onEnded,
    onJoin,
    onLeave,
    onChat,
    onLine,
    onSample,
    filterOut,
    botSay,
  };

  function webApi() {
    return {
      status: async () => {
        const state = runner.state();
        const id = state.serverId || lastServerId || ((await store.list())[0] || {}).id;
        const meta = id ? await store.get(id).catch(() => null) : null;
        const elsewhere = meta && ctx.sharedStatuses()[meta.id] && ctx.sharedStatuses()[meta.id].host && !ctx.sharedStatuses()[meta.id].hostIsMe;
        return {
          name: meta ? meta.name : null,
          status: state.serverId === id ? state.status : elsewhere ? 'running' : 'stopped',
          players: state.serverId === id ? state.players : elsewhere ? ctx.sharedStatuses()[meta.id].players || [] : [],
          address: tunnel.state().address,
          canStart: Boolean(meta && meta.eulaAccepted && !elsewhere && !runner.proc),
        };
      },
      chat: async () => {
        const id = runner.state().serverId || lastServerId;
        return id ? ctx.chats.get(id) || [] : [];
      },
      say: async (text) => {
        const { serverId, status } = runner.state();
        if (!serverId || status !== 'running') throw new Error('El server tiene que estar prendido.');
        const meta = await store.get(serverId);
        const clean = filterOut(meta, String(text).replace(/[\r\n]+/g, ' ').trim().slice(0, 200));
        if (!clean) return;
        tellraw(meta, '@a', [{ text: '<Celular> ', color: 'aqua' }, { text: clean, color: 'white' }]);
        ctx.pushChat(serverId, { name: 'Celular', text: clean, at: new Date().toISOString(), fromApp: true });
      },
      start: async () => {
        const id = lastServerId || ((await store.list())[0] || {}).id;
        if (!id) throw new Error('No hay servers.');
        await ctx.startServer(id);
      },
      stop: async () => ctx.stopServer(),
    };
  }
}

module.exports = { createFeatures };
