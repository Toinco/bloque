const fs = require('fs');
const path = require('path');

// Historial de salud de cada server: cada 5 minutos se guarda un resumen
// (TPS promedio y mínimo, memoria, procesador, jugadores) y cada caída. Se
// guardan los últimos 30 días y se muestran día por día.

const BUCKET_MS = 5 * 60 * 1000;
const KEEP_DAYS = 30;

// El día de esta compu (no el de Greenwich: jugando de noche ya sería mañana).
function localDay(date) {
  const d = new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

class HealthLog {
  constructor(dataDir) {
    this.root = path.join(dataDir, 'salud');
    this.buckets = new Map();
  }

  file(id) {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error('Identificador de server inválido.');
    return path.join(this.root, `${id}.jsonl`);
  }

  async append(id, entry) {
    await fs.promises.mkdir(this.root, { recursive: true });
    await fs.promises.appendFile(this.file(id), `${JSON.stringify(entry)}\n`);
  }

  // Suma una muestra del monitor; cada 5 minutos escribe el resumen.
  add(id, sample) {
    let b = this.buckets.get(id);
    if (!b || sample.at - b.start >= BUCKET_MS) {
      if (b && b.n) this.flush(id, b).catch(() => {});
      b = { start: sample.at, n: 0, tpsSum: 0, tpsN: 0, tpsMin: null, cpuSum: 0, cpuN: 0, ramMax: 0, players: 0, msptSum: 0, msptN: 0 };
      this.buckets.set(id, b);
    }
    b.n++;
    if (sample.tps !== null && sample.tps !== undefined) {
      b.tpsSum += sample.tps;
      b.tpsN++;
      b.tpsMin = b.tpsMin === null ? sample.tps : Math.min(b.tpsMin, sample.tps);
    }
    if (sample.mspt !== null && sample.mspt !== undefined) {
      b.msptSum += sample.mspt;
      b.msptN++;
    }
    if (sample.cpu !== null && sample.cpu !== undefined) {
      b.cpuSum += sample.cpu;
      b.cpuN++;
    }
    if (sample.ramMb) b.ramMax = Math.max(b.ramMax, sample.ramMb);
    b.players = Math.max(b.players, sample.players || 0);
  }

  flush(id, b = this.buckets.get(id)) {
    if (!b || !b.n) return Promise.resolve();
    this.buckets.delete(id);
    return this.append(id, {
      t: new Date(b.start).toISOString(),
      kind: 'sample',
      minutes: Math.round((b.n * 5) / 60),
      tps: b.tpsN ? Math.round((b.tpsSum / b.tpsN) * 10) / 10 : null,
      tpsMin: b.tpsMin,
      mspt: b.msptN ? Math.round((b.msptSum / b.msptN) * 10) / 10 : null,
      cpu: b.cpuN ? Math.round(b.cpuSum / b.cpuN) : null,
      ram: b.ramMax || null,
      players: b.players,
    });
  }

  event(id, kind, details = {}) {
    return this.append(id, { t: new Date().toISOString(), kind, ...details }).catch(() => {});
  }

  async read(id) {
    let text = '';
    try {
      text = await fs.promises.readFile(this.file(id), 'utf8');
    } catch {
      return [];
    }
    const cutoff = Date.now() - KEEP_DAYS * 24 * 3600 * 1000;
    const rows = text
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter((r) => r && Date.parse(r.t) >= cutoff);
    // Si hay mucho viejo, se reescribe el archivo solo con lo que sirve.
    if (rows.length && text.length > 2 * 1024 * 1024) await fs.promises.writeFile(this.file(id), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`).catch(() => {});
    return rows;
  }

  // Resumen por día de los últimos 30 días.
  async days(id) {
    const rows = await this.read(id);
    const byDay = new Map();
    for (let i = KEEP_DAYS - 1; i >= 0; i--) {
      const d = new Date();
      d.setHours(12, 0, 0, 0);
      d.setDate(d.getDate() - i);
      const key = localDay(d);
      byDay.set(key, { day: key, minutes: 0, tpsSum: 0, tpsW: 0, tpsMin: null, crashes: 0, players: 0, mspt: null, msptSum: 0, msptW: 0 });
    }
    for (const r of rows) {
      const day = byDay.get(localDay(r.t));
      if (!day) continue;
      if (r.kind === 'crash') day.crashes++;
      if (r.kind !== 'sample') continue;
      day.minutes += r.minutes || 5;
      if (r.tps !== null) {
        day.tpsSum += r.tps * (r.minutes || 5);
        day.tpsW += r.minutes || 5;
      }
      if (r.tpsMin !== null) day.tpsMin = day.tpsMin === null ? r.tpsMin : Math.min(day.tpsMin, r.tpsMin);
      if (r.mspt !== null && r.mspt !== undefined) {
        day.msptSum += r.mspt * (r.minutes || 5);
        day.msptW += r.minutes || 5;
      }
      day.players = Math.max(day.players, r.players || 0);
    }
    return [...byDay.values()].map((d) => ({
      day: d.day,
      hours: Math.round((d.minutes / 60) * 10) / 10,
      tps: d.tpsW ? Math.round((d.tpsSum / d.tpsW) * 10) / 10 : null,
      tpsMin: d.tpsMin,
      mspt: d.msptW ? Math.round((d.msptSum / d.msptW) * 10) / 10 : null,
      crashes: d.crashes,
      players: d.players,
    }));
  }
}

module.exports = { HealthLog };
