const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { fetchJson, downloadFile } = require('./download');

const execFileAsync = promisify(execFile);

const ADOPTIUM_OS = { darwin: 'mac', win32: 'windows', linux: 'linux' };
const ADOPTIUM_ARCH = { arm64: 'aarch64', x64: 'x64' };
const ZULU_OS = { darwin: 'macos', win32: 'windows', linux: 'linux' };
const ZULU_ARCH = { arm64: 'aarch64', x64: 'x64' };

// Java 16 nunca tuvo versión estable de larga duración; lo que pedía Java 16
// (Minecraft 1.17) corre igual con Java 17.
function normalizeMajor(major) {
  return major === 16 ? 17 : major;
}

async function findJavaBinary(dir) {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  const queue = [dir];
  while (queue.length) {
    const current = queue.shift();
    let entries;
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) queue.push(full);
      else if (entry.name === exe && path.basename(current) === 'bin') return full;
    }
  }
  return null;
}

async function adoptiumPackage(major) {
  const os = ADOPTIUM_OS[process.platform];
  const arch = ADOPTIUM_ARCH[process.arch];
  if (!os || !arch) return null;
  const url = `https://api.adoptium.net/v3/assets/latest/${major}/hotspot?architecture=${arch}&image_type=jre&os=${os}&vendor=eclipse`;
  const assets = await fetchJson(url).catch(() => []);
  const pkg = assets[0] && assets[0].binary && assets[0].binary.package;
  return pkg ? { url: pkg.link, sha256: pkg.checksum, name: pkg.name } : null;
}

// Adoptium no publica todas las combinaciones (por ejemplo Java 8 para Mac con
// Apple Silicon), así que Zulu queda como segunda fuente.
async function zuluPackage(major) {
  const os = ZULU_OS[process.platform];
  const arch = ZULU_ARCH[process.arch];
  if (!os || !arch) return null;
  const archive = process.platform === 'win32' ? 'zip' : 'tar.gz';
  const url =
    `https://api.azul.com/metadata/v1/zulu/packages/?java_version=${major}&os=${os}&arch=${arch}` +
    `&archive_type=${archive}&java_package_type=jre&javafx_bundled=false&latest=true&release_status=ga&availability_types=CA`;
  const packages = await fetchJson(url).catch(() => []);
  return packages[0] ? { url: packages[0].download_url, name: packages[0].name } : null;
}

const inFlight = new Map();

// Devuelve la ruta al ejecutable de Java de esa versión, descargándolo la primera vez.
function ensureJava(dataDir, requestedMajor, onProgress) {
  const major = normalizeMajor(requestedMajor);
  const key = `${dataDir}:${major}`;
  if (!inFlight.has(key)) {
    inFlight.set(
      key,
      installJava(dataDir, major, onProgress).finally(() => inFlight.delete(key)),
    );
  }
  return inFlight.get(key);
}

async function installJava(dataDir, major, onProgress) {
  const home = path.join(dataDir, 'java', `${major}-${process.platform}-${process.arch}`);
  const existing = await findJavaBinary(home);
  if (existing) return existing;

  const pkg = (await adoptiumPackage(major)) || (await zuluPackage(major));
  if (!pkg) {
    throw new Error(`No encontré Java ${major} para este sistema (${process.platform} ${process.arch}).`);
  }

  const archive = path.join(dataDir, 'java', pkg.name);
  await downloadFile(pkg.url, archive, { sha256: pkg.sha256, onProgress });

  const staging = `${home}.tmp`;
  await fs.promises.rm(staging, { recursive: true, force: true });
  await fs.promises.mkdir(staging, { recursive: true });
  try {
    // El tar del sistema (también en Windows 10 o más nuevo) abre tanto .tar.gz como .zip.
    await execFileAsync('tar', ['-xf', archive, '-C', staging]);
    await fs.promises.rm(home, { recursive: true, force: true });
    await fs.promises.rename(staging, home);
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true });
    await fs.promises.rm(archive, { force: true });
  }

  const binary = await findJavaBinary(home);
  if (!binary) throw new Error(`Java ${major} se descargó pero no encontré su ejecutable.`);
  return binary;
}

module.exports = { ensureJava };
