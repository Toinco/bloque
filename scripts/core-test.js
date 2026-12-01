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

  // ---------- Bloque 0.5 ----------

  const http = require('http');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 12000) => {
    const end = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > end) throw new Error('no pasó a tiempo');
      await wait(50);
    }
  };

  // Un playit de mentira y un agente de mentira (un proceso que no termina).
  function fakePlayit() {
    const state = { tunnels: [], calls: [], down: false };
    const api = async (endpoint, body) => {
      state.calls.push([endpoint, body]);
      if (state.down) throw new Error('fetch failed');
      if (endpoint === '/agents/rundata') return { agent_id: 'a1', tunnels: state.tunnels, pending: [] };
      if (endpoint === '/tunnels/create') {
        const n = state.tunnels.length + 1;
        state.tunnels.push({ id: `t${n}`, name: body.name, tunnel_type: body.tunnel_type, proto: body.port_type, local_port: body.origin.data.local_port, assigned_domain: `dir${state.calls.length}.joinmc.link`, port: { from: 40000 + n } });
        return {};
      }
      if (endpoint === '/tunnels/delete') state.tunnels = state.tunnels.filter((t) => t.id !== body.tunnel_id);
      return {};
    };
    return { state, api };
  }

  async function fakeTunnel(name) {
    const { Tunnel } = core('tunnel.js');
    const dataDir = path.join(tmp, name);
    fs.mkdirSync(path.join(dataDir, 'playit'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'playit', 'secret.txt'), 'abc123\n');
    const { state, api } = fakePlayit();
    const tunnel = new Tunnel({ dataDir, binDir: tmp, fetchApi: api });
    const script = path.join(tmp, 'agente-playitd.sh');
    fs.writeFileSync(script, '#!/bin/sh\nexec sleep 300\n', { mode: 0o755 });
    tunnel.binary = async () => script;
    await tunnel.init();
    return { tunnel, state };
  }

  await test('Túnel: en Windows baja el agente (playitd) y no el programa de consola', async () => {
    const { WINDOWS_AGENTS } = core('tunnel.js');
    for (const a of Object.values(WINDOWS_AGENTS)) {
      assert.match(a.file, /^playitd-windows/);
      assert.match(a.sha256, /^[0-9a-f]{64}$/);
    }
  });

  await test('Túnel: se reconecta solo si se corta y la voz tiene el suyo', async () => {
    const { tunnel, state } = await fakeTunnel('tunel-1');
    await tunnel.start(25565, undefined, { voicePort: 24454 });
    assert.equal(tunnel.state().status, 'online');
    await until(() => tunnel.state().voiceAddress);
    assert.equal(state.tunnels.find((t) => t.name === 'Voz (Bloque)').proto, 'udp');
    assert.equal(await tunnel.lookupVoice(), tunnel.state().voiceAddress);
    const before = tunnel.proc.pid;
    process.kill(before, 'SIGKILL');
    await until(() => tunnel.state().status === 'online' && tunnel.proc && tunnel.proc.pid !== before);
    await tunnel.stop();
    assert.equal(tunnel.state().status, 'off');
    assert.equal(tunnel.proc, null);
  });

  await test('Túnel: sin internet reintenta hasta que vuelve', async () => {
    const { tunnel, state } = await fakeTunnel('tunel-2');
    state.down = true;
    await tunnel.start(25565).catch(() => {});
    assert.equal(tunnel.state().status, 'error');
    assert.equal(tunnel.state().reconnecting, true);
    state.down = false;
    await until(() => tunnel.state().status === 'online');
    await tunnel.stop();
    await wait(2500);
    assert.equal(tunnel.state().status, 'off');
  });

  await test('Túnel: pedir otra dirección y usar un nombre propio', async () => {
    const { tunnel } = await fakeTunnel('tunel-3');
    await tunnel.start(25565);
    const before = tunnel.state().address;
    await tunnel.newAddress();
    assert.notEqual(tunnel.state().address, before);
    tunnel.update({ alias: 'minombre.duckdns.org:40001' });
    assert.equal(tunnel.state().address, 'minombre.duckdns.org:40001');
    assert.match(tunnel.state().baseAddress, /joinmc/);
    await tunnel.stop();
    assert.equal(tunnel.state().alias, null);
  });

  await test('Conexión propia: no usa ningún túnel', async () => {
    const { tunnel } = await fakeTunnel('tunel-4');
    await tunnel.start(25565, undefined, { mode: 'propia', ownAddress: 'mi.server.com:25570' });
    assert.equal(tunnel.state().address, 'mi.server.com:25570');
    assert.equal(tunnel.proc, null);
    await tunnel.stop();
  });

  await test('Conexión directa: abre y cierra el puerto en el router', async () => {
    const { DirectLink, privateIp } = core('direct.js');
    const actions = [];
    let external = '200.1.2.3';
    let noLease = true;
    const server = http.createServer((req, res) => {
      if (req.method === 'GET') return res.end('<root><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl</controlURL></service></root>');
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const action = /#(\w+)"/.exec(req.headers.soapaction)[1];
        actions.push([action, body]);
        if (action === 'GetExternalIPAddress') return res.end(`<NewExternalIPAddress>${external}</NewExternalIPAddress>`);
        if (action === 'AddPortMapping' && noLease && !/<NewLeaseDuration>0</.test(body)) {
          res.statusCode = 500;
          return res.end('<errorCode>725</errorCode>');
        }
        return res.end('ok');
      });
      return null;
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const find = async () => [`http://127.0.0.1:${server.address().port}/desc.xml`];
    const link = new DirectLink({ find, myIp: async () => '200.1.2.3' });
    assert.equal(await link.open([{ port: 25565, proto: 'TCP' }, { port: 24454, proto: 'UDP' }]), '200.1.2.3');
    assert.equal(actions.filter(([a]) => a === 'AddPortMapping').length, 4); // el reintento sin vencimiento
    await link.close();
    assert.equal(actions.filter(([a]) => a === 'DeletePortMapping').length, 2);
    external = '100.70.1.1';
    await assert.rejects(new DirectLink({ find, myIp: async () => '181.9.9.9' }).open([{ port: 25565, proto: 'TCP' }]), /CGNAT/);
    await assert.rejects(new DirectLink({ find: async () => [] }).open([]), /UPnP/);
    assert.ok(privateIp('192.168.0.1') && privateIp('100.64.0.1') && !privateIp('190.1.1.1'));
    server.close();
  });

  await test('Fotos al instante: viajan cifradas y llegan', async () => {
    const wire = core('photowire.js');
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(2000, 7)]);
    const { key, topic } = wire.channel('id-del-grupo');
    const sealed = wire.seal(key, { name: 'abc-1.png', by: 'Ana', machineId: 'm1', at: new Date().toISOString() }, jpeg);
    assert.ok(!sealed.includes(Buffer.from('Ana')));
    assert.throws(() => wire.open(wire.channel('otro').key, sealed));
    assert.throws(() => wire.open(key, wire.seal(key, { name: '../x.png' }, jpeg)));
    const server = http.createServer((req, res) => {
      if (req.url.startsWith('/file/')) return res.end(sealed);
      assert.ok(req.url.startsWith(`/${topic}/json`));
      return res.write(`${JSON.stringify({ id: '1', event: 'message', attachment: { url: `http://127.0.0.1:${server.address().port}/file/1.bin`, size: sealed.length } })}\n${JSON.stringify({ id: '2', event: 'message', attachment: { url: 'http://malo.example/file/x', size: 3 } })}\n`);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const listener = new wire.PhotoListener('id-del-grupo', { base: `http://127.0.0.1:${server.address().port}` });
    const got = [];
    listener.on('photo', (p) => got.push(p));
    listener.start();
    await until(() => got.length);
    await wait(200);
    listener.stop();
    server.closeAllConnections();
    server.close();
    assert.equal(got.length, 1);
    assert.equal(got[0].header.by, 'Ana');
    assert.ok(got[0].jpeg.equals(jpeg));
  });

  await test('Fotos: la copia rápida se reemplaza por la original', async () => {
    const { Community } = core('community.js');
    const shared = path.join(tmp, 'grupo-fotos');
    fs.mkdirSync(shared, { recursive: true });
    const c = new Community({ store: null, dataDir: path.join(tmp, 'datos-fotos'), machine: async () => ({ id: 'aaaaaaaa-1', name: 'Yo' }) });
    const meta = { id: 'srv-123456', shared: { folder: shared } };
    const photo = { header: { name: 'bbbbbbbb-1.png', by: 'Ana', machineId: 'b', at: new Date().toISOString() }, jpeg: Buffer.from([0xff, 0xd8, 1]) };
    assert.ok(await c.saveInstant(meta, photo));
    assert.equal(await c.saveInstant(meta, photo), null);
    assert.deepEqual((await c.photos(meta)).map((p) => p.name), ['bbbbbbbb-1.jpg']);
    assert.ok(fs.existsSync(c.photoPath(meta, 'bbbbbbbb-1.jpg')));
    fs.mkdirSync(path.join(shared, 'fotos'));
    fs.writeFileSync(path.join(shared, 'fotos', 'bbbbbbbb-1.png'), 'x');
    assert.deepEqual((await c.photos(meta)).map((p) => p.name), ['bbbbbbbb-1.png']);
    const src = path.join(tmp, 'mí foto linda.JPG');
    fs.writeFileSync(src, 'x');
    const [added] = await c.addPhotos(meta, [src]);
    assert.match(path.basename(added), /^aaaaaaaa-\d+-mi_foto_linda\.jpg$/);
    assert.throws(() => c.photoPath(meta, '../secreto.png'));
  });

  await test('Voz: escribe la dirección sin pisar la que puso la persona', async () => {
    const voice = core('voice.js');
    const dir = path.join(tmp, 'voz');
    const meta = { type: 'paper', port: 25565 };
    fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
    assert.equal(await voice.installed(dir, meta), false);
    fs.writeFileSync(path.join(dir, 'plugins', 'voicechat-bukkit-2.6.25.jar'), '');
    assert.equal(await voice.installed(dir, meta), true);
    assert.equal(await voice.port(dir, meta), 24454);
    assert.equal(await voice.setHost(dir, meta, 'x.joinmc.link:40002'), true);
    assert.equal(await voice.setHost(dir, meta, 'x.joinmc.link:40002'), false);
    assert.equal(await voice.setHost(dir, meta, null), true);
    await voice.setHost(dir, meta, 'mi.voz.com');
    assert.equal(await voice.setHost(dir, meta, null), false);
  });

  await test('Server: explica por qué se cayó', async () => {
    const { crashReason } = core('runner.js');
    assert.match(crashReason([{ text: 'java.lang.OutOfMemoryError: Java heap space' }]), /memoria/);
    assert.equal(crashReason([{ text: 'todo bien' }]), null);
  });

  await test('Server: el que quedó prendido solo se cierra antes de prender', async () => {
    const { closeOrphan } = core('runner.js');
    const dir = path.join(tmp, 'huerfano');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'java.sh'), '#!/bin/sh\nsleep 60\n', { mode: 0o755 });
    const proc = require('child_process').spawn('/bin/sh', [path.join(dir, 'java.sh')], { stdio: 'ignore' });
    const gone = new Promise((r) => proc.once('close', r));
    fs.writeFileSync(path.join(dir, 'server.pid'), JSON.stringify({ pid: proc.pid }));
    assert.equal(await closeOrphan(dir), true);
    await gone;
    // Un número que ahora es de otro programa no se toca.
    fs.writeFileSync(path.join(dir, 'server.pid'), JSON.stringify({ pid: process.pid }));
    assert.equal(await closeOrphan(dir), false);
  });

  await test('Registro: nunca guarda claves', async () => {
    const { clean } = core('applog.js');
    assert.ok(!clean(`clave ${'a1'.repeat(32)} token=abcd`).match(/a1a1|abcd/));
  });

  await test('DuckDNS: nombre y token', async () => {
    const d = core('ddns.js');
    assert.equal(d.cleanDomain('https://MiServer.duckdns.org/'), 'miserver');
    assert.equal(d.cleanDomain('a b'), null);
    assert.equal(d.aliasFor('x', 25565), 'x.duckdns.org');
    assert.equal(d.aliasFor('x', 40001), 'x.duckdns.org:40001');
  });

  await test('Reposo: bloquea el reposo solo mientras hace falta', async () => {
    const { EventEmitter } = require('events');
    const { Awake } = core('awake.js');
    const on = new Set();
    const monitor = new EventEmitter();
    const a = new Awake({ powerSaveBlocker: { start: () => (on.add(5), 5), stop: (i) => on.delete(i), isStarted: (i) => on.has(i) }, powerMonitor: monitor });
    a.set(true);
    a.set(true);
    assert.equal(a.active(), true);
    a.set(false);
    assert.equal(on.size, 0);
    let ms = null;
    a.on('wake', (n) => (ms = n));
    monitor.emit('suspend');
    await wait(30);
    monitor.emit('resume');
    assert.ok(ms >= 25);
  });

  await test('Juego: cambia una opción sin tocar las demás', async () => {
    const { setGameOptions } = core('client.js');
    const f = path.join(tmp, 'options.txt');
    fs.writeFileSync(f, 'version:1\npreferredGraphicsBackend:"default"\nfov:0.5\n');
    await setGameOptions(f, { preferredGraphicsBackend: '"opengl"' });
    assert.equal(fs.readFileSync(f, 'utf8'), 'version:1\npreferredGraphicsBackend:"opengl"\nfov:0.5\n');
  });

  await test('Directo: el código y la firma de cada compu', async () => {
    const p2p = core('p2p.js');
    const device = Array(8).fill('ABCDEF2').join('-');
    const sharedId = require('crypto').randomUUID();
    const secret = 'ab'.repeat(16);
    const code = p2p.encodeCode(device, sharedId, secret);
    assert.deepEqual(p2p.parseCode(` hola ${code.slice(0, 40)}\n${code.slice(40)} `), { deviceId: device, sharedId, secret });
    assert.equal(p2p.parseCode(code.slice(0, 80)), null);
    const name = `Ana#${p2p.proof(secret, sharedId, device)}`;
    assert.equal(p2p.proves(name, secret, sharedId, device), true);
    // La firma de otro no sirve para otra compu, ni otra clave.
    assert.equal(p2p.proves(name, secret, sharedId, device.replace('ABCDEF2', 'ABCDEF3')), false);
    assert.equal(p2p.proves(name, 'cd'.repeat(16), sharedId, device), false);
  });

  await test('Compartido: si dos guardan sin verse, no se pierde ninguno', async () => {
    const { Shared } = core('shared.js');
    const { ServerStore } = core('servers');
    const folder = path.join(tmp, 'grupo-fork');
    fs.mkdirSync(folder);
    const make = async (who) => {
      const store = new ServerStore(path.join(tmp, `fork-${who}`));
      const s = new Shared(store, path.join(tmp, `fork-${who}`));
      s.machine = { id: who, name: who };
      return { store, s };
    };
    const a = await make('ana');
    const dir = path.join(a.store.root, 'srv-aaaaaa');
    fs.mkdirSync(path.join(dir, 'world'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'world', 'level.dat'), 'v1');
    await a.store.writeMeta({ id: 'srv-aaaaaa', name: 'X', type: 'paper', mcVersion: '26.3', port: 25565, createdAt: 'x' });
    await a.s.share('srv-aaaaaa', folder, { p2p: true });
    const b = await make('beto');
    const mb = await b.s.join(folder, { p2p: true });
    // Beto guarda la 2 en una copia sin conexión; Ana guarda su propia 2.
    const other = path.join(tmp, 'grupo-fork-beto');
    fs.cpSync(folder, other, { recursive: true });
    await b.store.setFlags(mb.id, { shared: { ...mb.shared, folder: other } });
    fs.writeFileSync(path.join(b.store.dir(mb.id), 'world', 'level.dat'), 'de beto');
    await b.s.push(await b.store.get(mb.id));
    fs.writeFileSync(path.join(dir, 'world', 'level.dat'), 'de ana');
    await a.s.push(await a.store.get('srv-aaaaaa'));
    // Al volver a verse gana la carpeta de Ana.
    await b.store.setFlags(mb.id, { shared: { ...(await b.store.get(mb.id)).shared, folder } });
    const after = await b.s.pull(await b.store.get(mb.id));
    assert.equal(fs.readFileSync(path.join(b.store.dir(mb.id), 'world', 'level.dat'), 'utf8'), 'de ana');
    const versions = await b.s.versions(after);
    const saved = versions.find((v) => v.conflict);
    assert.ok(saved, 'la de Beto tiene que estar en el historial');
    await b.s.restoreVersion(mb.id, saved.name);
    assert.equal(fs.readFileSync(path.join(b.store.dir(mb.id), 'world', 'level.dat'), 'utf8'), 'de beto');
  });

  await test('Estadísticas: el mismo jugador con dos identificadores sale una vez', () => {
    const { mergeByName } = core('stats.js');
    const list = mergeByName([{ uuid: 'a', name: 'toinco', hours: 4, mined: 10 }, { uuid: 'b', name: 'Toinco', hours: 1, mined: 5 }, { uuid: 'c', name: 'otro', hours: 2, mined: 1 }]);
    assert.deepEqual(list, [{ uuid: 'a', name: 'toinco', hours: 5, mined: 15 }, { uuid: 'c', name: 'otro', hours: 2, mined: 1 }]);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} bien, ${failed} mal`);
  process.exit(failed ? 1 : 0);
})();
