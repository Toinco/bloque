// Compila los plugins de Bloque para Paper, Purpur y Folia (BloqueChat: filtro
// de palabras y silenciados; BloqueTexturas: varios packs de texturas) y los
// deja en bin/plugins, que va dentro de la app. Con un nombre, compila solo ese:
// npm run build-plugin -- BloqueTexturas
//
// Hace falta un JDK (no alcanza con el Java que baja la app): pasá la carpeta
// con JAVA_HOME=/ruta/al/jdk npm run build-plugin
//
// Se compila para Java 8 contra clases mínimas de Bukkit (plugin/*/stubs),
// así anda en cualquier Paper desde la 1.13.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');

function tool(name) {
  const home = process.env.JAVA_HOME;
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  if (home && fs.existsSync(path.join(home, 'bin', exe))) return path.join(home, 'bin', exe);
  return exe;
}

function javaFiles(dir) {
  const list = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) list.push(...javaFiles(full));
    else if (entry.name.endsWith('.java')) list.push(full);
  }
  return list;
}

const names = process.argv.length > 2 ? process.argv.slice(2) : fs.readdirSync(path.join(root, 'plugin')).filter((n) => !n.startsWith('.'));
for (const name of names) {
  const src = path.join(root, 'plugin', name);
  const out = path.join(root, 'bin', 'plugins', `${name}.jar`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bloqueplugin-'));
  try {
    const stubs = path.join(work, 'stubs');
    const classes = path.join(work, 'classes');
    fs.mkdirSync(stubs);
    fs.mkdirSync(classes);
    execFileSync(tool('javac'), ['--release', '8', '-nowarn', '-d', stubs, ...javaFiles(path.join(src, 'stubs'))], { stdio: 'inherit' });
    execFileSync(tool('javac'), ['--release', '8', '-nowarn', '-encoding', 'UTF-8', '-cp', stubs, '-d', classes, ...javaFiles(path.join(src, 'src'))], { stdio: 'inherit' });
    fs.copyFileSync(path.join(src, 'plugin.yml'), path.join(classes, 'plugin.yml'));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.rmSync(out, { force: true });
    execFileSync(tool('jar'), ['cf', out, '-C', classes, '.'], { stdio: 'inherit' });
    console.log(`Listo: ${path.relative(root, out)}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
