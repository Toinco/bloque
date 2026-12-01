const { EventEmitter } = require('events');
const { readSpawn } = require('./warmup');

// Modo fiesta: eventos de un clic para jugar entre todos. La app maneja el
// evento con comandos del juego (no hace falta instalar nada) y anuncia al
// ganador. Funciona desde la 1.13.
//
// - Carrera: aparece una torre de luz lejos del spawn; gana el primero que llega.
// - Escondidas: uno busca (queda ciego 30 segundos); quien recibe un golpe queda atrapado.
// - PvP por equipos: rojos contra azules, 10 minutos; gana el equipo con más bajas.

const EVENTS = {
  carrera: { label: 'Carrera', text: 'Aparece una torre de luz a unos 250 bloques. Gana el primero que llega.', minPlayers: 1 },
  escondidas: { label: 'Escondidas', text: 'Uno busca (queda ciego 30 segundos). El que recibe un golpe queda atrapado. 5 minutos.', minPlayers: 2 },
  pvp: { label: 'PvP por equipos', text: 'Rojos contra azules durante 10 minutos, con un kit para cada uno. Gana el equipo con más bajas.', minPlayers: 2 },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function json(text, color = 'gold', extra = {}) {
  return JSON.stringify({ text, color, ...extra });
}

class Party extends EventEmitter {
  constructor(runner, store) {
    super();
    this.runner = runner;
    this.store = store;
    this.current = null;
  }

  state() {
    return this.current ? { kind: this.current.kind, label: EVENTS[this.current.kind].label, status: this.current.status, text: this.current.text, startedAt: this.current.startedAt } : null;
  }

  update(patch) {
    Object.assign(this.current, patch);
    this.emit('state', this.state());
  }

  cmd(command) {
    if (this.runner.proc) this.runner.sendCommand(command, { echo: false });
  }

  // Desde la 1.21.11 las reglas cambiaron de nombre: se mandan las dos formas.
  rule(old, modern, value) {
    this.cmd(`gamerule ${old} ${value}`);
    this.cmd(`gamerule ${modern} ${value}`);
  }

  quiet(command, pattern) {
    return this.runner.quietCommand(command, pattern, { timeoutMs: 2000 });
  }

  supported(meta) {
    return !meta.releaseTime || Date.parse(meta.releaseTime) >= Date.parse('2017-12-01');
  }

  async start(id, kind, options = {}) {
    if (!EVENTS[kind]) throw new Error('Evento desconocido.');
    if (this.current) throw new Error('Ya hay un evento en marcha. Terminalo primero.');
    const state = this.runner.state();
    if (state.serverId !== id || state.status !== 'running') throw new Error('Prendé el server para arrancar un evento.');
    const meta = await this.store.get(id);
    if (!this.supported(meta)) throw new Error('El modo fiesta funciona desde Minecraft 1.13.');
    const players = state.players;
    if (players.length < EVENTS[kind].minPlayers) throw new Error(`Para ${EVENTS[kind].label} hacen falta al menos ${EVENTS[kind].minPlayers} jugadores conectados.`);
    this.current = { kind, id, status: 'starting', text: 'Preparando…', startedAt: new Date().toISOString(), cancelled: false, meta };
    this.emit('state', this.state());
    const runner = { carrera: () => this.race(options), escondidas: () => this.hide(), pvp: () => this.pvp() }[kind];
    runner()
      .catch((err) => {
        this.cmd(`tellraw @a ${json(`El evento se cortó: ${err.message}`, 'red')}`);
      })
      .finally(() => {
        const done = this.current;
        this.current = null;
        this.emit('state', null);
        if (done && done.winners) this.emit('winners', { id: done.id, kind: done.kind, winners: done.winners });
      });
    return this.state();
  }

  stop() {
    if (this.current) this.current.cancelled = true;
  }

  get cancelled() {
    return !this.current || this.current.cancelled || !this.runner.proc;
  }

  async countdown(seconds = 3) {
    for (let i = seconds; i > 0; i--) {
      this.cmd(`title @a title ${json(String(i), 'yellow', { bold: true })}`);
      await sleep(1000);
    }
    this.cmd(`title @a title ${json('¡YA!', 'green', { bold: true })}`);
  }

  // ---------- Carrera ----------

  async race({ distance = 250 } = {}) {
    const worldDir = await this.store.worldDir(this.current.id);
    const spawn = await readSpawn(worldDir);
    const angle = Math.random() * Math.PI * 2;
    const d = Math.max(80, Math.min(1000, Number(distance) || 250));
    const x = Math.round(spawn.x + Math.cos(angle) * d);
    const z = Math.round(spawn.z + Math.sin(angle) * d);
    this.cmd('kill @e[tag=bloque_meta]');
    this.cmd(`summon minecraft:armor_stand ${x} 200 ${z} {Tags:["bloque_meta"],Invisible:1b,Marker:1b,NoGravity:1b}`);
    await sleep(500);
    // spreadplayers deja la marca parada sobre el terreno.
    this.cmd(`spreadplayers ${x} ${z} 0 1 false @e[tag=bloque_meta]`);
    await sleep(500);
    this.cmd('execute at @e[tag=bloque_meta,limit=1] run fill ~ ~ ~ ~ ~14 ~ minecraft:glowstone');
    this.cmd(`spreadplayers ${Math.round(spawn.x)} ${Math.round(spawn.z)} 3 8 false @a`);
    this.cmd(`tellraw @a ${json(`🏁 Carrera: el primero que llegue a la torre de luz en X ${x}, Z ${z} gana.`)}`);
    this.update({ status: 'running', text: `Meta en X ${x}, Z ${z}` });
    await this.countdown();
    const started = Date.now();
    let winner = null;
    let lastHint = 0;
    while (!this.cancelled && Date.now() - started < 10 * 60 * 1000) {
      await sleep(1000);
      const lines = await this.quiet('execute at @e[tag=bloque_meta,limit=1] run tag @a[distance=..5,limit=1,sort=nearest] add bloque_ganador', /Added tag|No entity|not found|Nothing changed/i);
      const m = lines[0] && /Added tag '?bloque_ganador'? to (\S+)/i.exec(lines[0]);
      if (m) {
        winner = m[1].replace(/[^\w.]/g, '');
        break;
      }
      if (Date.now() - lastHint > 15000) {
        lastHint = Date.now();
        this.cmd(`title @a actionbar ${json(`Meta: X ${x}, Z ${z}`, 'yellow')}`);
      }
    }
    this.cmd('execute at @e[tag=bloque_meta,limit=1] run fill ~ ~ ~ ~ ~14 ~ minecraft:air replace minecraft:glowstone');
    this.cmd('kill @e[tag=bloque_meta]');
    this.cmd('tag @a remove bloque_ganador');
    if (winner) {
      this.cmd(`title @a title ${json(`¡Ganó ${winner}!`, 'gold', { bold: true })}`);
      this.cmd(`tellraw @a ${json(`🏆 ${winner} ganó la carrera.`)}`);
      this.current.winners = [winner];
    } else if (!this.cancelled) {
      this.cmd(`tellraw @a ${json('Se terminó el tiempo: nadie llegó a la meta.', 'gray')}`);
    }
  }

  // ---------- Escondidas ----------

  async hide() {
    const players = this.runner.state().players;
    this.cmd('tag @a remove bloque_busca');
    this.cmd('tag @a remove bloque_atrapado');
    const lines = await this.quiet('tag @r add bloque_busca', /Added tag|No entity/i);
    const m = lines[0] && /to (\S+)/i.exec(lines[0]);
    const seeker = m ? m[1].replace(/[^\w.]/g, '') : players[0];
    this.cmd('scoreboard objectives remove bloque_golpe');
    this.cmd('scoreboard objectives add bloque_golpe minecraft.custom:minecraft.damage_taken');
    this.rule('fallDamage', 'fall_damage', false);
    this.cmd(`effect give ${seeker} minecraft:blindness 30 1 true`);
    this.cmd(`effect give ${seeker} minecraft:slowness 30 255 true`);
    this.cmd(`tellraw @a ${json(`🙈 Escondidas: busca ${seeker}. Los demás tienen 30 segundos para esconderse.`)}`);
    this.cmd(`title @a[tag=!bloque_busca] title ${json('¡Escondete!', 'green')}`);
    this.cmd(`title ${seeker} title ${json('Contá hasta 30…', 'red')}`);
    this.update({ status: 'running', text: `Busca ${seeker}` });
    for (let i = 0; i < 30 && !this.cancelled; i++) await sleep(1000);
    if (this.cancelled) return this.hideCleanup();
    this.cmd('scoreboard players reset * bloque_golpe');
    this.cmd(`title @a title ${json(`¡${seeker} sale a buscar!`, 'red')}`);
    const hiders = players.length - 1;
    const caught = [];
    const started = Date.now();
    while (!this.cancelled && Date.now() - started < 5 * 60 * 1000 && caught.length < hiders) {
      await sleep(1000);
      const out = await this.quiet('execute as @a[tag=!bloque_busca,tag=!bloque_atrapado,scores={bloque_golpe=1..},limit=1] run tag @s add bloque_atrapado', /Added tag|No entity|not found/i);
      const hit = out[0] && /to (\S+)/i.exec(out[0]);
      if (hit) {
        const name = hit[1].replace(/[^\w.]/g, '');
        caught.push(name);
        this.cmd(`gamemode spectator ${name}`);
        this.cmd(`tellraw @a ${json(`👀 ${seeker} atrapó a ${name} (${caught.length}/${hiders}).`)}`);
        this.update({ text: `Busca ${seeker} · atrapados ${caught.length}/${hiders}` });
      }
    }
    if (!this.cancelled) {
      if (caught.length >= hiders) {
        this.cmd(`title @a title ${json(`¡Ganó ${seeker}!`, 'gold', { bold: true })}`);
        this.current.winners = [seeker];
      } else {
        const free = players.filter((p) => p !== seeker && !caught.includes(p));
        this.cmd(`title @a title ${json('¡Ganaron los escondidos!', 'gold', { bold: true })}`);
        this.cmd(`tellraw @a ${json(`🏆 No los encontró: ${free.join(', ')}.`)}`);
        this.current.winners = free;
      }
    }
    return this.hideCleanup();
  }

  hideCleanup() {
    this.cmd('gamemode survival @a[tag=bloque_atrapado]');
    this.cmd('tag @a remove bloque_atrapado');
    this.cmd('tag @a remove bloque_busca');
    this.cmd('effect clear @a minecraft:blindness');
    this.cmd('effect clear @a minecraft:slowness');
    this.cmd('scoreboard objectives remove bloque_golpe');
    this.rule('fallDamage', 'fall_damage', true);
  }

  // ---------- PvP por equipos ----------

  async pvp() {
    const players = [...this.runner.state().players].sort(() => Math.random() - 0.5);
    const red = players.slice(0, Math.ceil(players.length / 2));
    const blue = players.slice(Math.ceil(players.length / 2));
    const keepInventory = Boolean(this.current.meta.gamerules && this.current.meta.gamerules.keepInventory);
    for (const [team, color] of [['bloque_rojo', 'red'], ['bloque_azul', 'blue']]) {
      this.cmd(`team remove ${team}`);
      this.cmd(`team add ${team}`);
      this.cmd(`team modify ${team} color ${color}`);
      this.cmd(`team modify ${team} friendlyFire false`);
    }
    for (const p of red) this.cmd(`team join bloque_rojo ${p}`);
    for (const p of blue) this.cmd(`team join bloque_azul ${p}`);
    this.cmd('scoreboard objectives remove bloque_kills');
    this.cmd(`scoreboard objectives add bloque_kills playerKillCount ${json('Bajas', 'yellow')}`);
    this.cmd('scoreboard objectives setdisplay sidebar bloque_kills');
    this.rule('keepInventory', 'keep_inventory', true);
    for (const item of ['iron_sword', 'bow', 'arrow 32', 'shield', 'cooked_beef 16', 'iron_chestplate', 'iron_helmet']) this.cmd(`give @a minecraft:${item}`);
    this.cmd(`tellraw @a ${json(`⚔ PvP por equipos: rojos (${red.join(', ')}) contra azules (${blue.join(', ')}). 10 minutos. ¡Ponete la armadura!`)}`);
    this.update({ status: 'running', text: 'Rojos contra azules' });
    await this.countdown(5);
    const started = Date.now();
    const total = 10 * 60 * 1000;
    let lastNote = Date.now();
    while (!this.cancelled && Date.now() - started < total) {
      await sleep(1000);
      if (Date.now() - lastNote > 60000) {
        lastNote = Date.now();
        const left = Math.ceil((total - (Date.now() - started)) / 60000);
        this.cmd(`title @a actionbar ${json(`Quedan ${left} min`, 'yellow')}`);
        this.update({ text: `Rojos contra azules · quedan ${left} min` });
      }
    }
    if (!this.cancelled) {
      const score = async (names) => {
        let sum = 0;
        for (const n of names) {
          const lines = await this.quiet(`scoreboard players get ${n} bloque_kills`, /has \d+|Can't get value|No score|tiene/i);
          const m = lines[0] && /has (\d+)/i.exec(lines[0]);
          if (m) sum += Number(m[1]);
        }
        return sum;
      };
      const r = await score(red);
      const b = await score(blue);
      const text = r === b ? `¡Empate ${r} a ${b}!` : r > b ? `¡Ganaron los rojos ${r} a ${b}!` : `¡Ganaron los azules ${b} a ${r}!`;
      this.cmd(`title @a title ${json(text, 'gold', { bold: true })}`);
      this.cmd(`tellraw @a ${json(`🏆 ${text}`)}`);
      if (r !== b) this.current.winners = r > b ? red : blue;
    }
    this.cmd('team remove bloque_rojo');
    this.cmd('team remove bloque_azul');
    this.cmd('scoreboard objectives remove bloque_kills');
    this.rule('keepInventory', 'keep_inventory', keepInventory);
  }
}

module.exports = { Party, EVENTS };
