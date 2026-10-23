// Publica la versión recién armada de Bloque en el repo privado bloque-releases
// (solo las apps armadas; el código va a su propio repo).
// Las apps de los invitados la encuentran ahí y se actualizan solas.
//
// Uso:
//   1. Subí el número de "version" en package.json (ej. 0.4.0 → 0.4.1).
//   2. npm run release -- "Qué cambió en esta versión"
//
// "npm run release" arma Mac y Windows y después corre este script.
// Las versiones con guion ("0.5.0-beta.1") salen como beta: solo las ven
// los que eligieron el canal beta en Ajustes.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { publishBuild } = require('../src/main/core/updater');
const { version, bloqueGithub } = require('../package.json');

const root = path.join(__dirname, '..');
const BUILDS = [
  ['darwin-arm64', 'dist/mac-arm64/Bloque.app'],
  ['darwin-x64', 'dist/mac/Bloque.app'],
  ['win32-x64', 'dist/win-unpacked'],
];
const INSTALLERS = [`Bloque-${version}-arm64.dmg`, `Bloque-${version}.dmg`, `Bloque-${version}-instalador.exe`];

const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' }).trim();

async function main() {
  const repo = bloqueGithub && bloqueGithub.releases;
  if (!repo) throw new Error('Falta "bloqueGithub.releases" en package.json.');
  const tag = `v${version}`;
  const exists = (() => {
    try {
      run('gh', ['release', 'view', tag, '--repo', repo]);
      return true;
    } catch {
      return false;
    }
  })();
  if (exists) throw new Error(`La versión ${version} ya está publicada. Subí el número de "version" en package.json.`);

  // El código de esta versión va a su repo (Toinco/bloque).
  if (run('git', ['status', '--porcelain'])) {
    run('git', ['add', '-A']);
    run('git', ['commit', '-m', `Bloque ${version}`]);
  }
  run('git', ['push', 'origin', 'HEAD']);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bloque-release-'));
  const files = [];
  for (const [key, rel] of BUILDS) {
    const appPath = path.join(root, rel);
    if (!fs.existsSync(appPath)) {
      console.log(`  ${key}: no está armada (${rel}), la salteo`);
      continue;
    }
    // Revisa que lo armado sea esta versión y no una vieja.
    await publishBuild(tmp, { version, key, appPath, by: 'GitHub' });
    const zip = path.join(tmp, 'bloque-app', `Bloque-${version}-${key}.zip`);
    if (fs.existsSync(zip)) files.push(zip);
    console.log(`  ${key}: lista`);
  }
  if (!files.length) throw new Error('No hay nada armado. Corré "npm run release" (arma Mac y Windows y publica).');
  for (const name of INSTALLERS) {
    const file = path.join(root, 'dist', name);
    if (fs.existsSync(file)) files.push(file);
  }

  const notes = process.argv.slice(2).join(' ').trim() || `Bloque ${version}`;
  const args = ['release', 'create', tag, ...files, '--repo', repo, '--title', `Bloque ${version}`, '--notes', notes, '--target', 'main'];
  if (version.includes('-')) args.push('--prerelease');
  console.log(`Subiendo ${files.length} archivos a GitHub…`);
  console.log(run('gh', args));
  fs.rmSync(tmp, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
