const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const nbt = require('./nbt');

const execFileAsync = promisify(execFile);

// Waypoints de Simple Map (el mod del mapa del juego).
//
// El mod guarda los waypoints de cada server en una carpeta que sale de la
// DIRECCIÓN con la que se entró (simplemap/saves/mp_<dirección>_<hash>). Con
// Tailscale (o el modo directo) cada compu del grupo tiene su propia dirección:
// cuando el server lo prende otro, el mod cree que es otro server y aparece sin
// ningún waypoint. No se borraron: quedaron en la carpeta de la otra dirección.
//
// Acá Bloque junta los waypoints de todas las direcciones de ESTE server en el
// perfil del juego que armó para él, y deja la misma lista en todas, así se ven
// las mismas marcas lo prenda quien lo prenda. Recuerda qué había en cada
// carpeta la última vez: lo que se agregó en una se agrega en todas, y lo que
// se borró en una se borra en todas. Con el juego abierto no escribe nada (el
// mod tiene la lista en memoria y pisaría lo que se escriba): espera a que se
// cierre.

const MAX_WAYPOINTS = 4096;
const MAX_ADDRESSES = 50;
const GAME_CHECK_MS = 60 * 1000;
const GAME_CLOSED_CHECK_MS = 10 * 1000;

// ---------- El nombre de la carpeta, igual que el mod ----------

// String.trim() de Java: saca los caracteres hasta el espacio (U+0020).
const javaTrim = (s) => s.replace(/^[\u0000- ]+|[\u0000- ]+$/g, '');

function safePathComponent(value) {
  if (value === null || value === undefined || javaTrim(String(value)) === '') return 'unknown';
  const cleaned = javaTrim(String(value))
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '');
  if (!cleaned) return 'unknown';
  return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned;
}

// MapManager.multiplayerWorldId de Simple Map.
function folderName(address) {
  const normalized = address === null || address === undefined ? 'unknown' : javaTrim(String(address)).toLowerCase();
  let readable = safePathComponent(normalized);
  if (readable.length > 48) readable = readable.slice(0, 48);
  const hash = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12);
  return `mp_${readable}_${hash}`;
}

// Carpeta de las versiones viejas del mod (sin hash): el mod la muda sola a la
// nueva la primera vez que entra, si la nueva no existe todavía.
const legacyName = (address) => `mp_${safePathComponent(address)}`;

// Direcciones que solo pueden ser de una compu del grupo: esta misma, la red
// de la casa o Tailscale. Las de internet cuentan solo si Bloque sabe que son
// de este server (ver knownAddresses).
function groupHost(address) {
  const host = String(address).split(':')[0].toLowerCase();
  if (host === 'localhost' || host.endsWith('.ts.net')) return true;
  // Un nombre sin puntos es de la red de la casa (o de Tailscale).
  if (/^[a-z0-9-]+$/.test(host) && !/^\d+$/.test(host)) return true;
  const p = host.split('.');
  if (p.length !== 4 || !p.every((n) => /^\d{1,3}$/.test(n) && Number(n) <= 255)) return false;
  const [a, b] = p.map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

// ¿Esta carpeta del mod es de una dirección del grupo? Se reconstruye la
// dirección desde el nombre y se confirma con el hash.
function groupFolder(name) {
  const m = /^mp_(.+)_([0-9a-f]{12})$/.exec(name);
  if (!m) return false;
  const readable = m[1];
  const candidates = [readable];
  const port = /^(.*)_(\d{1,5})$/.exec(readable);
  if (port) candidates.push(`${port[1]}:${port[2]}`);
  return candidates.some((address) => folderName(address) === name && groupHost(address));
}

// ---------- Los waypoints ----------

// Lo que identifica a un waypoint (como lo lee el mod). Dos iguales en todo
// son el mismo, aunque estén en dos carpetas.
function waypointKey(w) {
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const str = (v) => (v === null || v === undefined ? '' : String(v));
  return JSON.stringify([str(w.name), num(w.x), w.hasY ? num(w.y) : null, num(w.z), str(w.dimension), num(w.iconType), str(w.iconItem), num(w.scale), Boolean(w.deathPoint), str(w.group) || 'Default']);
}

const valid = (w) => w && typeof w === 'object' && !Array.isArray(w) && Number.isFinite(Number(w.x)) && Number.isFinite(Number(w.z)) && w.x !== null && w.z !== null;

// { missing } si no hay archivo, { bad } si no se puede leer (no se toca), o { list }.
async function readWaypoints(file) {
  let text;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch (err) {
    return err.code === 'ENOENT' ? { missing: true } : { bad: true };
  }
  try {
    const data = JSON.parse(text);
    if (data === null) return { list: [] };
    if (!Array.isArray(data)) return { bad: true };
    return { list: data.filter(valid) };
  } catch {
    return { bad: true };
  }
}

async function writeWaypoints(dir, list) {
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'waypoints.json');
  const tmp = `${file}.bloque-${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(list, null, 2));
  try {
    await fs.promises.rename(tmp, file);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true });
    throw err;
  }
}

function counts(keys) {
  const out = new Map();
  for (const k of keys) out.set(k, (out.get(k) || 0) + 1);
  return out;
}

const sameCounts = (a, b) => a.size === b.size && [...a].every(([k, n]) => b.get(k) === n);

// Junta lo que cambió en cada carpeta desde la última vez.
//   base: la lista que quedó la última vez.
//   folders: [{ name, list }] con lo que hay ahora en cada carpeta.
//   seen: { carpeta: [claves] } lo que había en cada una la última vez.
// Una carpeta que no estaba en seen solo suma (no puede haber borrado nada).
function merge(base, folders, seen) {
  const baseCounts = counts(base.map(waypointKey));
  const added = new Map();
  const removed = new Map();
  const objects = new Map();
  for (const w of base) if (!objects.has(waypointKey(w))) objects.set(waypointKey(w), w);
  for (const { name, list } of folders) {
    const now = counts(list.map(waypointKey));
    const before = Array.isArray(seen[name]) ? counts(seen[name]) : new Map();
    for (const w of list) objects.set(waypointKey(w), objects.get(waypointKey(w)) || w);
    for (const [k, n] of now) {
      const diff = n - (before.get(k) || 0);
      if (diff > 0) added.set(k, Math.max(added.get(k) || 0, diff));
    }
    if (!Array.isArray(seen[name])) continue;
    for (const [k, n] of before) {
      const diff = n - (now.get(k) || 0);
      if (diff > 0) removed.set(k, Math.max(removed.get(k) || 0, diff));
    }
  }
  const wanted = new Map();
  for (const k of new Set([...baseCounts.keys(), ...added.keys()])) {
    const n = Math.max(0, (baseCounts.get(k) || 0) - (removed.get(k) || 0)) + (added.get(k) || 0);
    if (n > 0) wanted.set(k, n);
  }
  // Mismo orden de antes; lo nuevo, al final, en el orden de cada carpeta.
  const left = new Map(wanted);
  const out = [];
  const emit = (w) => {
    const k = waypointKey(w);
    if ((left.get(k) || 0) <= 0 || out.length >= MAX_WAYPOINTS) return;
    left.set(k, left.get(k) - 1);
    out.push(objects.get(k));
  };
  for (const w of base) emit(w);
  for (const { list } of folders) for (const w of list) emit(w);
  return out;
}

// ---------- ¿Está abierto el juego con este perfil? ----------

const gameChecks = new Map();

// Salida de "tasklist /V /FO CSV /NH": ¿hay un java con una ventana "Minecraft…"?
// (La última columna es el título de la ventana.) Si hay otro Minecraft
// abierto, de otro perfil, también cuenta: mejor esperar que pisar algo.
function minecraftWindowOpen(csv) {
  return String(csv || '').split(/\r?\n/).some((line) => {
    const cols = line.match(/"[^"]*"/g);
    if (!cols || cols.length < 2) return false;
    const image = cols[0].slice(1, -1).toLowerCase();
    const title = cols[cols.length - 1].slice(1, -1);
    return (image === 'javaw.exe' || image === 'java.exe') && /minecraft/i.test(title);
  });
}

// true / false, o null si no se pudo saber (entonces no se escribe nada).
async function gameRunning(gameDir) {
  const cached = gameChecks.get(gameDir);
  // "Cerrado" se vuelve a mirar enseguida: el juego se puede abrir en cualquier momento.
  if (cached && Date.now() - cached.at < (cached.running === false ? GAME_CLOSED_CHECK_MS : GAME_CHECK_MS)) return cached.running;
  let running = null;
  try {
    let stdout;
    if (process.platform === 'win32') {
      // En UTF-8: si no, una ruta con tildes o ñ (C:\Users\José) no se reconoce.
      const script = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter \"Name='javaw.exe' OR Name='java.exe'\" | ForEach-Object { $_.CommandLine }";
      try {
        const out = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 20000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
        // Un error en la consulta (con la salida vacía) no es "no hay juego".
        if (String(out.stderr || '').trim()) throw new Error(out.stderr);
        ({ stdout } = out);
      } catch {
        // En algunas compus la consulta de procesos de Windows (WMI) está
        // rota. Entonces se mira la ventana: el juego se llama "Minecraft…".
        const out = await execFileAsync('tasklist', ['/V', '/FO', 'CSV', '/NH'], { timeout: 30000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
        running = minecraftWindowOpen(out.stdout);
        gameChecks.set(gameDir, { at: Date.now(), running });
        return running;
      }
    } else {
      ({ stdout } = await execFileAsync('ps', ['-axww', '-o', 'command'], { timeout: 10000, maxBuffer: 16 * 1024 * 1024 }));
    }
    const norm = (s) => (process.platform === 'win32' ? s.toLowerCase().replace(/\//g, '\\') : s);
    const dir = norm(path.resolve(gameDir)).replace(/[\\/]+$/, '');
    const text = norm(stdout);
    // También por el nombre de la carpeta del perfil ("Server-abc123") en el
    // --gameDir del juego, por si la ruta aparece escrita de otra forma.
    const base = norm(path.basename(dir));
    running = text.includes(dir) || text.split('\n').some((line) => /--gamedir/i.test(line) && line.includes(base));
  } catch {
    running = null;
  }
  gameChecks.set(gameDir, { at: Date.now(), running });
  return running;
}

// ---------- Lo que recuerda Bloque ----------

const stateFile = (dataDir, id) => path.join(dataDir, 'mapa-waypoints', `${id}.json`);

async function readState(dataDir, id, gameDir) {
  const empty = { gameDir, addresses: [], base: [], seen: {} };
  try {
    const data = JSON.parse(await fs.promises.readFile(stateFile(dataDir, id), 'utf8'));
    if (!data || data.gameDir !== gameDir) return empty;
    return {
      gameDir,
      addresses: Array.isArray(data.addresses) ? data.addresses.filter((a) => typeof a === 'string') : [],
      base: Array.isArray(data.base) ? data.base.filter(valid) : [],
      seen: data.seen && typeof data.seen === 'object' ? data.seen : {},
    };
  } catch {
    return empty;
  }
}

async function writeState(dataDir, id, data) {
  const file = stateFile(dataDir, id);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(data));
  await fs.promises.rename(tmp, file);
}

// Direcciones de otros servers que el jugador agregó en este mismo perfil.
async function otherServers(gameDir, meta, known) {
  try {
    const list = nbt.parse(await fs.promises.readFile(path.join(gameDir, 'servers.dat'))).servers || [];
    const mine = list.filter((s) => s && s.name === meta.name && typeof s.ip === 'string').map((s) => s.ip);
    const others = list.filter((s) => s && typeof s.ip === 'string' && s.name !== meta.name && !known.includes(s.ip)).map((s) => s.ip);
    return { mine, others };
  } catch {
    return { mine: [], others: [] };
  }
}

// ---------- Juntar ----------

const queues = new Map();

// gameDir: el perfil del juego que armó Bloque para este server (solo ese:
// en la carpeta .minecraft común hay carpetas de cualquier server).
// addresses: direcciones que Bloque sabe que son de este server.
function sync(opts) {
  const id = opts.meta.id;
  const next = (queues.get(id) || Promise.resolve()).then(() => syncNow(opts));
  queues.set(id, next.catch(() => {}));
  return next;
}

async function syncNow({ dataDir, meta, gameDir, addresses = [], isGameRunning = gameRunning }) {
  if (!gameDir || !fs.existsSync(gameDir)) return { changed: false };
  const savesRoot = path.join(gameDir, 'simplemap', 'saves');
  const state = await readState(dataDir, meta.id, gameDir);

  const fromList = await otherServers(gameDir, meta, [...state.addresses, ...addresses]);
  const known = [];
  for (const a of [...addresses, ...fromList.mine, ...state.addresses]) {
    const clean = typeof a === 'string' ? javaTrim(a) : '';
    if (clean && !known.includes(clean)) known.push(clean);
  }
  known.splice(MAX_ADDRESSES);
  const knownNames = new Set(known.map(folderName));
  const excluded = new Set(fromList.others.map(folderName));

  const names = [];
  for (const entry of await fs.promises.readdir(savesRoot, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || excluded.has(entry.name)) continue;
    if (knownNames.has(entry.name) || groupFolder(entry.name)) names.push(entry.name);
  }
  // Las direcciones que Bloque sabe que son de este server tienen su carpeta
  // lista antes de entrar (si no, la primera vez se vería vacía).
  const toCreate = known
    .map((a) => ({ address: a, name: folderName(a) }))
    .filter((t) => !names.includes(t.name) && !excluded.has(t.name) && !fs.existsSync(path.join(savesRoot, t.name)) && !fs.existsSync(path.join(savesRoot, legacyName(t.address))));

  const folders = [];
  for (const name of names) folders.push({ name, ...(await readWaypoints(path.join(savesRoot, name, 'waypoints.json'))) });
  const readable = folders.filter((f) => f.list);

  // Si ya no está ninguna de las carpetas de antes (se borró el mapa), se
  // empieza de cero en vez de revivir los waypoints viejos.
  const seenBefore = Object.keys(state.seen);
  const stillThere = seenBefore.some((name) => names.includes(name));
  const base = seenBefore.length && !stillThere ? [] : state.base;
  const seen = seenBefore.length && !stillThere ? {} : { ...state.seen };
  for (const name of Object.keys(seen)) if (!names.includes(name)) delete seen[name];
  // Sin archivo (o uno que no se puede leer, que el mod aparta) no se sabe qué
  // pasó: cuando vuelva a tener uno, cuenta como carpeta nueva (solo suma).
  for (const f of folders) if (!f.list) delete seen[f.name];

  const list = merge(base, readable, seen);
  const wanted = counts(list.map(waypointKey));

  const pending = folders.filter((f) => !f.bad && (f.missing ? list.length > 0 : !sameCounts(counts(f.list.map(waypointKey)), wanted)));
  const creating = list.length ? toCreate : [];
  let wrote = 0;
  let game = false;
  if (pending.length || creating.length) {
    // Con el juego abierto (o sin saberlo) no se escribe: el mod pisaría todo.
    game = await isGameRunning(gameDir);
    if (game === false) {
      for (const f of pending) {
        await writeWaypoints(path.join(savesRoot, f.name), list);
        seen[f.name] = list.map(waypointKey);
        wrote++;
      }
      for (const t of creating) {
        await writeWaypoints(path.join(savesRoot, t.name), list);
        seen[t.name] = list.map(waypointKey);
        wrote++;
      }
    }
  }
  // Lo que hay en cada carpeta que no se escribió queda anotado como visto.
  for (const f of readable) if (!pending.includes(f) || !wrote) seen[f.name] = f.list.map(waypointKey);

  // Para mostrar en la app cómo va (ver status).
  const waiting = (pending.length || creating.length) && game !== false;
  const status = {
    state: !names.length && !list.length ? 'none' : waiting ? (game === true ? 'game-open' : 'unknown') : 'ok',
    waypoints: list.length,
    folders: names.length + (wrote ? creating.length : 0),
    at: new Date().toISOString(),
  };
  await writeState(dataDir, meta.id, { gameDir, addresses: known, base: list, seen, status });
  return { changed: wrote > 0, ...status };
}

// Cómo quedó la última vez, para la app: { state, waypoints, folders, at } o
// null si todavía no se miró. state: 'ok' (iguales en todas las direcciones),
// 'game-open' (esperando que se cierre el juego), 'unknown' (no se pudo saber
// si el juego está abierto) o 'none' (no hay waypoints de Simple Map).
async function status(dataDir, id) {
  if (!/^[\w-]{1,100}$/.test(String(id))) return null;
  try {
    const data = JSON.parse(await fs.promises.readFile(stateFile(dataDir, id), 'utf8'));
    return data && data.status && typeof data.status.state === 'string' ? data.status : null;
  } catch {
    return null;
  }
}

module.exports = { sync, status, gameRunning, minecraftWindowOpen, folderName, groupFolder, merge, waypointKey, safePathComponent };
