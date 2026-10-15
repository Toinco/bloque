// Deja la versión recién armada de Bloque (npm run dist:mac / dist:win) en una
// carpeta compartida, para que las compus de los amigos se actualicen solas.
//
// Uso: npm run publish-update -- "/ruta/a/la/carpeta/compartida"

const fs = require('fs');
const path = require('path');
const { publishBuild } = require('../src/main/core/updater');
const { version } = require('../package.json');

const BUILDS = [
  ['darwin-arm64', 'dist/mac-arm64/Bloque.app'],
  ['darwin-x64', 'dist/mac/Bloque.app'],
  ['win32-x64', 'dist/win-unpacked'],
];

async function main() {
  const folder = process.argv[2];
  if (!folder || !fs.existsSync(folder)) throw new Error('Pasá la carpeta compartida: npm run publish-update -- "/ruta/a/la/carpeta"');
  const root = path.join(__dirname, '..');
  for (const [key, rel] of BUILDS) {
    const appPath = path.join(root, rel);
    if (!fs.existsSync(appPath)) {
      console.log(`  ${key}: no está armada (${rel}), la salteo`);
      continue;
    }
    const done = await publishBuild(folder, { version, key, appPath, by: 'Thiago (publicación manual)' });
    console.log(`  ${key}: ${done ? `publicada la ${version}` : 'ya estaba esa versión o una más nueva'}`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
