// Pruebas automáticas de la interfaz: abre Bloque con una carpeta de datos de
// prueba (dos servers de mentira, sin tocar los de verdad), recorre las
// pestañas y ventanas y revisa que todo aparezca. No necesita internet para
// lo principal.
//
// Uso: npm run test:ui   (agregá --captura para guardar una imagen al final)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'bloque-ui-'));

function server(id, meta, files = {}) {
  const dir = path.join(data, 'servers', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bloque.json'), JSON.stringify({ id, port: 25565, ramMb: 2048, onlineMode: true, eulaAccepted: true, createdAt: new Date().toISOString(), ...meta }, null, 2));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
}

server('prueba-paper-aaaaaa', { name: 'Survival de prueba', type: 'paper', mcVersion: '1.21.4', releaseTime: '2024-12-03T10:12:57+00:00', javaMajor: 21 }, {
  'server.properties': 'level-name=world\nwhite-list=true\n',
  'whitelist.json': JSON.stringify([{ uuid: '00000000-0000-3000-8000-000000000001', name: 'Toinco' }]),
  'plugins/.keep': '',
});
server('prueba-fabric-bbbbbb', { name: 'Mods de prueba', type: 'fabric', mcVersion: '1.21.1', releaseTime: '2024-08-08T12:24:45+00:00', javaMajor: 21 }, { 'server.properties': 'level-name=world\n', 'mods/.keep': '' });
fs.writeFileSync(path.join(data, 'ajustes.json'), JSON.stringify({ wizardDone: true, tutorialsOff: true, sounds: false, keepInTray: false, shareAppUpdates: false }));

const electron = require(path.join(root, 'node_modules', 'electron'));
const shot = process.argv.includes('--captura') ? path.join(root, 'captura-pruebas.png') : '';
const out = spawnSync(electron, [root], {
  env: { ...process.env, BLOQUE_DATA_DIR: data, BLOQUE_UI_TEST: path.join(__dirname, 'ui-tests.js'), BLOQUE_SCREENSHOT: shot },
  encoding: 'utf8',
  timeout: 180000,
});
fs.rmSync(data, { recursive: true, force: true });
const line = String(out.stdout || '').split('\n').reverse().find((l) => l.startsWith('{'));
if (!line) {
  console.error('La app no devolvió resultados.');
  console.error(String(out.stderr || '').slice(-2000));
  process.exit(1);
}
const result = JSON.parse(line);
for (const entry of result.log) console.log(entry);
console.log(`\n${result.passed} bien, ${result.failed} mal`);
if (shot) console.log(`Captura: ${path.relative(root, shot)}`);
process.exit(result.failed ? 1 : 0);
