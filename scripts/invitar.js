// Maneja quién puede usar Bloque (acceso.json en el repo privado bloque-releases).
//
//   npm run invitar -- "Nombre"   crea un código para esa persona
//   npm run quitar -- "Nombre"    le quita el acceso (su Bloque se bloquea)
//   npm run invitados             lista quién tiene acceso
//
// En el repo solo queda la huella de cada código. Los códigos en sí se guardan
// en esta compu en invitaciones.local.json (no se sube), por si hay que reenviarlos.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { codeHash, newCode } = require('../src/main/core/github');
const { bloqueGithub } = require('../package.json');

const root = path.join(__dirname, '..');
const LOCAL = path.join(root, 'invitaciones.local.json');
const URL = `repos/${bloqueGithub.releases}/contents/acceso.json`;

const read = (file, empty) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : empty);
const gh = (args, input) => execFileSync('gh', args, { cwd: root, input, stdio: ['pipe', 'pipe', 'inherit'], encoding: 'utf8' });

// acceso.json se lee y se escribe directo en GitHub.
const remote = JSON.parse(gh(['api', URL]));
const data = JSON.parse(Buffer.from(remote.content, 'base64').toString('utf8'));

function publish(message) {
  const body = { message, sha: remote.sha, content: Buffer.from(`${JSON.stringify(data, null, 2)}\n`).toString('base64') };
  gh(['api', '-X', 'PUT', URL, '--input', '-'], JSON.stringify(body));
}

const [action, ...rest] = process.argv.slice(2);
const name = rest.join(' ').trim();
const local = read(LOCAL, {});
const same = (i) => i.nombre.toLowerCase() === name.toLowerCase();

if (action === 'invitar') {
  if (!name) throw new Error('Decí a quién: npm run invitar -- "Nombre"');
  if (data.invitados.some(same)) throw new Error(`${name} ya tiene código. Para darle uno nuevo: npm run quitar -- "${name}" y después invitalo de nuevo.`);
  const code = newCode();
  data.invitados.push({ nombre: name, hash: codeHash(code), desde: new Date().toISOString().slice(0, 10) });
  local[name] = code;
  fs.writeFileSync(LOCAL, `${JSON.stringify(local, null, 2)}\n`);
  publish(`Acceso: invitar a ${name}`);
  console.log(`\nCódigo de ${name}:  ${code}\n\nPasáselo junto con la app. Lo pone una sola vez al abrir Bloque.`);
} else if (action === 'quitar') {
  if (!data.invitados.some(same)) throw new Error(`No hay nadie invitado con el nombre "${name}".`);
  data.invitados = data.invitados.filter((i) => !same(i));
  delete local[Object.keys(local).find((k) => k.toLowerCase() === name.toLowerCase())];
  fs.writeFileSync(LOCAL, `${JSON.stringify(local, null, 2)}\n`);
  publish(`Acceso: quitar a ${name}`);
  console.log(`${name} ya no puede usar Bloque (se le bloquea en unos minutos, o al volver a abrirla).`);
} else {
  if (!data.invitados.length) console.log('Todavía no invitaste a nadie: npm run invitar -- "Nombre"');
  for (const i of data.invitados) console.log(`  ${i.nombre.padEnd(20)} ${local[i.nombre] || '(código en otra compu)'}   desde ${i.desde}`);
}
