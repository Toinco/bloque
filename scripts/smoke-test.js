// Prueba rápida del núcleo sin abrir la app: lista versiones, crea un server de
// cada tipo en una carpeta temporal y comprueba que Java lo arranca hasta el
// punto en que Minecraft pide aceptar el EULA (la prueba no lo acepta). Las
// versiones anteriores a la 1.7.10 no tienen EULA: ahí espera a que termine de
// arrancar y lo apaga.
//
// Uso: node scripts/smoke-test.js [vanilla|paper|fabric] [versión]

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { ServerStore, JAR_FILE } = require('../src/main/core/servers');
const { listVersions } = require('../src/main/core/versions');
const { ensureJava } = require('../src/main/core/java');
const { launchArgs } = require('../src/main/core/runner');

function runUntilEula(java, dir, meta) {
  return new Promise((resolve) => {
    const proc = spawn(java, ['-Xmx2048M', ...launchArgs(meta)], { cwd: dir });
    let output = '';
    let stopping = false;
    const onData = (chunk) => {
      output += chunk;
      if (!stopping && /Done \(\d/.test(output)) {
        stopping = true;
        proc.stdin.write('stop\n');
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    const timer = setTimeout(() => proc.kill(), 180000);
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

async function main() {
  const onlyType = process.argv[2];
  const onlyVersion = process.argv[3];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloque-test-'));
  const store = new ServerStore(dataDir);
  let failed = false;

  for (const type of onlyType ? [onlyType] : ['vanilla', 'paper', 'fabric', 'forge', 'neoforge']) {
    const versions = await listVersions(type);
    const version = onlyVersion || versions.find((v) => v.stable).id;
    console.log(`\n[${type}] ${versions.length} versiones, probando ${version}`);

    let lastStep = '';
    const meta = await store.create({ name: `Prueba ${type}`, type, mcVersion: version, ramMb: 2048 }, (p) => {
      if (p.step !== lastStep) {
        lastStep = p.step;
        console.log(`  paso: ${p.step}`);
      }
    });
    const dir = store.dir(meta.id);
    console.log(`  creado: Java ${meta.javaMajor}, arranque ${JSON.stringify(meta.launch || { jar: JAR_FILE })}`);

    const java = await ensureJava(dataDir, meta.javaMajor);
    const { code, output } = await runUntilEula(java, dir, meta);
    const askedEula = /eula/i.test(output) && fs.existsSync(path.join(dir, 'eula.txt'));
    const started = /Done \(\d/.test(output);
    const result = askedEula ? 'OK, llegó hasta el pedido de EULA' : started ? 'OK, arrancó completo (versión sin EULA)' : `FALLÓ (código ${code})`;
    console.log(`  arranque: ${result}`);
    if (!askedEula && !started) {
      failed = true;
      console.log(output.split('\n').slice(-15).join('\n'));
    }
  }

  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
