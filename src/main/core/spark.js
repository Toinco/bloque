const fs = require('fs');
const path = require('path');
const { supportsAddons } = require('./addons');
const { isPaperLike, isProxy } = require('./versions');

// "¿Qué mod causa el lag?" con spark: spark mira qué está haciendo el server
// cientos de veces por segundo durante un rato y guarda el resultado en un
// archivo (.sparkprofile, en formato protobuf). La app lo lee y suma cuánto
// tiempo pasó el server dentro del código de cada mod o plugin.

// Paper (y Purpur y Folia) traen spark incluido desde la 1.21.
const BUNDLED_SINCE = Date.parse('2024-06-13T00:00:00Z');

function sparkSupported(meta) {
  return supportsAddons(meta) && !isProxy(meta);
}

function sparkBundled(meta) {
  return isPaperLike(meta) && meta.releaseTime && Date.parse(meta.releaseTime) >= BUNDLED_SINCE;
}

// ---------- Protobuf genérico ----------

function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    if (pos >= buf.length) throw new Error('Archivo de spark cortado.');
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) break;
    shift += 7n;
  }
  return { value: result, pos };
}

// Devuelve { número de campo: [valores] }. Los mensajes y textos quedan como
// Buffer; los números enteros, como BigInt.
function decode(buf) {
  const fields = {};
  let pos = 0;
  while (pos < buf.length) {
    const key = readVarint(buf, pos);
    pos = key.pos;
    const field = Number(key.value >> 3n);
    const wire = Number(key.value & 7n);
    let value;
    if (wire === 0) {
      const v = readVarint(buf, pos);
      value = v.value;
      pos = v.pos;
    } else if (wire === 1) {
      value = buf.subarray(pos, pos + 8);
      pos += 8;
    } else if (wire === 2) {
      const len = readVarint(buf, pos);
      pos = len.pos;
      value = buf.subarray(pos, pos + Number(len.value));
      pos += Number(len.value);
    } else if (wire === 5) {
      value = buf.subarray(pos, pos + 4);
      pos += 4;
    } else {
      throw new Error('Formato de spark desconocido.');
    }
    (fields[field] || (fields[field] = [])).push({ wire, value });
  }
  return fields;
}

const str = (f) => (f ? f[0].value.toString('utf8') : '');

// Lista de doubles (empaquetada o no).
function doubles(f) {
  const out = [];
  for (const { wire, value } of f || []) {
    if (wire === 1) out.push(value.readDoubleLE(0));
    else if (wire === 2) for (let i = 0; i + 8 <= value.length; i += 8) out.push(value.readDoubleLE(i));
  }
  return out;
}

function ints(f) {
  const out = [];
  for (const { wire, value } of f || []) {
    if (wire === 0) out.push(Number(BigInt.asIntN(32, value)));
    else if (wire === 2) {
      let pos = 0;
      while (pos < value.length) {
        const v = readVarint(value, pos);
        out.push(Number(BigInt.asIntN(32, v.value)));
        pos = v.pos;
      }
    }
  }
  return out;
}

function mapEntries(f) {
  const out = {};
  for (const { value } of f || []) {
    const entry = decode(value);
    out[str(entry[1])] = entry[2] ? entry[2][0].value : null;
  }
  return out;
}

const sum = (list) => list.reduce((a, b) => a + b, 0);

// ---------- Análisis ----------

// Lee un .sparkprofile y devuelve cuánto tiempo del hilo principal se fue en
// cada mod o plugin.
function analyze(buffer) {
  const data = decode(buffer);
  const classSources = Object.fromEntries(Object.entries(mapEntries(data[3])).map(([k, v]) => [k, v ? v.toString('utf8') : '']));
  const metadata = data[1] ? decode(data[1][0].value) : {};
  const ticks = metadata[12] ? Number(metadata[12][0].value) : 0;
  const threads = (data[2] || []).map(({ value }) => {
    const t = decode(value);
    return {
      name: str(t[1]),
      nodes: (t[3] || []).map(({ value: v }) => {
        const n = decode(v);
        return { cls: str(n[3]), method: str(n[4]), total: sum(doubles(n[8])), refs: ints(n[9]) };
      }),
      total: sum(doubles(t[4])),
      roots: ints(t[5]),
    };
  });
  if (!threads.length) throw new Error('spark no registró nada. Probá de nuevo con gente jugando.');

  // El hilo principal: "Server thread" (o los de regiones en Folia).
  let main = threads.filter((t) => /server thread|region scheduler|tick thread/i.test(t.name));
  if (!main.length) main = [threads.reduce((a, b) => (b.total > a.total ? b : a))];
  const total = sum(main.map((t) => t.total)) || 1;

  const bySource = {};
  for (const thread of main) {
    // Recorre el árbol: cada vez que se entra al código de un mod, se suma el
    // tiempo de ese tramo (sin contarlo dos veces si se llama a sí mismo).
    const stack = thread.roots.map((index) => ({ index, active: new Set() }));
    const seen = new Set();
    while (stack.length) {
      const { index, active } = stack.pop();
      const node = thread.nodes[index];
      if (!node || seen.has(index)) continue;
      seen.add(index);
      const source = classSources[node.cls];
      let next = active;
      if (source && !active.has(source)) {
        bySource[source] = (bySource[source] || 0) + node.total;
        next = new Set(active);
        next.add(source);
      }
      for (const ref of node.refs) stack.push({ index: ref, active: next });
    }
  }

  const list = Object.entries(bySource)
    .map(([source, ms]) => ({ source, ms, percent: (ms / total) * 100, perTick: ticks ? ms / ticks : null }))
    .sort((a, b) => b.ms - a.ms);
  return { totalMs: total, ticks, sources: list.slice(0, 12), threads: main.map((t) => t.name) };
}

// Corre spark con el server prendido y devuelve el análisis.
async function profile(runner, seconds = 40) {
  if (!runner.proc || runner.state().status !== 'running') throw new Error('Prendé el server para medir.');
  const written = runner.waitForLine(/Data has been written to: (.+\.sparkprofile)|Unknown command|Unknown or incomplete command|spark.*(not|no) (está|is)/i, (seconds + 90) * 1000);
  runner.sendCommand(`spark profiler start --timeout ${seconds} --save-to-file`, { echo: false });
  const line = await written.catch(() => {
    throw new Error('spark no respondió a tiempo. Probá de nuevo.');
  });
  const match = /Data has been written to: (.+\.sparkprofile)/i.exec(line);
  if (!match) throw new Error('spark no está activo en este server. Reinicialo para que se active.');
  const file = match[1].trim();
  const buffer = await fs.promises.readFile(path.isAbsolute(file) ? file : path.join(runner.store.dir(runner.serverId), file));
  const result = analyze(buffer);
  // El archivo ya no hace falta.
  await fs.promises.rm(path.isAbsolute(file) ? file : path.join(runner.store.dir(runner.serverId), file), { force: true }).catch(() => {});
  return result;
}

// Lo que no es de un mod: Minecraft mismo, Java o el cargador.
const NOT_A_MOD = /^(minecraft|java|jdk|fabricloader|forge|neoforge|paper|purpur|folia|spark|mixinextras)$/i;

// Arma los resultados en palabras simples para la pantalla de lag.
function findings(result) {
  const mods = result.sources.filter((s) => !NOT_A_MOD.test(s.source) && s.percent >= 1);
  const out = [];
  if (!mods.length) {
    out.push({ level: 'ok', title: 'Ningún mod o plugin pesa mucho', text: 'spark no encontró ningún mod o plugin que use más del 1% del tiempo del server. El trabajo es de Minecraft mismo (bichos, granjas, redstone o generar terreno).' });
    return out;
  }
  for (const m of mods.slice(0, 6)) {
    const heavy = m.percent >= 25;
    out.push({
      level: heavy ? 'bad' : m.percent >= 10 ? 'warn' : 'info',
      title: `${m.source}: ${m.percent.toFixed(m.percent < 10 ? 1 : 0)}% del tiempo del server`,
      text: `${m.perTick !== null ? `Usa unos ${m.perTick.toFixed(1)} ms de cada tick (hay 50 ms para que no haya lag). ` : ''}${
        heavy ? 'Es el que más pesa: probá sacarlo o revisar su configuración.' : m.percent >= 10 ? 'Pesa bastante; si el lag empezó al instalarlo, ese es el sospechoso.' : 'Pesa poco.'
      }`,
    });
  }
  return out;
}

module.exports = { sparkSupported, sparkBundled, profile, analyze, findings, decode };
