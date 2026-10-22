const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { EventEmitter } = require('events');

const { isPaperLike } = require('./versions');

const execFileAsync = promisify(execFile);

const SAMPLE_MS = 5000;
const HISTORY = 120; // 10 minutos de muestras

// `tick query` (para medir el rendimiento en Vanilla y Fabric) existe desde la 1.20.3.
const TICK_QUERY_SINCE = Date.parse('2023-12-05T00:00:00Z');
// `execute if entity` (para contar entidades) existe desde la 1.13.
const EXECUTE_SINCE = Date.parse('2018-07-18T00:00:00Z');

const released = (meta) => (meta.releaseTime ? Date.parse(meta.releaseTime) : Infinity);

// Cómo se pregunta el rendimiento según el tipo de server. Devuelve TPS (ticks
// por segundo; 20 es perfecto) y, si se puede, MSPT (milisegundos que tarda
// cada tick; menos de 50 alcanza para 20 TPS, y cuanto menos, más margen).
function tpsProbe(meta) {
  if (isPaperLike(meta)) {
    return { command: 'tps', pattern: /TPS from last/i, lines: 1, parse: (lines) => ({ tps: firstNumberAfterColon(lines[0]), mspt: null }) };
  }
  if (meta.type === 'forge' || meta.type === 'neoforge') {
    return {
      command: `${meta.type} tps`,
      pattern: /Mean tick time/i,
      lines: 6,
      parse: (lines) => {
        const overall = lines.find((l) => /Overall/i.test(l)) || lines[lines.length - 1];
        const tps = overall && /Mean TPS: ([\d.]+)/i.exec(overall);
        const mspt = overall && /Mean tick time: ([\d.]+)/i.exec(overall);
        return { tps: tps ? Number(tps[1]) : null, mspt: mspt ? Number(mspt[1]) : null };
      },
    };
  }
  if (released(meta) >= TICK_QUERY_SINCE) {
    return {
      command: 'tick query',
      pattern: /running normally|tick rate|time per tick|Percentiles|P50|is (sprinting|frozen|stepping)|running behind|overloaded/i,
      lines: 4,
      parse: (lines) => {
        const avg = lines.map((l) => /Average time per tick: ([\d.]+)\s*ms/i.exec(l)).find(Boolean);
        const target = lines.map((l) => /tick rate: ([\d.]+)/i.exec(l)).find(Boolean);
        const rate = target ? Number(target[1]) : 20;
        if (!avg) return { tps: null, mspt: null };
        const mspt = Number(avg[1]);
        return { tps: Math.min(rate, 1000 / Math.max(mspt, 0.001)), mspt };
      },
    };
  }
  return null;
}

// Paper informa los milisegundos por tick con otro comando.
function msptProbe(meta) {
  if (!isPaperLike(meta) || meta.type === 'folia') return null;
  return {
    command: 'mspt',
    pattern: /Server tick times|[\d.]+\/[\d.]+\/[\d.]+,/i,
    lines: 2,
    parse: (lines) => {
      const line = lines.map((l) => l.replace(/§./g, '')).find((l) => /[\d.]+\/[\d.]+\/[\d.]+/.test(l));
      const match = line && /([\d.]+)\/[\d.]+\/[\d.]+/.exec(line);
      return match ? Number(match[1]) : null;
    },
  };
}

function firstNumberAfterColon(line) {
  const match = line && /TPS from last[^:]*:\s*\*?([\d.]+)/i.exec(line.replace(/§./g, ''));
  return match ? Math.min(20, Number(match[1])) : null;
}

// Uso de procesador (en % de toda la compu) y memoria del proceso del server.
class ProcessSampler {
  constructor() {
    this.lastCpu = null;
  }

  async sample(pid) {
    if (!pid) return null;
    try {
      if (process.platform === 'win32') {
        const { stdout } = await execFileAsync(
          'powershell',
          ['-NoProfile', '-Command', `$p=Get-Process -Id ${Number(pid)}; "$($p.TotalProcessorTime.TotalMilliseconds) $($p.WorkingSet64)"`],
          { windowsHide: true, timeout: 4000 },
        );
        const [cpuMs, bytes] = stdout.trim().split(/\s+/).map(Number);
        const now = Date.now();
        let cpu = null;
        if (this.lastCpu) cpu = ((cpuMs - this.lastCpu.cpuMs) / (now - this.lastCpu.at) / os.cpus().length) * 100;
        this.lastCpu = { cpuMs, at: now };
        return { cpu: cpu === null ? null : Math.max(0, cpu), ramMb: bytes / 1024 / 1024 };
      }
      const { stdout } = await execFileAsync('ps', ['-o', '%cpu=,rss=', '-p', String(Number(pid))], { timeout: 4000 });
      const [cpu, rssKb] = stdout.trim().split(/\s+/).map(Number);
      return { cpu: cpu / os.cpus().length, ramMb: rssKb / 1024 };
    } catch {
      return null;
    }
  }
}

class Monitor extends EventEmitter {
  constructor(runner, store) {
    super();
    this.runner = runner;
    this.store = store;
    this.timer = null;
    this.history = [];
    this.lagEvents = [];
    this.tick = 0;
    this.meta = null;
    this.sampler = new ProcessSampler();
    runner.on('line', (line) => {
      // "Can't keep up!": el server se atrasó. Sirve en cualquier versión.
      const match = /Can't keep up!.*?Running (\d+)ms or (\d+) ticks behind/i.exec(line.text);
      if (match) {
        this.lagEvents.push({ at: Date.now(), ms: Number(match[1]) });
        this.lagEvents = this.lagEvents.filter((e) => Date.now() - e.at < 10 * 60 * 1000);
      }
    });
  }

  async start(id) {
    this.stop();
    this.meta = await this.store.get(id).catch(() => null);
    this.history = [];
    this.lagEvents = [];
    this.sampler = new ProcessSampler();
    this.timer = setInterval(() => this.collect().catch(() => {}), SAMPLE_MS);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  snapshot() {
    return {
      serverId: this.meta ? this.meta.id : null,
      ramLimitMb: this.meta ? this.meta.ramMb : null,
      tpsSupported: Boolean(this.meta && tpsProbe(this.meta)),
      history: this.history,
      lagEvents: this.lagEvents.length,
      systemRamMb: Math.round(os.totalmem() / 1024 / 1024),
      systemFreeMb: Math.round(os.freemem() / 1024 / 1024),
    };
  }

  async collect() {
    if (!this.meta || this.runner.state().status !== 'running') return;
    this.tick++;
    const proc = await this.sampler.sample(this.runner.pid());
    let tps = null;
    let mspt = null;
    const last = this.history[this.history.length - 1];
    const probe = tpsProbe(this.meta);
    // El TPS se pregunta cada 10 segundos para no llenar el server de comandos.
    if (probe && this.tick % 2 === 0) {
      const lines = await this.runner.quietCommand(probe.command, probe.pattern, { lines: probe.lines, timeoutMs: 2500 });
      if (lines.length) ({ tps, mspt } = probe.parse(lines));
    } else if (last) {
      ({ tps, mspt } = last);
    }
    const extra = msptProbe(this.meta);
    if (extra && this.tick % 2 === 1) {
      const lines = await this.runner.quietCommand(extra.command, extra.pattern, { lines: extra.lines, timeoutMs: 2500 });
      if (lines.length) mspt = extra.parse(lines);
    } else if (extra && last) {
      mspt = last.mspt;
    }
    const sample = {
      at: Date.now(),
      tps: tps === null || tps === undefined || Number.isNaN(tps) ? null : Math.round(tps * 10) / 10,
      mspt: mspt === null || mspt === undefined || Number.isNaN(mspt) ? null : Math.round(mspt * 100) / 100,
      cpu: proc && proc.cpu !== null ? Math.round(proc.cpu) : null,
      ramMb: proc ? Math.round(proc.ramMb) : null,
      players: this.runner.state().players.length,
    };
    this.history.push(sample);
    if (this.history.length > HISTORY) this.history.shift();
    this.emit('sample', sample);
  }

  // Cuenta entidades con `execute if entity`, que responde "Test passed, count: N".
  async count(selector) {
    const lines = await this.runner.quietCommand(`execute if entity ${selector}`, /Test (passed|failed)/i, { timeoutMs: 2500 });
    const match = lines[0] && /count: (\d+)/i.exec(lines[0]);
    return match ? Number(match[1]) : 0;
  }

  // Busca qué está causando lag y lo explica en palabras simples, con un botón
  // para arreglarlo cuando se puede.
  async diagnoseLag() {
    const meta = this.meta;
    if (!meta || this.runner.state().status !== 'running') throw new Error('Prendé el server para buscar qué causa el lag.');
    const findings = [];
    const recent = this.history.slice(-12);
    const tpsValues = recent.map((s) => s.tps).filter((t) => t !== null);
    const tps = tpsValues.length ? tpsValues.reduce((a, b) => a + b, 0) / tpsValues.length : null;
    const cpuValues = recent.map((s) => s.cpu).filter((c) => c !== null);
    const cpu = cpuValues.length ? cpuValues.reduce((a, b) => a + b, 0) / cpuValues.length : null;
    const ram = recent.length ? recent[recent.length - 1].ramMb : null;

    if (tps !== null && tps >= 19.5 && !this.lagEvents.length) {
      findings.push({ level: 'ok', title: 'El server anda bien', text: `Va a ${tps.toFixed(1)} TPS (20 es perfecto). Si alguien siente lag, seguramente sea su internet o su compu.` });
    } else if (tps !== null) {
      findings.push({
        level: tps < 15 ? 'bad' : 'warn',
        title: `El server va a ${tps.toFixed(1)} TPS`,
        text: tps < 15 ? 'Se nota bastante: los bloques tardan en romperse y los bichos se mueven a saltos.' : 'Un poco por debajo de 20: se puede notar en momentos.',
      });
    } else if (this.lagEvents.length) {
      findings.push({ level: 'warn', title: 'El server se atrasó', text: `En los últimos 10 minutos avisó ${this.lagEvents.length} veces que no daba abasto ("Can't keep up").` });
    }

    if (ram !== null && ram > meta.ramMb * 1.05) {
      findings.push({
        level: 'warn',
        title: 'Está usando toda la memoria que le diste',
        text: `Usa cerca de ${Math.round(ram)} MB y le diste ${meta.ramMb} MB. Subile la memoria en Ajustes (y apagalo y prendelo).`,
        fix: { kind: 'ram', ramMb: Math.min(meta.ramMb + 2048, Math.floor(os.totalmem() / 1024 / 1024 / 2)) },
      });
    }
    if (cpu !== null && cpu > 85) {
      findings.push({ level: 'warn', title: 'El procesador está al máximo', text: `El server usa ${Math.round(cpu)}% del procesador de esta compu. Cerrá otros programas pesados o bajá la distancia de visión.` });
    }

    const props = await this.store.properties(meta.id);
    const view = Number(props['view-distance'] || 10);
    if (tps !== null && tps < 18 && view > 8) {
      findings.push({
        level: 'warn',
        title: `Distancia de visión alta (${view})`,
        text: 'Cada chunk de más multiplica el trabajo del server. Bajarla a 8 casi no se nota al jugar y alivia mucho.',
        fix: { kind: 'props', props: { 'view-distance': 8, 'simulation-distance': 6 }, label: 'Bajar a 8' },
      });
    }

    if (released(meta) >= EXECUTE_SINCE) {
      const total = await this.count('@e');
      const items = await this.count('@e[type=minecraft:item]');
      const xp = await this.count('@e[type=minecraft:experience_orb]');
      const villagers = await this.count('@e[type=minecraft:villager]');
      if (items > 400) {
        findings.push({
          level: items > 1500 ? 'bad' : 'warn',
          title: `Hay ${items.toLocaleString('es')} ítems tirados en el piso`,
          text: 'Seguramente una granja que tira cosas y nadie las junta (o una tolva trabada). Cada ítem tirado es trabajo extra para el server.',
          fix: { kind: 'command', command: 'kill @e[type=minecraft:item]', label: 'Borrar ítems del piso' },
        });
      }
      if (xp > 300) {
        findings.push({
          level: 'warn',
          title: `Hay ${xp.toLocaleString('es')} orbes de experiencia sueltos`,
          text: 'Pasa con las granjas de mobs. Se pueden juntar o borrar.',
          fix: { kind: 'command', command: 'kill @e[type=minecraft:experience_orb]', label: 'Borrar orbes' },
        });
      }
      if (villagers > 150) {
        findings.push({ level: 'warn', title: `Hay ${villagers} aldeanos`, text: 'Los aldeanos son de lo que más pesa. Una granja de aldeanos grande puede ser la causa: encerralos en bloques o reducí la cantidad.' });
      }
      if (total > 2500) {
        findings.push({ level: 'warn', title: `Hay ${total.toLocaleString('es')} entidades en total`, text: 'Muchos bichos, ítems o carritos cargados a la vez. Mirá abajo cerca de quién se juntan.' });
      }

      // Cerca de quién se amontonan las entidades: ahí suele estar la granja.
      const near = [];
      for (const name of this.runner.state().players) {
        const lines = await this.runner.quietCommand(`execute at ${name} if entity @e[distance=..96]`, /Test (passed|failed)/i, { timeoutMs: 2500 });
        const match = lines[0] && /count: (\d+)/i.exec(lines[0]);
        if (match) near.push({ name, count: Number(match[1]) });
      }
      near.sort((a, b) => b.count - a.count);
      if (near.length && near[0].count > 600) {
        findings.push({
          level: 'warn',
          title: `Cerca de ${near[0].name} hay ${near[0].count.toLocaleString('es')} entidades`,
          text: 'Probablemente su base o una granja que armó. Que revise si hay bichos o ítems acumulados.',
        });
      }
    }

    if (meta.addons && Object.keys(meta.addons).length > 40 && tps !== null && tps < 18) {
      findings.push({ level: 'warn', title: 'Muchos mods', text: `Hay ${Object.keys(meta.addons).length} mods o plugins instalados. Si el lag empezó después de agregar uno, probá sacándolo.` });
    }
    if (findings.length === 1 && findings[0].level !== 'ok') {
      findings.push({ level: 'info', title: 'No encontré una causa clara', text: 'Si el lag aparece solo al explorar, pregenerá el mundo (en Mundo) para que no tenga que crear terreno mientras juegan.' });
    }
    return findings;
  }
}

module.exports = { Monitor, tpsProbe, msptProbe };
