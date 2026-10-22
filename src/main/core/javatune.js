const os = require('os');
const { isPaperLike } = require('./versions');

// Prueba automática de Java: cada vez que se prende el server usa una
// configuración distinta (la normal, Java más nuevo, otro recolector de
// memoria) y mide cuántos milisegundos tarda cada tick mientras juegan. Cuando
// probó todas, se queda con la más rápida.

const NEWEST_LTS = 25;
// Para que una prueba cuente: al menos 10 minutos de mediciones (cada 5 s).
const MIN_SAMPLES = 120;
// Solo cambia si la nueva es al menos 5% más rápida que la normal.
const MIN_GAIN = 0.05;

const released = (meta) => (meta.releaseTime ? Date.parse(meta.releaseTime) : 0);

// Hace falta que el server informe sus milisegundos por tick, y que la
// versión sea lo bastante nueva como para correr con Java moderno.
function eligible(meta) {
  if (released(meta) < Date.parse('2021-11-30T00:00:00Z')) return false; // 1.18
  if (isPaperLike(meta) || meta.type === 'neoforge') return true;
  if (meta.type === 'vanilla' || meta.type === 'fabric') return released(meta) >= Date.parse('2023-12-05T00:00:00Z'); // tick query
  return false;
}

function candidates(meta) {
  const base = meta.javaMajor === 16 ? 17 : meta.javaMajor;
  const list = [{ key: 'normal', major: base, gc: 'g1', label: `Java ${base} (la normal)` }];
  if (base < NEWEST_LTS) list.push({ key: `j${NEWEST_LTS}`, major: NEWEST_LTS, gc: 'g1', label: `Java ${NEWEST_LTS}` });
  const zMajor = Math.max(base, NEWEST_LTS);
  if (meta.ramMb >= 6144 && os.cpus().length >= 6) list.push({ key: `j${zMajor}-zgc`, major: zMajor, gc: 'zgc', label: `Java ${zMajor} con ZGC` });
  return list;
}

function emptyResult() {
  return { samples: 0, msptSum: 0, msptN: 0, tpsSum: 0, tpsN: 0, players: 0, failed: false };
}

function state(meta) {
  const tune = meta.javaTune || {};
  const list = candidates(meta);
  const results = tune.results || {};
  return {
    eligible: eligible(meta),
    on: Boolean(tune.on),
    chosen: tune.chosen || null,
    override: meta.javaOverride || null,
    candidates: list.map((c) => {
      const r = results[c.key] || emptyResult();
      return {
        ...c,
        progress: Math.min(1, r.msptN / MIN_SAMPLES),
        mspt: r.msptN ? r.msptSum / r.msptN : null,
        tps: r.tpsN ? r.tpsSum / r.tpsN : null,
        players: r.samples ? r.players / r.samples : 0,
        failed: r.failed,
      };
    }),
  };
}

// Qué configuración usar en el próximo arranque (o null para la normal o la ya elegida).
function trialFor(meta) {
  const tune = meta.javaTune;
  if (!tune || !tune.on || !eligible(meta)) return null;
  const results = tune.results || {};
  const pending = candidates(meta).find((c) => !(results[c.key] && (results[c.key].failed || results[c.key].msptN >= MIN_SAMPLES)));
  if (!pending) return null;
  return pending.key === 'normal' ? { key: 'normal', major: pending.major, gc: 'g1', normal: true } : pending;
}

// Suma las mediciones de una sesión. Devuelve el javaTune actualizado.
function record(meta, key, acc, { crashedEarly = false } = {}) {
  const tune = { on: true, results: {}, ...(meta.javaTune || {}) };
  tune.results = { ...tune.results };
  const r = { ...emptyResult(), ...(tune.results[key] || {}) };
  if (crashedEarly && key !== 'normal') r.failed = true;
  r.samples += acc.samples;
  r.msptSum += acc.msptSum;
  r.msptN += acc.msptN;
  r.tpsSum += acc.tpsSum;
  r.tpsN += acc.tpsN;
  r.players += acc.players;
  tune.results[key] = r;
  return tune;
}

// Si ya se probaron todas, elige la mejor. Devuelve { done, winner, gain, tune, override }.
function evaluate(meta, tune) {
  const list = candidates(meta);
  const results = tune.results || {};
  const finished = list.every((c) => results[c.key] && (results[c.key].failed || results[c.key].msptN >= MIN_SAMPLES));
  if (!finished) return { done: false, tune };
  const avg = (c) => results[c.key].msptSum / results[c.key].msptN;
  const base = list[0];
  const usable = list.filter((c) => !results[c.key].failed && results[c.key].msptN);
  let winner = base;
  for (const c of usable) if (avg(c) < avg(winner)) winner = c;
  const gain = winner === base ? 0 : 1 - avg(winner) / avg(base);
  if (gain < MIN_GAIN) winner = base;
  const done = { ...tune, on: false, chosen: winner.key, finishedAt: new Date().toISOString() };
  return {
    done: true,
    winner,
    gain: winner === base ? 0 : gain,
    tune: done,
    override: winner === base ? null : { major: winner.major, gc: winner.gc },
  };
}

module.exports = { eligible, candidates, state, trialFor, record, evaluate, MIN_SAMPLES };
