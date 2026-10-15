const fs = require('fs');
const path = require('path');

// Historial de lo que pasó en cada server: quién lo prendió y lo apagó, quién
// entró, backups, cambios de versión. Se guarda una línea JSON por evento.
//
// En los servers compartidos, cada compu escribe además su propio archivo en
// la carpeta compartida (actividad/<compu>.jsonl): así nunca hay dos compus
// escribiendo el mismo archivo, y al leer se juntan todos.

const MAX_READ = 400;
const MAX_FILE_BYTES = 512 * 1024;

async function readLines(file) {
  try {
    const text = await fs.promises.readFile(file, 'utf8');
    return text
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

// Si el archivo crece mucho, se queda con la segunda mitad.
async function trim(file) {
  try {
    const stat = await fs.promises.stat(file);
    if (stat.size < MAX_FILE_BYTES) return;
    const lines = (await fs.promises.readFile(file, 'utf8')).split('\n').filter(Boolean);
    await fs.promises.writeFile(file, `${lines.slice(Math.floor(lines.length / 2)).join('\n')}\n`);
  } catch {
    // Sin archivo todavía.
  }
}

class Activity {
  constructor(dataDir, machine) {
    this.root = path.join(dataDir, 'actividad');
    this.machine = machine; // async () => { id, name }
  }

  localFile(id) {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error('Identificador de server inválido.');
    return path.join(this.root, `${id}.jsonl`);
  }

  sharedFile(meta, machineId) {
    return path.join(meta.shared.folder, 'actividad', `${machineId}.jsonl`);
  }

  async log(meta, type, details = {}) {
    if (!meta) return;
    const me = await this.machine();
    const entry = { at: new Date().toISOString(), type, by: me.name, ...details };
    const line = `${JSON.stringify(entry)}\n`;
    const files = [this.localFile(meta.id)];
    if (meta.shared && meta.shared.folder && fs.existsSync(meta.shared.folder)) files.push(this.sharedFile(meta, me.id));
    for (const file of files) {
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.appendFile(file, line);
        await trim(file);
      } catch {
        // Si la carpeta compartida no está, queda al menos el registro local.
      }
    }
    return entry;
  }

  async list(meta) {
    let entries = await readLines(this.localFile(meta.id));
    if (meta.shared && meta.shared.folder) {
      const dir = path.join(meta.shared.folder, 'actividad');
      let names = [];
      try {
        names = await fs.promises.readdir(dir);
      } catch {
        names = [];
      }
      const me = await this.machine();
      for (const name of names) {
        // Lo propio ya está en el archivo local.
        if (!name.endsWith('.jsonl') || name === `${me.id}.jsonl`) continue;
        entries = entries.concat(await readLines(path.join(dir, name)));
      }
    }
    return entries.sort((a, b) => b.at.localeCompare(a.at)).slice(0, MAX_READ);
  }
}

module.exports = { Activity };
