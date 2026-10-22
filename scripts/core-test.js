// Pruebas rápidas de las piezas nuevas del núcleo, sin internet ni Minecraft:
// NBT, regiones, PNG, filtro del chat, rangos de versiones de mods, spark,
// prueba de Java, configuración de la red, server dormido, panel web y backups.
//
// Uso: npm run test:core

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const assert = require('assert');

const core = (name) => require(path.join('..', 'src', 'main', 'core', name));
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failed++;
    console.log(`✕ ${name}: ${err.message}`);
  }
}

// Arma una región con un chunk de prueba (formato de la 1.18 en adelante).
function fakeRegion(file, { inhabited = 0 } = {}) {
  const nbt = core('nbt');
  const { TAG, TYPES, LIST_TYPE } = nbt;
  const typed = (obj, types) => Object.defineProperty(obj, TYPES, { value: types, enumerable: false });
  const heights = new BigInt64Array(37);
  // Todo el chunk a la altura 64: valor = 64 - (-64) + 1 = 129, 7 por long.
  for (let i = 0; i < 37; i++) {
    let v = 0n;
    for (let k = 0; k < 7; k++) v |= 129n << BigInt(k * 9);
    heights[i] = BigInt.asIntN(64, v);
  }
  const palette = [typed({ Name: 'minecraft:grass_block' }, { Name: TAG.STRING })];
  palette[LIST_TYPE] = TAG.COMPOUND;
  const section = typed({ Y: 4, block_states: typed({ palette }, { palette: TAG.LIST }) }, { Y: TAG.BYTE, block_states: TAG.COMPOUND });
  const sections = [section];
  sections[LIST_TYPE] = TAG.COMPOUND;
  const chunk = typed(
    { DataVersion: 3955, xPos: 0, zPos: 0, yPos: -4, Status: 'minecraft:full', InhabitedTime: BigInt(inhabited), sections, Heightmaps: typed({ MOTION_BLOCKING: heights }, { MOTION_BLOCKING: TAG.LONG_ARRAY }) },
    { DataVersion: TAG.INT, xPos: TAG.INT, zPos: TAG.INT, yPos: TAG.INT, Status: TAG.STRING, InhabitedTime: TAG.LONG, sections: TAG.LIST, Heightmaps: TAG.COMPOUND },
  );
  const data = zlib.deflateSync(nbt.serialize(chunk));
  const body = Buffer.alloc(Math.ceil((data.length + 5) / 4096) * 4096);
  body.writeUInt32BE(data.length + 1, 0);
  body[4] = 2;
  data.copy(body, 5);
  const header = Buffer.alloc(8192);
  header.writeUInt32BE((2 << 8) | (body.length / 4096), 0);
  fs.writeFileSync(file, Buffer.concat([header, body]));
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bloque-core-'));

  await test('NBT: escribir y volver a leer igual', () => {
    const nbt = core('nbt');
    const root = { Data: { SpawnX: 10, name: 'mundo', big: 5n, list: [1, 2, 3], arr: new Int32Array([1, 2, 3]) } };
    const back = nbt.parse(nbt.serialize(root));
    assert.strictEqual(back.Data.SpawnX, 10);
    assert.strictEqual(back.Data.big, 5n);
    assert.deepStrictEqual([...back.Data.arr], [1, 2, 3]);
    assert.ok(Buffer.compare(nbt.serialize(back), nbt.serialize(nbt.parse(nbt.serialize(back)))) === 0);
  });

  await test('Región: dibuja el pasto', async () => {
    const file = path.join(tmp, 'r.0.0.mca');
    fakeRegion(file);
    const { rgba, chunks } = await core('region').renderRegion(file);
    assert.strictEqual(chunks, 1);
    assert.strictEqual(rgba[3], 255);
    assert.ok(rgba[1] > rgba[0], 'el píxel debería ser verde');
  });

  await test('Región: borrar chunks sin visitar', async () => {
    const region = core('region');
    const file = path.join(tmp, 'r.0.0.mca');
    fakeRegion(file, { inhabited: 10 });
    const scan = await region.scanUnvisited(file, 600);
    assert.strictEqual(scan.remove.length, 1);
    await region.rewriteWithout(file, scan.remove);
    assert.ok(!fs.existsSync(file), 'la región vacía se borra');
  });

  await test('PNG: codificar y decodificar', () => {
    const png = core('png');
    const rgba = Buffer.alloc(4 * 4 * 4, 200);
    const back = png.decode(png.encode(rgba, 4, 4));
    assert.strictEqual(back.width, 4);
    assert.ok(back.rgba.equals(rgba));
  });

  await test('Filtro: tapa insultos y respeta palabras parecidas', () => {
    const f = core('chatfilter');
    const list = f.buildList(['caca'], []);
    assert.strictEqual(f.censor('sos un pelotudo', list).text, 'sos un ********');
    assert.strictEqual(f.censor('la computadora anda', list).changed, false);
    assert.strictEqual(f.censor('h4ce caca', list).text, 'h4ce ****');
    assert.ok(f.censor('PUUUTOS', list).changed);
  });

  await test('Mods: rangos de versiones', () => {
    const m = core('modcheck');
    assert.ok(m.fabricMatch('1.21.4', '>=1.21'));
    assert.ok(!m.fabricMatch('1.20.4', '>=1.21'));
    assert.ok(m.fabricMatch('1.20.1', '1.20.x'));
    assert.ok(m.mavenMatch('1.20.1', '[1.20.1,1.21)'));
    assert.ok(!m.mavenMatch('1.21', '[1.20.1,1.21)'));
  });

  await test('spark: suma el tiempo de cada mod', () => {
    // Protobuf mínimo armado a mano: un hilo "Server thread" con un nodo de "MiMod".
    const varint = (n) => {
      const out = [];
      let v = BigInt(n);
      do {
        let b = Number(v & 0x7fn);
        v >>= 7n;
        if (v) b |= 0x80;
        out.push(b);
      } while (v);
      return Buffer.from(out);
    };
    const field = (no, wire, payload) => Buffer.concat([varint((no << 3) | wire), ...(wire === 2 ? [varint(payload.length), payload] : [payload])]);
    const str = (no, s) => field(no, 2, Buffer.from(s));
    const doubles = (no, list) => {
      const b = Buffer.alloc(list.length * 8);
      list.forEach((d, i) => b.writeDoubleLE(d, i * 8));
      return field(no, 2, b);
    };
    const node = Buffer.concat([str(3, 'com.mimod.Tick'), str(4, 'run'), doubles(8, [30])]);
    const thread = Buffer.concat([str(1, 'Server thread'), field(3, 2, node), doubles(4, [100]), field(5, 2, varint(0))]);
    const source = Buffer.concat([str(1, 'com.mimod.Tick'), str(2, 'MiMod')]);
    const data = Buffer.concat([field(2, 2, thread), field(3, 2, source)]);
    const result = core('spark').analyze(data);
    assert.strictEqual(result.sources[0].source, 'MiMod');
    assert.strictEqual(Math.round(result.sources[0].percent), 30);
  });

  await test('Prueba de Java: elige la más rápida', () => {
    const j = core('javatune');
    const meta = { type: 'paper', javaMajor: 21, releaseTime: '2024-12-03T00:00:00Z', ramMb: 4096 };
    let tune = { on: true, results: {} };
    tune = j.record({ ...meta, javaTune: tune }, 'normal', { samples: 200, msptSum: 2000, msptN: 200, tpsSum: 4000, tpsN: 200, players: 400 });
    tune = j.record({ ...meta, javaTune: tune }, 'j25', { samples: 200, msptSum: 1400, msptN: 200, tpsSum: 4000, tpsN: 200, players: 400 });
    const result = j.evaluate(meta, tune);
    if (j.candidates(meta).length === 2) {
      assert.ok(result.done);
      assert.strictEqual(result.winner.key, 'j25');
    }
  });

  await test('Red: configuración de Paper y Velocity', () => {
    const n = core('network');
    const y = n.setYamlBlock('proxies:\n  velocity:\n    enabled: false\n    secret: \'\'\n', ['proxies', 'velocity'], { enabled: true, secret: 'abc' });
    assert.ok(/enabled: true/.test(y) && /secret: 'abc'/.test(y));
    const t = n.velocityToml('bind = "0.0.0.0:25577"\n\n[servers]\nlobby = "127.0.0.1:30066"\n', { port: 25565, onlineMode: true, members: [{ alias: 'survival', port: 25570 }], defaultAlias: 'survival' });
    assert.ok(/bind = "0.0.0.0:25565"/.test(t) && /survival = "127.0.0.1:25570"/.test(t) && !/lobby/.test(t));
  });

  await test('Server dormido: contesta el ping', async () => {
    const { Sleeper } = core('sleeper');
    const { pingServer } = core('ping');
    const s = new Sleeper({ port: 25611, getStatus: () => ({ motd: 'Dormido', waking: false }) });
    await s.start();
    try {
      const r = await pingServer('127.0.0.1:25611');
      assert.strictEqual(r.motd, 'Dormido');
    } finally {
      await s.stop();
    }
  });

  await test('Panel web: pide código', async () => {
    const { WebPanel } = core('web');
    const w = new WebPanel({ status: async () => ({}), chat: async () => [], say: async () => {}, start: async () => {}, stop: async () => {} });
    await w.start(8813);
    try {
      assert.strictEqual((await fetch('http://127.0.0.1:8813/api/estado')).status, 401);
      const ok = await (await fetch('http://127.0.0.1:8813/api/entrar', { method: 'POST', body: JSON.stringify({ pin: w.pin }) })).json();
      assert.strictEqual((await fetch('http://127.0.0.1:8813/api/estado', { headers: { 'X-Bloque': ok.token } })).status, 200);
    } finally {
      await w.stop();
    }
  });

  await test('Backups incrementales: el segundo agrega poco', async () => {
    const { ServerStore } = core('servers');
    const { Backups } = core('backups');
    const dir = path.join(tmp, 'datos', 'servers', 'prueba-abc123');
    fs.mkdirSync(path.join(dir, 'world', 'region'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bloque.json'), JSON.stringify({ id: 'prueba-abc123', name: 'Prueba', createdAt: 'x' }));
    fs.writeFileSync(path.join(dir, 'world', 'level.dat'), 'nivel');
    fs.writeFileSync(path.join(dir, 'world', 'region', 'r.0.0.mca'), Buffer.alloc(200000, 7));
    const b = new Backups(new ServerStore(path.join(tmp, 'datos')), { state: () => ({}), proc: null });
    const first = await b.create('prueba-abc123');
    fs.writeFileSync(path.join(dir, 'world', 'level.dat'), 'nivel 2');
    const second = await b.create('prueba-abc123');
    assert.ok(first.added >= 200000);
    assert.ok(second.added < 100);
    fs.rmSync(path.join(dir, 'world', 'region'), { recursive: true });
    await b.restore('prueba-abc123', first.file);
    assert.ok(fs.existsSync(path.join(dir, 'world', 'region', 'r.0.0.mca')));
    assert.ok(fs.existsSync(path.join(dir, 'bloque.json')), 'restaurar no toca lo que no es del mundo');
  });

  await test('Datapack: formato según la versión', () => {
    const d = core('datapack');
    assert.strictEqual(d.mcmeta({ releaseTime: '2024-06-13T00:00:00Z' }).pack.pack_format, 48);
    assert.strictEqual(d.mcmeta({ releaseTime: '2026-09-15T00:00:00Z' }).pack.min_format, 88);
    assert.ok(/name=!Toinco/.test(d.tickFunction([{ x1: 0, z1: 0, x2: 10, z2: 10, allowed: ['Toinco'] }])));
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} bien, ${failed} mal`);
  process.exit(failed ? 1 : 0);
})();
