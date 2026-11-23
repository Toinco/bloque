const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { resolveServerJar } = require('./versions');
const { downloadFile } = require('./download');
const { ensureJava } = require('./java');
const { setProperties } = require('./servers');
const region = require('./region');
const png = require('./png');
const nbt = require('./nbt');
const { spawnOf } = require('./warmup');

// Vista previa de una semilla: genera un mundo de prueba con el server oficial
// en una carpeta aparte (un cuadrado de 384 bloques alrededor del centro), lo
// dibuja y lo borra. Tarda entre medio minuto y un par de minutos.

const RADIUS = 192;
const SINCE = Date.parse('2019-04-23T00:00:00Z'); // 1.14: existe /forceload

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function levelTypeValue(releaseTime, type) {
  const t = releaseTime ? Date.parse(releaseTime) : Infinity;
  if (t >= Date.parse('2022-06-07T00:00:00Z')) return `minecraft:${type}`;
  return { normal: 'default', flat: 'flat', large_biomes: 'largeBiomes', amplified: 'amplified' }[type] || 'default';
}

async function readSeed(worldDir) {
  try {
    const wgs = await nbt.readFile(path.join(worldDir, 'data', 'minecraft', 'world_gen_settings.dat'));
    if (wgs.data && wgs.data.seed !== undefined) return String(wgs.data.seed);
  } catch {
    // Versión anterior a la 26.
  }
  try {
    const level = await nbt.readFile(path.join(worldDir, 'level.dat'));
    const data = level.Data || {};
    if (data.WorldGenSettings && data.WorldGenSettings.seed !== undefined) return String(data.WorldGenSettings.seed);
    if (data.RandomSeed !== undefined) return String(data.RandomSeed);
  } catch {
    // Sin level.dat.
  }
  return null;
}

class SeedPreview {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.proc = null;
    this.cancelled = false;
  }

  cancel() {
    this.cancelled = true;
    if (this.proc) this.proc.kill();
  }

  async run({ mcVersion, seed, levelType = 'normal' }, onProgress = () => {}) {
    if (this.proc) throw new Error('Ya se está generando una vista previa.');
    this.cancelled = false;
    onProgress({ step: 'seed-jar' });
    const jar = await resolveServerJar('vanilla', mcVersion);
    if (jar.releaseTime && Date.parse(jar.releaseTime) < SINCE) throw new Error('La vista previa funciona desde Minecraft 1.14.');
    const jarFile = path.join(this.dataDir, 'cache', 'vanilla', `${mcVersion}.jar`);
    if (!fs.existsSync(jarFile)) await downloadFile(jar.url, jarFile, { sha1: jar.sha1, onProgress: (received, total) => onProgress({ step: 'jar', received, total }) });
    const java = await ensureJava(this.dataDir, jar.javaMajor, (received, total) => onProgress({ step: 'java', received, total }));

    const dir = path.join(this.dataDir, 'vista-previa', crypto.randomBytes(4).toString('hex'));
    await fs.promises.mkdir(dir, { recursive: true });
    try {
      // Esta vista previa se pide desde un server cuyo EULA ya aceptó la persona.
      await fs.promises.writeFile(path.join(dir, 'eula.txt'), 'eula=true\n');
      await setProperties(path.join(dir, 'server.properties'), {
        'server-port': await freePort(),
        'server-ip': '127.0.0.1',
        'online-mode': false,
        'white-list': true,
        'level-seed': String(seed || '').replace(/[\r\n]/g, ''),
        'level-type': levelTypeValue(jar.releaseTime, levelType),
        'view-distance': 2,
        'simulation-distance': 2,
        'spawn-protection': 0,
        'max-players': 1,
        'generate-structures': true,
        motd: 'Vista previa de Bloque',
      });
      onProgress({ step: 'seed-start' });
      await this.generate(java, dir, jarFile, onProgress);
      if (this.cancelled) return null;
      onProgress({ step: 'seed-draw' });
      const worldDir = path.join(dir, 'world');
      const dimDir = region.dimensionDir(dir, 'world', 'overworld');
      if (!dimDir) throw new Error('El server no generó el mundo.');
      const size = RADIUS * 2;
      const out = Buffer.alloc(size * size * 4);
      for (const [rx, rz] of [[-1, -1], [0, -1], [-1, 0], [0, 0]]) {
        const file = path.join(dimDir, 'region', `r.${rx}.${rz}.mca`);
        if (!fs.existsSync(file)) continue;
        const { rgba } = await region.renderRegion(file);
        // Copia la parte de la región que cae dentro del cuadrado.
        for (let z = 0; z < 512; z++) {
          const wz = rz * 512 + z;
          if (wz < -RADIUS || wz >= RADIUS) continue;
          for (let x = 0; x < 512; x++) {
            const wx = rx * 512 + x;
            if (wx < -RADIUS || wx >= RADIUS) continue;
            const src = (z * 512 + x) * 4;
            const dst = ((wz + RADIUS) * size + (wx + RADIUS)) * 4;
            rgba.copy(out, dst, src, src + 4);
          }
        }
      }
      let spawn = { x: 0, z: 0 };
      try {
        spawn = spawnOf(await nbt.readFile(path.join(worldDir, 'level.dat')));
      } catch {
        // Queda en el centro.
      }
      return {
        image: `data:image/png;base64,${png.encode(out, size, size).toString('base64')}`,
        size,
        spawn: { x: Math.round(spawn.x), z: Math.round(spawn.z) },
        seed: (await readSeed(worldDir)) || String(seed || ''),
      };
    } finally {
      this.proc = null;
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  generate(java, dir, jarFile, onProgress) {
    return new Promise((resolve, reject) => {
      const proc = spawn(java, ['-Xmx2G', '-jar', jarFile, 'nogui'], { cwd: dir });
      proc.stdin.on('error', () => {});
      this.proc = proc;
      let ready = false;
      let finished = false;
      let output = '';
      const send = (cmd) => proc.stdin.write(`${cmd}\n`);
      const timer = setTimeout(() => proc.kill(), 6 * 60 * 1000);
      const onData = async (chunk) => {
        output = (output + chunk).slice(-20000);
        if (ready || !/Done \(\d/.test(output)) return;
        ready = true;
        onProgress({ step: 'seed-generate' });
        // Carga (y genera) los chunks alrededor del centro: de a 144 por comando.
        const r = RADIUS;
        send(`forceload add ${-r} ${-r} -1 -1`);
        send(`forceload add 0 ${-r} ${r - 1} -1`);
        send(`forceload add ${-r} 0 -1 ${r - 1}`);
        send(`forceload add 0 0 ${r - 1} ${r - 1}`);
        const wanted = ((r * 2) / 16) ** 2;
        let last = -1;
        let stable = 0;
        const started = Date.now();
        while (!this.cancelled && Date.now() - started < 150000) {
          await new Promise((res) => setTimeout(res, 3000));
          send('save-all flush');
          await new Promise((res) => setTimeout(res, 1500));
          const count = await this.countFull(dir);
          onProgress({ step: 'seed-generate', received: Math.min(count, wanted), total: wanted });
          if (count >= wanted * 0.97) break;
          stable = count === last ? stable + 1 : 0;
          last = count;
          if (stable >= 4) break;
        }
        finished = true;
        send('stop');
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', (c) => {
        output = (output + c).slice(-20000);
      });
      proc.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.on('close', () => {
        clearTimeout(timer);
        if (this.cancelled) return resolve();
        if (!ready || !finished) return reject(new Error(`El server de prueba se cerró antes de terminar: ${output.trim().split('\n').slice(-2).join(' ')}`));
        return resolve();
      });
    });
  }

  async countFull(dir) {
    const dimDir = region.dimensionDir(dir, 'world', 'overworld');
    if (!dimDir) return 0;
    let count = 0;
    for (const reg of await region.listRegions(path.join(dimDir, 'region'))) {
      const buf = await fs.promises.readFile(reg.file).catch(() => null);
      if (!buf || buf.length < 8192) continue;
      for (const loc of region.locations(buf)) {
        if (!loc) continue;
        const chunk = region.readChunk(buf, loc, reg.file);
        if (chunk && region.columns(chunk)) count++;
      }
    }
    return count;
  }
}

// Semillas al azar: números largos como los que elige el juego.
function randomSeed() {
  return String(crypto.randomBytes(8).readBigInt64BE());
}

module.exports = { SeedPreview, randomSeed, readSeed };
