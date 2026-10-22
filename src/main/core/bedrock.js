const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { fetchJson, downloadFile } = require('./download');
const { ensureJava } = require('./java');

const execFileAsync = promisify(execFile);

// Mundos de Bedrock (celular, consola, Windows 10) con Chunker, el conversor
// gratuito de Hive: pasa un .mcworld a formato Java para usarlo en el server, y
// el mundo del server a .mcworld para jugarlo en Bedrock.

const RELEASES = 'https://api.github.com/repos/HiveGamesOSS/Chunker/releases/latest';

async function chunkerJar(dataDir, onProgress) {
  const dir = path.join(dataDir, 'cache', 'chunker');
  const existing = (await fs.promises.readdir(dir).catch(() => [])).find((n) => /^chunker-cli-.*\.jar$/.test(n));
  // Se busca una versión nueva como mucho una vez por semana.
  if (existing) {
    const stat = await fs.promises.stat(path.join(dir, existing));
    if (Date.now() - stat.mtimeMs < 7 * 24 * 3600 * 1000) return path.join(dir, existing);
  }
  let release;
  try {
    release = await fetchJson(RELEASES);
  } catch (err) {
    if (existing) return path.join(dir, existing);
    throw new Error(`No pude bajar Chunker: ${err.message}`);
  }
  const asset = (release.assets || []).find((a) => /^chunker-cli-[\d.]+\.jar$/.test(a.name));
  if (!asset) {
    if (existing) return path.join(dir, existing);
    throw new Error('No encontré Chunker en su página oficial.');
  }
  const dest = path.join(dir, asset.name);
  if (!fs.existsSync(dest)) {
    await downloadFile(asset.browser_download_url, dest, { onProgress: (received, total) => onProgress({ step: 'chunker', received, total }) });
    for (const name of await fs.promises.readdir(dir)) if (name !== asset.name && name.endsWith('.jar')) await fs.promises.rm(path.join(dir, name), { force: true });
  } else {
    await fs.promises.utimes(dest, new Date(), new Date());
  }
  return dest;
}

// Formatos que entiende Chunker (JAVA_1_21_5, BEDROCK_R26_60...).
async function formats(java, jar) {
  try {
    await execFileAsync(java, ['-jar', jar, '-f', '?', '-i', os.tmpdir(), '-o', os.tmpdir()], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
    return [];
  } catch (err) {
    const text = `${err.stdout || ''}${err.stderr || ''}`;
    return [...text.matchAll(/\b(JAVA|BEDROCK)_[\dR_]+\b/g)].map((m) => m[0]);
  }
}

function versionParts(format) {
  return format.replace(/^(JAVA|BEDROCK)_R?/, '').split('_').map(Number);
}

function compareParts(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  }
  return 0;
}

// El formato de Java que corresponde a la versión del server (o el más cercano
// anterior que conozca Chunker).
function javaFormat(list, mcVersion) {
  const want = String(mcVersion).split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const javas = list.filter((f) => f.startsWith('JAVA_')).sort((a, b) => compareParts(versionParts(a), versionParts(b)));
  let best = null;
  for (const f of javas) if (compareParts(versionParts(f), want) <= 0) best = f;
  return best || javas[javas.length - 1];
}

function newestBedrock(list) {
  return list.filter((f) => f.startsWith('BEDROCK_')).sort((a, b) => compareParts(versionParts(a), versionParts(b))).pop();
}

async function run(java, jar, input, format, output) {
  try {
    await execFileAsync(java, ['-Xmx3G', '-jar', jar, '-i', input, '-f', format, '-o', output], { timeout: 60 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    const tail = String(err.stdout || err.stderr || err.message).trim().split('\n').slice(-3).join(' ');
    throw new Error(`Chunker no pudo convertir el mundo: ${tail}`);
  }
}

// Busca dentro de una carpeta la que tiene el mundo de Bedrock (con db/ y level.dat).
async function findBedrockWorld(dir, depth = 3) {
  if (fs.existsSync(path.join(dir, 'db')) && fs.existsSync(path.join(dir, 'level.dat'))) return dir;
  if (depth <= 0) return null;
  for (const entry of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === '__MACOSX') continue;
    const found = await findBedrockWorld(path.join(dir, entry.name), depth - 1);
    if (found) return found;
  }
  return null;
}

// .mcworld → carpeta de mundo de Java. Devuelve la carpeta (temporal) convertida.
async function importMcworld(dataDir, file, mcVersion, onProgress = () => {}) {
  const jar = await chunkerJar(dataDir, onProgress);
  const java = await ensureJava(dataDir, 21);
  const work = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bloque-bedrock-'));
  const input = path.join(work, 'entrada');
  const output = path.join(work, 'mundo');
  await fs.promises.mkdir(input);
  onProgress({ step: 'bedrock-unzip' });
  if (fs.statSync(file).isDirectory()) await fs.promises.cp(file, input, { recursive: true });
  else await execFileAsync('tar', ['-x', '-f', file, '-C', input]);
  const world = await findBedrockWorld(input);
  if (!world) throw new Error('Ese archivo no tiene un mundo de Bedrock adentro (falta la carpeta db).');
  const list = await formats(java, jar);
  const format = javaFormat(list, mcVersion);
  if (!format) throw new Error('Chunker no sabe convertir a esta versión de Minecraft.');
  onProgress({ step: 'bedrock-convert' });
  await run(java, jar, world, format, output);
  return { dir: output, cleanup: () => fs.promises.rm(work, { recursive: true, force: true }) };
}

// Carpeta de mundo de Java → .mcworld.
async function exportMcworld(dataDir, javaWorldDir, dest, onProgress = () => {}) {
  const jar = await chunkerJar(dataDir, onProgress);
  const java = await ensureJava(dataDir, 21);
  const work = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bloque-bedrock-'));
  try {
    const output = path.join(work, 'bedrock');
    const list = await formats(java, jar);
    const format = newestBedrock(list);
    if (!format) throw new Error('Chunker no tiene un formato de Bedrock disponible.');
    onProgress({ step: 'bedrock-convert' });
    await run(java, jar, javaWorldDir, format, output);
    onProgress({ step: 'bedrock-zip' });
    // Un .mcworld es un zip con el contenido del mundo en la raíz.
    await execFileAsync('tar', ['-c', '-f', dest, '--format', 'zip', '-C', output, '.'], { maxBuffer: 16 * 1024 * 1024 });
    return { path: dest, format };
  } finally {
    await fs.promises.rm(work, { recursive: true, force: true });
  }
}

module.exports = { importMcworld, exportMcworld, javaFormat, newestBedrock, formats };
