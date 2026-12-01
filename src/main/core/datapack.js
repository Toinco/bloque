const fs = require('fs');
const path = require('path');

// Datapack propio de Bloque ("bloque"), que la app arma dentro del mundo. No
// hace falta ningún plugin ni mod: funciona en cualquier server desde la 1.13.
//
// - Zonas protegidas: quien entra a una zona sin permiso pasa a modo aventura
//   (puede mirar y abrir puertas, pero no romper ni poner bloques) y vuelve a
//   supervivencia al salir.
// - Logros del grupo: aparecen en el juego como los logros comunes, con su
//   propia pestaña. Algunos los da el juego solo (matar al dragón) y otros los
//   da la app (horas jugadas).

const { readSpawn } = require('./warmup');

const NAME = 'bloque';
const released = (meta) => (meta.releaseTime ? Date.parse(meta.releaseTime) : Infinity);
const since = (meta, date) => released(meta) >= Date.parse(date);

// Se sube cada vez que cambia cómo se escribe el datapack: si en una versión
// de Minecraft no cargaba, se vuelve a probar con la versión nueva de Bloque.
const REVISION = 3;

function supported(meta) {
  const off = meta.datapackOff;
  if (off && off.mcVersion === meta.mcVersion && off.revision === REVISION) return false;
  return since(meta, '2017-12-01') && meta.type !== 'velocity'; // 1.13
}

// ¿El server no arrancó por culpa de este datapack? (Minecraft se niega a
// cargar el mundo si un logro o función está mal escrito.)
function brokeStartup(lines) {
  const text = lines.map((l) => l.text).join('\n');
  return /pack file\/bloque/.test(text) && /Failed to load (datapacks|registries)/.test(text);
}

async function remove(worldDir) {
  await fs.promises.rm(path.join(worldDir, 'datapacks', NAME), { recursive: true, force: true });
}

// Número de formato de datapack según la versión de Minecraft.
const FORMATS = [
  ['2025-09-30', null], // 1.21.9 en adelante: min_format / max_format
  ['2025-06-30', 81],
  ['2025-06-17', 80],
  ['2025-03-25', 71],
  ['2024-12-03', 61],
  ['2024-10-22', 57],
  ['2024-06-13', 48],
  ['2024-04-23', 41],
  ['2023-12-05', 26],
  ['2023-09-21', 18],
  ['2023-06-07', 15],
  ['2023-03-14', 12],
  ['2022-06-07', 10],
  ['2022-02-28', 9],
  ['2021-11-30', 8],
  ['2021-06-08', 7],
  ['2020-08-11', 6],
  ['2019-12-10', 5],
  ['2017-12-01', 4],
];

function mcmeta(meta) {
  const description = 'Zonas protegidas y logros del grupo (lo arma Bloque)';
  const t = released(meta);
  const entry = FORMATS.find(([date]) => t >= Date.parse(date)) || FORMATS[FORMATS.length - 1];
  if (entry[1] === null) return { pack: { description, min_format: 88, max_format: 9999 } };
  const pack = { pack_format: entry[1], description };
  if (t >= Date.parse('2023-09-21')) pack.supported_formats = { min_inclusive: entry[1], max_inclusive: 9999 };
  return { pack };
}

// ---------- Zonas ----------

function cleanName(name) {
  return String(name || '').replace(/[^A-Za-z0-9_.]/g, '');
}

function zoneSelector(zone, extra = '') {
  const x = Math.min(zone.x1, zone.x2);
  const z = Math.min(zone.z1, zone.z2);
  const dx = Math.abs(zone.x2 - zone.x1);
  const dz = Math.abs(zone.z2 - zone.z1);
  const allowed = (zone.allowed || []).map(cleanName).filter(Boolean).map((n) => `,name=!${n}`).join('');
  return `@a[x=${Math.round(x)},y=-2048,z=${Math.round(z)},dx=${Math.round(dx)},dy=4096,dz=${Math.round(dz)}${allowed}${extra}]`;
}

// Cerrar el Nether o el End: quien entre (o ya esté ahí) vuelve al mundo normal.
// Se prende y se apaga con un marcador, sin recargar nada. En creativo y
// espectador se puede pasar igual (para que los admins lo arreglen).
const DIMS = [
  ['nether', 'minecraft:the_nether', 'El Nether está cerrado'],
  ['end', 'minecraft:the_end', 'El End está cerrado'],
];

function dimensionTick() {
  return ['execute in minecraft:overworld run tag @a[distance=0..,tag=bloque_sale] remove bloque_sale'].concat(DIMS.map(([key, dim]) => `execute if score #${key} bloque_dim matches 1 in ${dim} as @a[distance=0..,gamemode=!creative,gamemode=!spectator] run function bloque:cerrar_${key}`));
}

function dimensionFunctions(spawn) {
  const x = Math.round((spawn && spawn.x) || 0);
  const z = Math.round((spawn && spawn.z) || 0);
  return Object.fromEntries(
    DIMS.map(([key, dim, text]) => [
      `cerrar_${key}`,
      [
        `# ${text} (lo arma Bloque: no editar a mano)`,
        // Del Nether se vuelve al lugar que corresponde, como por un portal. Si
        // ahí no hay dónde pararse (sigue acá en la vuelta siguiente), o es el
        // End, al spawn del mundo.
        `execute ${key === 'nether' ? 'if entity @s[tag=bloque_sale] ' : ''}in minecraft:overworld run spreadplayers ${x} ${z} 0 48 false @s`,
        ...(key === 'nether' ? ['execute unless entity @s[tag=bloque_sale] at @s in minecraft:overworld run spreadplayers ~ ~ 0 12 false @s', 'tag @s add bloque_sale'] : []),
        `title @s actionbar {"text":"${text}","color":"red"}`,
      ].join('\n') + '\n',
    ]),
  );
}

function dimensionCommands(closed = {}) {
  const score = (key) => `scoreboard players set #${key} bloque_dim ${closed[key] ? 1 : 0}`;
  return [
    'scoreboard objectives add bloque_dim dummy',
    score('nether'),
    score('end'),
    // Desde la 1.21.9 el juego también puede apagar los portales al Nether.
    `gamerule allowEnteringNetherUsingPortals ${!closed.nether}`,
    `gamerule allow_entering_nether_using_portals ${!closed.nether}`,
  ];
}

function tickFunction(zones) {
  const lines = ['# Zonas protegidas (lo arma Bloque: no editar a mano)', 'tag @a remove bloque_zona'];
  for (const zone of zones) lines.push(`execute as ${zoneSelector(zone)} run tag @s add bloque_zona`);
  lines.push(
    'tag @a[tag=bloque_zona,gamemode=survival] add bloque_protegido',
    'gamemode adventure @a[tag=bloque_zona,tag=bloque_protegido,gamemode=survival]',
    'gamemode survival @a[tag=bloque_protegido,tag=!bloque_zona,gamemode=adventure]',
    'tag @a[tag=bloque_protegido,tag=!bloque_zona] remove bloque_protegido',
    ...dimensionTick(),
  );
  return `${lines.join('\n')}\n`;
}

// ---------- Logros ----------

function itemsPredicate(meta, item) {
  if (since(meta, '2024-04-23')) return { items: `minecraft:${item}` };
  if (since(meta, '2021-06-08')) return { items: [`minecraft:${item}`] };
  return { item: `minecraft:${item}` };
}

// Qué bicho mató el jugador. El formato cambió varias veces (copiado de los
// logros del propio juego en cada versión). Si está mal escrito, el server no
// arranca con el mundo ya creado.
function killed(meta, mob) {
  const id = `minecraft:${mob}`;
  if (since(meta, '2026-09-15')) return { type: 'minecraft:entity_properties', entity: 'this', predicate: { 'minecraft:entity_type': id } }; // 26.3
  if (since(meta, '2026-06-16')) return [{ condition: 'minecraft:entity_properties', entity: 'this', predicate: { 'minecraft:entity_type': id } }]; // 26.2
  if (since(meta, '2020-06-23')) return [{ condition: 'minecraft:entity_properties', entity: 'this', predicate: { type: id } }]; // 1.16
  return { type: id };
}

function icon(item) {
  return { item: `minecraft:${item}`, id: `minecraft:${item}` };
}

// Los logros: los "impossible" los otorga la app.
function achievements(meta) {
  const list = [
    { key: 'primer_diamante', title: 'Brillito', text: 'Conseguí tu primer diamante', icon: 'diamond', frame: 'task', criteria: { diamante: { trigger: 'minecraft:inventory_changed', conditions: { items: [itemsPredicate(meta, 'diamond')] } } } },
    { key: 'primer_dragon', title: 'Matadragones', text: 'Derrotá al dragón del End', icon: 'dragon_head', frame: 'challenge', criteria: { dragon: { trigger: 'minecraft:player_killed_entity', conditions: { entity: killed(meta, 'ender_dragon') } } } },
    { key: 'primer_wither', title: 'Sin cabeza', text: 'Derrotá al Wither', icon: 'nether_star', frame: 'challenge', criteria: { wither: { trigger: 'minecraft:player_killed_entity', conditions: { entity: killed(meta, 'wither') } } } },
    { key: 'fundador', title: 'Fundador', text: 'Uno de los primeros en entrar al server', icon: 'oak_sapling', frame: 'task', app: true },
    { key: 'diez_horas', title: 'Habitué', text: 'Jugá 10 horas en el server', icon: 'clock', frame: 'task', app: true },
    { key: 'cien_horas', title: 'Vive acá', text: 'Jugá 100 horas en el server', icon: 'golden_apple', frame: 'challenge', app: true },
    { key: 'caminante', title: 'Caminante', text: 'Recorré 100 km', icon: 'leather_boots', frame: 'goal', app: true },
    { key: 'fiestero', title: 'Fiestero', text: 'Ganá un evento del modo fiesta', icon: 'firework_rocket', frame: 'goal', app: true },
  ];
  if (since(meta, '2022-06-07')) {
    list.splice(3, 0, { key: 'primer_warden', title: 'Silencio total', text: 'Derrotá a un Warden', icon: 'sculk_shrieker', frame: 'challenge', criteria: { warden: { trigger: 'minecraft:player_killed_entity', conditions: { entity: killed(meta, 'warden') } } } });
  }
  return list;
}

function advancementJson(meta, a) {
  return {
    parent: 'bloque:grupo/raiz',
    display: {
      icon: icon(a.icon),
      title: a.title,
      description: a.text,
      frame: a.frame,
      show_toast: true,
      announce_to_chat: true,
      hidden: false,
    },
    criteria: a.app ? { otorgado: { trigger: 'minecraft:impossible' } } : a.criteria,
  };
}

function rootJson(meta) {
  return {
    display: {
      icon: icon('bell'),
      title: 'Logros del grupo',
      description: 'Los logros propios de este server',
      // Desde la 1.21.5 el fondo se nombra sin "textures/" ni ".png".
      background: since(meta, '2025-03-25') ? 'minecraft:gui/advancements/backgrounds/adventure' : 'minecraft:textures/gui/advancements/backgrounds/adventure.png',
      frame: 'task',
      show_toast: false,
      announce_to_chat: false,
      hidden: false,
    },
    criteria: { siempre: { trigger: 'minecraft:tick' } },
  };
}

async function writeJson(file, data) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, `${JSON.stringify(data, null, 2)}\n`);
}

// Arma (o vuelve a armar) el datapack dentro del mundo.
async function write(worldDir, meta) {
  if (!supported(meta)) return false;
  const root = path.join(worldDir, 'datapacks', NAME);
  await fs.promises.rm(root, { recursive: true, force: true });
  await writeJson(path.join(root, 'pack.mcmeta'), mcmeta(meta));
  const zones = (meta.zones || []).filter((z) => z && z.enabled !== false);
  const extra = dimensionFunctions(await readSpawn(worldDir));
  // Desde la 1.21 las carpetas van en singular: se escriben las dos formas.
  for (const [fn, adv, tags] of [
    ['functions', 'advancements', 'functions'],
    ['function', 'advancement', 'function'],
  ]) {
    await fs.promises.mkdir(path.join(root, 'data', NAME, fn), { recursive: true });
    await fs.promises.writeFile(path.join(root, 'data', NAME, fn, 'tick.mcfunction'), tickFunction(zones));
    for (const [name, text] of Object.entries(extra)) await fs.promises.writeFile(path.join(root, 'data', NAME, fn, `${name}.mcfunction`), text);
    await writeJson(path.join(root, 'data', 'minecraft', 'tags', tags, 'tick.json'), { values: ['bloque:tick'] });
    await writeJson(path.join(root, 'data', NAME, adv, 'grupo', 'raiz.json'), rootJson(meta));
    for (const a of achievements(meta)) await writeJson(path.join(root, 'data', NAME, adv, 'grupo', `${a.key}.json`), advancementJson(meta, a));
  }
  return true;
}

// Logros que tiene cada jugador (leídos de los archivos del mundo).
async function playerAchievements(worldDir, uuid) {
  for (const file of [path.join(worldDir, 'players', 'advancements', `${uuid}.json`), path.join(worldDir, 'advancements', `${uuid}.json`)]) {
    try {
      const data = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      const ours = [];
      let vanilla = 0;
      for (const [key, value] of Object.entries(data)) {
        if (!value || !value.done) continue;
        if (key.startsWith('bloque:grupo/') && !key.endsWith('/raiz')) ours.push(key.slice('bloque:grupo/'.length));
        else if (key.startsWith('minecraft:') && !key.startsWith('minecraft:recipes/')) vanilla++;
      }
      return { ours, vanilla };
    } catch {
      // Probá con la otra ubicación.
    }
  }
  return { ours: [], vanilla: 0 };
}

module.exports = { dimensionCommands, dimensionFunctions, REVISION, brokeStartup, remove, write, supported, achievements, playerAchievements, mcmeta, zoneSelector, tickFunction };
