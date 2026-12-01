const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { ensureJava } = require('./java');
const { portIsFree } = require('./runner');
const { pingServer } = require('./ping');
const { isPaperLike } = require('./versions');

const execFileAsync = promisify(execFile);

// Botón "Diagnosticar": revisa lo que suele fallar y dice en palabras simples
// qué anda mal y cómo arreglarlo. Cada resultado puede traer un arreglo que la
// app sabe hacer sola (fix).

async function freeDiskMb(dir) {
  try {
    const stat = await fs.promises.statfs(dir);
    return Math.floor((stat.bavail * stat.bsize) / 1024 / 1024);
  } catch {
    return null;
  }
}

async function online() {
  try {
    const res = await fetch('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json', { method: 'HEAD', signal: AbortSignal.timeout(6000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function diagnose({ store, runner, tunnel, shared, id }) {
  const results = [];
  const add = (level, title, text, fix) => results.push({ level, title, text, fix: fix || null });
  const meta = await store.get(id);
  const dir = store.dir(id);
  const running = runner.state().serverId === id && Boolean(runner.proc);

  // Internet
  const net = await online();
  if (net) add('ok', 'Internet', 'Hay conexión y los servidores de Minecraft responden.');
  else add('bad', 'Internet', 'No pude llegar a los servidores de Minecraft. Revisá el WiFi o el cable. Sin internet no se pueden bajar versiones ni conectar el túnel.');

  // Java
  try {
    const java = await ensureJava(store.dataDir, meta.javaMajor);
    const { stderr, stdout } = await execFileAsync(java, ['-version'], { timeout: 15000 });
    const line = String(stderr || stdout).split('\n')[0];
    add('ok', `Java ${meta.javaMajor}`, `Instalado y funcionando (${line.replace(/"/g, '')}).`);
  } catch (err) {
    add('bad', `Java ${meta.javaMajor}`, `Java no arranca: ${err.message}. La app lo puede volver a bajar.`, { kind: 'reinstall-java', major: meta.javaMajor });
  }

  // Memoria
  const totalMb = Math.floor(os.totalmem() / 1024 / 1024);
  const freeMb = Math.floor(os.freemem() / 1024 / 1024);
  if (meta.ramMb > totalMb * 0.6) {
    const suggested = Math.max(2048, Math.floor((totalMb * 0.4) / 512) * 512);
    add('warn', 'Memoria', `Le diste ${(meta.ramMb / 1024).toFixed(1)} GB de ${(totalMb / 1024).toFixed(0)} GB que tiene la compu. Si además jugás acá, se puede trabar todo.`, {
      kind: 'ram',
      ramMb: suggested,
      label: `Bajar a ${(suggested / 1024).toFixed(1)} GB`,
    });
  } else if (meta.ramMb < 2048 && meta.type !== 'vanilla' && !isPaperLike(meta) && meta.type !== 'velocity') {
    add('warn', 'Memoria', 'Con mods, menos de 2 GB suele quedarse corto y el server se cierra solo.', { kind: 'ram', ramMb: 4096, label: 'Subir a 4 GB' });
  } else {
    add('ok', 'Memoria', `${(meta.ramMb / 1024).toFixed(1)} GB para el server; la compu tiene ${(freeMb / 1024).toFixed(1)} GB libres ahora.`);
  }

  // Disco
  const disk = await freeDiskMb(dir);
  if (disk !== null && disk < 2048) add('bad', 'Espacio en disco', `Quedan ${disk} MB libres. El mundo y los backups pueden no entrar. Liberá espacio (mirá "Espacio en disco").`, { kind: 'disk' });
  else if (disk !== null && disk < 8192) add('warn', 'Espacio en disco', `Quedan ${(disk / 1024).toFixed(1)} GB libres. Alcanza, pero conviene borrar backups viejos.`, { kind: 'disk' });
  else if (disk !== null) add('ok', 'Espacio en disco', `${(disk / 1024).toFixed(0)} GB libres.`);

  // EULA y archivos
  if (!meta.eulaAccepted) add('warn', 'Licencia de Minecraft', 'Falta aceptar el EULA. Se pide la primera vez que lo prendés.');
  const launchOk = meta.launch && meta.launch.unixArgs ? fs.existsSync(path.join(dir, meta.launch.unixArgs)) : fs.existsSync(path.join(dir, (meta.launch && meta.launch.jar) || 'server.jar'));
  if (!launchOk) add('bad', 'Archivos del server', 'Falta el archivo para arrancar el server. Si es compartido, esperá a que se sincronice; si no, cambiá la versión (en Mundo) para que se vuelva a bajar.');
  else add('ok', 'Archivos del server', 'Están todos.');

  // Arreglos nuevos de Paper
  if (net && isPaperLike(meta) && launchOk) {
    const build = await store.buildStatus(id).catch(() => null);
    if (build && !build.current) {
      add('warn', 'Versión de Paper', `Hay un build más nuevo de ${meta.type} para la ${meta.mcVersion}, con errores corregidos. No cambia la versión de Minecraft ni el mundo.${running ? ' Apagá el server para actualizarlo.' : ''}`, running ? null : { kind: 'update-build', label: 'Actualizar Paper' });
    } else if (build) add('ok', 'Versión de Paper', 'Tiene el último build.');
  }

  // Reposo
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('pmset', ['-g', 'batt'], { timeout: 5000 });
      if (/Battery Power/.test(stdout)) add('warn', 'Batería', 'La Mac está a batería: enchufala para hostear. Y no cierres la tapa: cerrada se duerme siempre y se cortan todos.');
    } catch {
      // Sin datos de batería.
    }
  }

  // Puerto
  if (running) {
    add('ok', 'Puerto', `El server está escuchando en el puerto ${meta.port}.`);
  } else if (await portIsFree(meta.port)) {
    add('ok', 'Puerto', `El puerto ${meta.port} está libre.`);
  } else {
    add('bad', 'Puerto', `El puerto ${meta.port} lo está usando otro programa (¿otro server de Minecraft, o el Minecraft abierto con "Abrir en LAN"?). Cerralo y probá de nuevo.`);
  }

  // Túnel
  const t = tunnel.state();
  const sharedSecret = meta.shared ? await shared.tunnelSecret(meta).catch(() => null) : null;
  const mode = (meta.connection && meta.connection.mode) || 'playit';
  if (mode !== 'playit') {
    // Sin túnel: desde adentro de la casa muchos routers no dejan probar la dirección pública.
    const label = { directo: 'Conexión directa', tailscale: 'Tailscale', propia: 'Dirección propia' }[mode] || 'Conexión';
    if (running && t.status === 'error') add('bad', label, t.error || 'La conexión tiene problemas.', { kind: 'retry-tunnel', label: 'Reintentar' });
    else if (running && t.status === 'online') add('ok', label, `Tus amigos entran a ${t.address}.`);
    else add('ok', label, 'Se activa al prender el server.');
  } else if (!t.linked && !sharedSecret) {
    add('warn', 'Túnel', 'El túnel no está conectado: solo pueden entrar los que estén en tu mismo WiFi.', { kind: 'link-tunnel', label: 'Conectar túnel' });
  } else if (running && t.status === 'error') {
    add('bad', 'Túnel', `${t.error || 'El túnel tiene problemas.'}`, { kind: 'retry-tunnel', label: 'Reintentar túnel' });
  } else if (running && t.status === 'online' && t.address) {
    try {
      const host = t.baseAddress || t.address;
      const result = await pingServer(t.publicPort ? `${host}:${t.publicPort}` : host);
      add('ok', 'Túnel', `Desde internet se entra a ${t.address} (${result.ms} ms).`);
    } catch (err) {
      add('bad', 'Túnel', `El túnel está conectado pero no se puede entrar desde internet (${err.message}). Probá "Reintentar túnel"; si sigue, revisá tu cuenta de playit.gg.`, {
        kind: 'retry-tunnel',
        label: 'Reintentar túnel',
      });
    }
  } else {
    add('ok', 'Túnel', sharedSecret ? 'Se usa el túnel compartido: se conecta al prender.' : 'Conectado a playit.gg; se activa al prender el server.');
  }

  // Carpeta compartida
  if (meta.shared) {
    const status = await shared.status(meta).catch(() => null);
    if (!status || !status.available) add('bad', 'Carpeta compartida', 'No la encuentro en esta compu. Abrí Google Drive (o la app que la sincroniza) y esperá a que termine.');
    else if (status.host && !status.hostIsMe) add('ok', 'Carpeta compartida', `Lo tiene prendido ${status.host}: podés entrar a jugar.`);
    else add('ok', 'Carpeta compartida', status.upToDate ? 'Sincronizada y al día.' : `Hay una versión más nueva (de ${status.savedBy}); se baja sola al prenderlo.`);
  }

  // Último cierre con error
  try {
    const crashes = (await fs.promises.readdir(path.join(dir, 'crash-reports'))).filter((f) => f.endsWith('.txt')).sort();
    const last = crashes[crashes.length - 1];
    if (last) {
      const stat = await fs.promises.stat(path.join(dir, 'crash-reports', last));
      if (Date.now() - stat.mtimeMs < 3 * 24 * 3600 * 1000) {
        const text = await fs.promises.readFile(path.join(dir, 'crash-reports', last), 'utf8');
        const description = (/^Description: (.*)$/m.exec(text) || [])[1] || 'sin descripción';
        const mod = (/Suspected Mods?: (.*)$/m.exec(text) || [])[1];
        add('warn', 'Se cerró con error hace poco', `Motivo: ${description}.${mod && !/NONE|Unknown/i.test(mod) ? ` El sospechoso es el mod ${mod}.` : ''} Si se repite, probá sacar el último mod o plugin que instalaste.`, {
          kind: 'open-crash',
          file: last,
          label: 'Ver el informe',
        });
      }
    }
  } catch {
    // Nunca se cerró con error.
  }

  return results;
}

module.exports = { diagnose, freeDiskMb };
