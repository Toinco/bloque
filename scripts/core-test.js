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

  await test('Fotos: las privadas salen de la carpeta compartida', async () => {
    const { Community } = core('community.js');
    const shared = path.join(tmp, 'fotos-privadas');
    fs.mkdirSync(path.join(shared, 'fotos'), { recursive: true });
    const on = (id) => new Community({ store: null, dataDir: path.join(tmp, `datos-priv-${id}`), machine: async () => ({ id, name: id }) });
    const a = on('aaaaaaaa-1');
    const b = on('bbbbbbbb-2');
    const meta = { id: 'srv-123456', shared: { folder: shared } };
    const mine = 'aaaaaaaa-2026-12-01_12.47.00.png';
    const inShared = path.join(shared, 'fotos', mine);
    fs.writeFileSync(inShared, 'SECRETO');
    fs.utimesSync(inShared, new Date(1e12), new Date(1e12));
    const names = async (c) => (await c.photos(meta)).map((p) => p.name);
    const everything = () => fs.readdirSync(shared, { recursive: true }).map((n) => path.join(shared, String(n))).filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f, 'utf8')).join();
    // B ya tenía la copia instantánea.
    const wire = { header: { name: mine, by: 'A', machineId: 'aaaaaaaa-1', at: new Date().toISOString() }, jpeg: Buffer.from([0xff, 0xd8, 1]) };
    fs.renameSync(inShared, `${inShared}.x`);
    const copy = await b.saveInstant(meta, wire);
    fs.renameSync(`${inShared}.x`, inShared);
    assert.ok(fs.existsSync(copy));
    // Solo el dueño puede.
    await assert.rejects(b.setPhotosPrivate(meta, [mine], true), /subiste vos/);
    assert.ok(fs.existsSync(inShared));
    assert.deepEqual(await a.setPhotosPrivate(meta, [mine, '../x.png'], true), [mine]);
    assert.ok(!fs.existsSync(inShared));
    assert.ok(!everything().includes('SECRETO'));
    const [p] = await a.photos(meta);
    assert.deepEqual([p.name, p.private, p.mine, p.at], [mine, true, true, new Date(1e12).toISOString()]);
    assert.equal(fs.readFileSync(a.photoPath(meta, mine), 'utf8'), 'SECRETO');
    // A B no le queda nada, ni le vuelve a llegar, ni aunque la nube tarde en borrarla.
    assert.deepEqual(await names(b), []);
    assert.ok(!fs.existsSync(copy));
    assert.equal(await b.saveInstant(meta, wire), null);
    fs.writeFileSync(inShared, 'SECRETO');
    assert.deepEqual(await names(b), []);
    assert.deepEqual(await names(a), [mine]);
    fs.rmSync(inShared);
    // Grupos, y vista de privadas.
    const g = await a.createPhotoGroup(meta, 'Bases');
    await assert.rejects(a.setInPhotoGroup(meta, g.id, [mine], true), /privadas/);
    assert.equal((await a.gallery(meta, { group: 'privadas' })).shown, 1);
    assert.equal((await a.gallery(meta, { publicOnly: true })).total, 0);
    assert.equal((await b.gallery(meta, { group: 'privadas' })).group, null);
    // B no puede retirar fotos de A anotándolas en su archivo.
    fs.writeFileSync(path.join(shared, 'grupo', 'privadas-bbbbbbbb-2.json'), JSON.stringify({ photos: { 'aaaaaaaa-otra': true } }));
    assert.ok(!(await a.hiddenKeys(meta)).has('aaaaaaaa-otra'));
    // Las capturas ya hechas privadas no se vuelven a juntar.
    const shots = path.join(tmp, 'capturas-priv');
    fs.mkdirSync(shots);
    fs.writeFileSync(path.join(shots, '2026-12-01_12.47.00.png'), 'SECRETO');
    fs.utimesSync(path.join(shots, '2026-12-01_12.47.00.png'), new Date(1e12), new Date(1e12));
    a.screenshotDirs = () => [shots];
    assert.deepEqual(await a.collectPhotos(meta), []);
    // Subida privada: no toca la carpeta compartida ni con el nombre.
    const src = path.join(tmp, 'sorpresa.png');
    fs.writeFileSync(src, 'SORPRESA');
    const [up] = await a.addPhotos(meta, [src], { hidden: true });
    assert.ok(!everything().includes('SORPRESA') && !everything().includes('sorpresa'));
    assert.ok(!fs.readdirSync(path.join(shared, 'fotos')).length);
    // Y se pueden volver a mostrar.
    await a.setPhotosPrivate(meta, [mine, path.basename(up)], false);
    assert.equal((await names(b)).length, 2);
    assert.ok((await a.photos(meta)).every((x) => !x.private && x.mine));
    assert.ok((await b.photos(meta)).every((x) => !x.mine));
    // Aviso al instante: solo del dueño, y vale aunque llegue antes que la foto.
    const pw = core('photowire.js');
    const key = pw.channel('x').key;
    const hide = pw.open(key, pw.seal(key, { name: 'aaaaaaaa-9.png', machineId: 'aaaaaaaa-1', hide: true }, Buffer.alloc(0)));
    assert.equal(hide.header.hide, true);
    const other = { header: { name: 'aaaaaaaa-9.png', machineId: 'aaaaaaaa-1' }, jpeg: wire.jpeg };
    assert.equal(await b.recallPhoto(meta, { name: 'aaaaaaaa-9.png', machineId: 'cccccccc-3' }), false);
    assert.ok(await b.saveInstant(meta, other));
    assert.equal(await b.recallPhoto(meta, hide.header), true);
    assert.equal(await b.saveInstant(meta, other), null);
    await assert.rejects(a.setPhotosPrivate({ ...meta, shared: { folder: path.join(tmp, 'no-esta') } }, [mine], true), /carpeta compartida/);
  });

  await test('Fotos: grupos compartidos entre compus', async () => {
    const { Community } = core('community.js');
    const shared = path.join(tmp, 'grupos-de-fotos');
    fs.mkdirSync(path.join(shared, 'fotos'), { recursive: true });
    const pc = (id) => new Community({ store: null, dataDir: path.join(tmp, `datos-${id}`), machine: async () => ({ id, name: id }) });
    const a = pc('aaaaaaaa-1');
    const b = pc('bbbbbbbb-1');
    const meta = { id: 'srv-123456', shared: { folder: shared } };
    for (const n of ['uno.png', 'dos.png', 'tres.png']) fs.writeFileSync(path.join(shared, 'fotos', n), 'x');
    const g = await a.createPhotoGroup(meta, '  Ubicaciones   copadas ');
    assert.equal(g.name, 'Ubicaciones copadas');
    await assert.rejects(b.createPhotoGroup(meta, 'ubicaciones COPADAS'), /Ya hay un grupo/);
    await assert.rejects(a.createPhotoGroup(meta, ' '), /nombre/);
    // Varios cambios a la vez no se pisan, y la copia .jpg cuenta como la .png.
    await Promise.all([a.setInPhotoGroup(meta, g.id, ['uno.jpg'], true), a.setInPhotoGroup(meta, g.id, ['dos.png'], true), b.setInPhotoGroup(meta, g.id, ['tres.png'], true)]);
    let view = await b.gallery(meta, { group: g.id, limit: 2 });
    assert.deepEqual([view.photos.length, view.shown, view.total, view.groups[0].count], [2, 3, 3, 3]);
    // Cualquiera saca una foto que puso otro, aunque su reloj atrase.
    const now = Date.now;
    Date.now = () => now() - 3600 * 1000;
    await b.setInPhotoGroup(meta, g.id, ['uno.png'], false);
    Date.now = now;
    view = await a.gallery(meta, { group: g.id });
    assert.deepEqual(view.photos.map((p) => p.name).sort(), ['dos.png', 'tres.png']);
    await b.renamePhotoGroup(meta, g.id, 'Bases');
    assert.equal((await a.gallery(meta)).groups[0].name, 'Bases');
    await a.removePhotoGroup(meta, g.id);
    view = await b.gallery(meta, { group: g.id });
    assert.deepEqual([view.groups.length, view.group, view.photos.length], [0, null, 3]);
    await assert.rejects(b.setInPhotoGroup(meta, g.id, ['uno.png'], true), /ya no existe/);
    assert.equal((await b.createPhotoGroup(meta, 'Bases')).name, 'Bases');
  });

  await test('Mapa: las marcas y fotos privadas no salen de la compu', async () => {
    const { Community } = core('community.js');
    const { MapMarks } = core('mapmarks.js');
    const shared = path.join(tmp, 'marcas-compartida');
    fs.mkdirSync(path.join(shared, 'fotos'), { recursive: true });
    const meta = { id: 'srv-123456', shared: { folder: shared } };
    let world = 'world';
    const store = { worldName: async () => world };
    const pc = (id) => {
      const opts = { store, dataDir: path.join(tmp, `marcas-${id}`), machine: async () => ({ id, name: `${id} (Mac)` }) };
      return new MapMarks({ ...opts, community: new Community(opts) });
    };
    const a = pc('aaaaaaaa-1');
    const b = pc('bbbbbbbb-1');
    const everything = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).map((f) => [f, path.join(dir, f)]).map(([f, p]) => (fs.statSync(p).isFile() ? `${f}\n${fs.readFileSync(p, 'latin1')}` : f)).join('\n');
    const photo = path.join(tmp, 'secreta.png');
    fs.writeFileSync(photo, 'PIXELES-SECRETOS');
    const shot = 'aaaaaaaa-2026-12-01_12.47.00.png';
    fs.writeFileSync(path.join(shared, 'fotos', shot), 'x');
    const [own] = await a.importPhotos(meta, [photo]);

    // Privada: el otro no la ve y no toca la carpeta compartida.
    const before = everything(shared);
    const secret = await a.save(meta, { x: 10.4, z: -20, name: 'Mi tesoro', note: 'abajo del árbol', icon: 'tesoro', scope: 'private', photos: [own, { kind: 'group', name: shot }] });
    assert.equal(everything(shared), before);
    assert.equal((await b.list(meta)).marks.length, 0);
    let [m] = (await a.list(meta)).marks;
    assert.deepEqual([m.x, m.z, m.scope, m.photos.length], [10, -20, 'private', 2]);
    assert.equal(path.basename(await a.photoPath(meta, m.photos[0])), shot);

    // Del grupo con una foto propia: el otro ve la marca y la foto del grupo, no la propia.
    const [own2] = await a.importPhotos(meta, [photo]);
    const open = await a.save(meta, { x: 1, z: 2, name: 'Base', icon: 'casa', scope: 'group', photos: [{ kind: 'group', name: shot }, own2] });
    const [seen] = (await b.list(meta)).marks;
    assert.deepEqual([seen.name, seen.mine, seen.by, seen.photos], ['Base', false, 'aaaaaaaa-1', [{ kind: 'group', name: 'aaaaaaaa-2026-12-01_12.47.00' }]]);
    assert.equal(await b.photoPath(meta, own2), null);
    assert.ok(!/Mi tesoro|abajo del|PIXELES/.test(everything(shared)) && !everything(shared).includes(own2.name) && !everything(shared).includes(secret));

    // Guardar varias veces no le cambia el nombre a la foto.
    for (let i = 0; i < 3; i++) await a.save(meta, { ...(await a.list(meta)).marks.find((x) => x.id === open) });
    assert.ok(await b.photoPath(meta, (await b.list(meta)).marks[0].photos[0]));

    // Otro no puede cambiarla ni borrarla, pero sí sumarle una foto que ve solo él.
    const [bOwn] = await b.importPhotos(meta, [photo]);
    await b.save(meta, { ...seen, name: 'Hackeada', photos: [bOwn] });
    assert.equal((await a.list(meta)).marks.find((x) => x.id === open).name, 'Base');
    assert.equal((await b.list(meta)).marks[0].photos.length, 2);
    assert.equal((await a.list(meta)).marks.find((x) => x.id === open).photos.length, 2);
    await assert.rejects(b.remove(meta, open), /otra persona/);

    // De grupo a privada: deja de estar en la carpeta compartida.
    await a.save(meta, { ...(await a.list(meta)).marks.find((x) => x.id === open), scope: 'private' });
    assert.equal((await b.list(meta)).marks.length, 0);
    assert.ok(!everything(shared).includes('Base'));

    // Cada mundo tiene las suyas; al borrar se van también las fotos propias.
    world = 'otro';
    assert.equal((await a.list(meta)).marks.length, 0);
    world = 'world';
    await a.remove(meta, secret);
    assert.equal(await a.photoPath(meta, own), null);
    assert.ok(await a.photoPath(meta, own2));

    // Archivos raros de otros no rompen nada, y las rutas no se escapan.
    fs.writeFileSync(path.join(shared, 'grupo', 'marcas-raro.json'), JSON.stringify({ name: 5, marks: { '0123456789ab': { x: 'NaN', z: 1 }, __proto__x: { x: 1, z: 1 }, abcdefabcdef: { x: 1e12, z: 1, world, icon: 'x', photos: ['../../e.png', 7] } } }));
    [m] = (await b.list(meta)).marks;
    assert.deepEqual([m.x, m.icon, m.photos.filter((p) => p.name.includes('/')).length], [30000000, 'lugar', 0]);
    assert.equal(await a.photoPath(meta, { kind: 'private', name: '../marcas.json' }), null);
    assert.equal(await a.photoPath(meta, { kind: 'group', name: '../x.png' }), null);

    // Sin compartir el server no hay marcas del grupo.
    await assert.rejects(a.save({ id: 'solo' }, { x: 1, z: 1, scope: 'group' }), /primero compartí/);
    await assert.rejects(a.save(meta, { x: 'hola', z: 1, scope: 'private' }), /coordenadas/);
  });

  await test('Mapa: imágenes en otro hilo, chicas y con caché', async () => {
    const { Maps } = core('maps.js');
    const png = core('png');
    const dir = path.join(tmp, 'mapa-server');
    const reg = path.join(dir, 'world', 'region');
    fs.mkdirSync(reg, { recursive: true });
    const file = path.join(reg, 'r.0.0.mca');
    fakeRegion(file);
    const maps = new Maps({ dataDir: path.join(tmp, 'mapa-datos'), dir: () => dir, worldName: async () => 'world' });
    const [big, small] = await Promise.all([maps.tileImage('s', 'overworld', 0, 0), maps.tileImage('s', 'overworld', 0, 0, { small: true })]);
    assert.equal(maps.pool.broken, false);
    assert.equal(png.decode(big.image).width, 512);
    assert.equal(png.decode(small.image).width, 128);
    assert.equal(await maps.tileImage('s', 'overworld', 5, 5), null);
    // La región cambió: primero la imagen anterior y después la nueva.
    fs.utimesSync(file, new Date(), new Date(Date.now() - 60000));
    assert.equal((await maps.tileImage('s', 'overworld', 0, 0, { quick: true })).stale, true);
    assert.equal((await maps.tileImage('s', 'overworld', 0, 0)).stale, false);
    assert.equal((await maps.tileImage('s', 'overworld', 0, 0, { quick: true })).stale, false);
    // Caché de una versión anterior, sin la imagen chica.
    const little = maps.cacheFile('s', 'world', 'overworld', 0, 0).replace('.png', '.chica.png');
    fs.rmSync(little);
    assert.equal(png.decode((await maps.tileImage('s', 'overworld', 0, 0, { small: true, quick: true })).image).width, 128);
    // Si los hilos no funcionan, se dibuja igual.
    maps.pool.broken = true;
    fs.utimesSync(file, new Date(), new Date(Date.now() - 90000));
    assert.ok((await maps.tile('s', 'overworld', 0, 0)).length);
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

  await test('Directo: sabe a qué compus conectadas ya les llegó el mundo', async () => {
    const { P2P } = core('p2p.js');
    const sharedId = require('crypto').randomUUID();
    const p = new P2P({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'bloque-p2p-')), machine: async () => ({ id: 'x', name: 'Yo' }) });
    p.ready = true;
    p.me = 'YO';
    p.data = { groups: { [sharedId]: { joined: true, name: 'Grupo' } } };
    // ANA ya tiene todo; BETO está conectado pero bajando; CARLA dice 100% pero
    // todavía no se enteró del estado.json nuevo; DANI no está conectado.
    const devices = ['YO', 'ANA', 'BETO', 'CARLA', 'DANI'];
    const completion = { ANA: 100, BETO: 40, CARLA: 100, DANI: 100 };
    p.api = async (method, url) => {
      if (url === '/rest/system/status') return { discoveryStatus: { 'global@https://v4/': { error: null }, 'global@https://v6/': { error: 'no route' } } };
      if (url === '/rest/system/connections') return { connections: { ANA: { connected: true }, BETO: { connected: true }, CARLA: { connected: true }, DANI: { connected: false } } };
      if (url.startsWith('/rest/config/folders/')) return { devices: devices.map((deviceID) => ({ deviceID })) };
      if (url.startsWith('/rest/db/file')) return { availability: [{ id: 'ANA' }, { id: 'BETO' }, { id: 'DANI' }] };
      if (url.startsWith('/rest/config/devices/')) return { name: `${url.split('/').pop()} (PC)#firma` };
      const m = /device=(\w+)/.exec(url);
      if (url.startsWith('/rest/db/completion') && m) return { completion: completion[m[1]], needBytes: completion[m[1]] < 100 ? 1000 : 0 };
      throw new Error(`no esperado: ${url}`);
    };
    const result = await p.delivered(sharedId, 'estado.json');
    assert.deepEqual(result.peers, ['ANA (PC)', 'BETO (PC)', 'CARLA (PC)']);
    assert.equal(result.online, true);
    assert.deepEqual(result.have, ['ANA (PC)']);
    // Nadie conectado: nadie lo tiene.
    // Nadie conectado y sin poder anunciarse en internet: el problema es de esta compu.
    p.api = async (method, url) =>
      url === '/rest/system/status'
        ? { discoveryStatus: { 'global@https://v4/': { error: 'timeout' }, 'global@https://v6/': { error: 'no route' } } }
        : url === '/rest/system/connections'
          ? { connections: {} }
          : url.startsWith('/rest/config/folders/')
            ? { devices: devices.map((deviceID) => ({ deviceID })) }
            : { availability: [] };
    assert.deepEqual(await p.delivered(sharedId, 'estado.json'), { running: true, online: false, peers: [], have: [] });
    // Sin el modo directo prendido.
    p.ready = false;
    assert.equal((await p.delivered(sharedId, 'estado.json')).running, false);
  });

  await test('Directo: si no arranca, lo vuelve a intentar solo', async () => {
    const { P2P } = core('p2p.js');
    const p = new P2P({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'bloque-p2p-')), machine: async () => ({ id: 'x', name: 'Yo' }) });
    p.data = { groups: { g: { joined: true } } };
    let tries = 0;
    p.launch = async () => {
      if (++tries < 3) throw new Error('base tomada');
      p.proc = {};
      p.ready = true;
    };
    const realRetry = p.retryLater.bind(p);
    p.retryLater = () => realRetry(20);
    await assert.rejects(p.start(), /base tomada/);
    for (let i = 0; i < 50 && !p.ready; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(tries, 3);
    assert.equal(p.ready, true);
    // Una vez apagado a propósito, no insiste.
    p.ready = false;
    p.proc = null;
    p.stopping = true;
    p.retryLater();
    assert.equal(p.retryTimer, undefined);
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

  // level.dat con el reloj del juego en `time` (lo que se usa para saber cuánto se jugó).
  const levelDat = (time) => {
    const nbt = core('nbt');
    const { TAG, TYPES } = nbt;
    const typed = (obj, types) => Object.defineProperty(obj, TYPES, { value: types, enumerable: false });
    const root = typed({ Data: typed({ Time: BigInt(time), LevelName: 'world' }, { Time: TAG.LONG, LevelName: TAG.STRING }) }, { Data: TAG.COMPOUND });
    return zlib.gzipSync(nbt.serialize(root));
  };
  // Dos compus (Ana y Beto) con el mismo server compartido en `folder`.
  const pair = async (label) => {
    const { Shared } = core('shared.js');
    const { ServerStore } = core('servers');
    const folder = path.join(tmp, `${label}-grupo`);
    fs.mkdirSync(folder);
    const make = (who) => {
      const store = new ServerStore(path.join(tmp, `${label}-${who}`));
      const s = new Shared(store, path.join(tmp, `${label}-${who}`));
      s.machine = { id: who, name: who };
      return { store, s };
    };
    const a = make('ana');
    const dir = path.join(a.store.root, 'srv-aaaaaa');
    fs.mkdirSync(path.join(dir, 'world'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'world', 'level.dat'), levelDat(1000));
    fs.writeFileSync(path.join(dir, 'world', 'r.0.0.mca'), 'mundo inicial');
    await a.store.writeMeta({ id: 'srv-aaaaaa', name: 'X', type: 'paper', mcVersion: '26.3', port: 25565, createdAt: 'x' });
    await a.s.share('srv-aaaaaa', folder, { p2p: true });
    a.id = 'srv-aaaaaa';
    const b = make('beto');
    b.id = (await b.s.join(folder, { p2p: true })).id;
    const world = (who) => fs.readFileSync(path.join(who.store.dir(who.id), 'world', 'r.0.0.mca'), 'utf8');
    const play = (who, ticks, text) => {
      fs.writeFileSync(path.join(who.store.dir(who.id), 'world', 'level.dat'), levelDat(ticks));
      fs.writeFileSync(path.join(who.store.dir(who.id), 'world', 'r.0.0.mca'), text);
    };
    return { folder, a, b, world, play };
  };
  // Lo que hace Syncthing cuando dos compus escribieron el mismo archivo sin verse:
  // se queda con una y la otra la deja como "<nombre>.sync-conflict-…".
  const syncthingMerge = (folder, winner, loser) => {
    for (const rel of fs.readdirSync(loser, { recursive: true }).map(String)) {
      const from = path.join(loser, rel);
      if (fs.statSync(from).isDirectory()) continue;
      const to = path.join(winner, rel);
      if (!fs.existsSync(to)) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
      } else if (!fs.readFileSync(to).equals(fs.readFileSync(from))) {
        const ext = path.extname(rel);
        fs.copyFileSync(from, path.join(winner, `${rel.slice(0, -ext.length)}.sync-conflict-20261201-231653-RGIQG3M${ext}`));
      }
    }
    fs.rmSync(folder, { recursive: true, force: true });
    fs.cpSync(winner, folder, { recursive: true });
  };

  await test('Compartido: una compu dormida que guarda un mundo viejo no pisa lo jugado', async () => {
    const { folder, a, b, world, play } = await pair('dormida');
    const beto = `${folder}-beto`;
    const ana = `${folder}-ana`;
    fs.cpSync(folder, beto, { recursive: true });
    fs.cpSync(folder, ana, { recursive: true });
    // Beto juega 2 horas y guarda. Ana (con la compu recién despierta, sin
    // haber recibido lo de Beto) cambia un ajuste y guarda DESPUÉS.
    await b.store.setFlags(b.id, { shared: { ...(await b.store.get(b.id)).shared, folder: beto } });
    play(b, 145000, 'lo que jugó beto');
    await b.s.push(await b.store.get(b.id));
    await a.store.setFlags(a.id, { shared: { ...(await a.store.get(a.id)).shared, folder: ana } });
    await a.s.push(await a.store.get(a.id));
    // Syncthing se queda con el estado.json de Ana (el último escrito).
    syncthingMerge(folder, ana, beto);
    for (const who of [a, b]) await who.store.setFlags(who.id, { shared: { ...(await who.store.get(who.id)).shared, folder } });
    assert.equal(JSON.parse(fs.readFileSync(path.join(folder, 'estado.json'), 'utf8')).savedBy, 'ana');
    // Aun así, la del grupo es la de Beto.
    assert.equal((await a.s.status(await a.store.get(a.id))).savedBy, 'beto');
    // Beto prende: se queda con lo suyo, no le baja el mundo viejo.
    await b.s.pull(await b.store.get(b.id));
    assert.equal(world(b), 'lo que jugó beto');
    // Ana prende: le llega lo de Beto.
    await a.s.pull(await a.store.get(a.id));
    assert.equal(world(a), 'lo que jugó beto');
    // Beto guarda de nuevo: queda una sola versión vigente y las copias en conflicto se limpian.
    play(b, 150000, 'beto sigue');
    await b.s.push(await b.store.get(b.id));
    assert.ok(!fs.readdirSync(folder).some((n) => n.startsWith('estado.sync-conflict')));
    await a.s.pull(await a.store.get(a.id));
    assert.equal(world(a), 'beto sigue');
    // El historial muestra una sola vez cada versión.
    const versions = await a.s.versions(await a.store.get(a.id));
    const revs = versions.filter((v) => v.rev).map((v) => `${v.rev}:${v.conflict}`);
    assert.equal(new Set(revs).size, revs.length);
  });

  await test('Compartido: una compu con copia vieja no vuelve a cerrar el Nether que otro abrió', async () => {
    const { a, b, world, play } = await pair('dims');
    // Los dos arrancan con el Nether y el End cerrados.
    await a.store.setFlags(a.id, { closedDims: { nether: true, end: true } });
    play(a, 2000, 'ana cerró');
    await a.s.push(await a.store.get(a.id));
    await b.s.pull(await b.store.get(b.id));
    // Ana abre el Nether y guarda.
    await a.store.setFlags(a.id, { closedDims: { nether: false, end: true } });
    await a.s.push(await a.store.get(a.id));
    // Beto, sin haber recibido eso, juega más tiempo y guarda: gana su mundo…
    play(b, 90000, 'beto jugó mucho');
    await b.s.push(await b.store.get(b.id));
    await a.s.pull(await a.store.get(a.id));
    assert.equal(world(a), 'beto jugó mucho');
    // …pero el Nether sigue abierto, en las dos compus.
    for (const who of [a, b]) assert.deepEqual((await who.store.get(who.id)).closedDims, { nether: false, end: true });
    // Y lo que cambió Beto sin que Ana lo tocara también se respeta.
    await b.store.setFlags(b.id, { closedDims: { nether: false, end: false } });
    await b.s.push(await b.store.get(b.id));
    await a.s.pull(await a.store.get(a.id));
    assert.deepEqual((await a.store.get(a.id)).closedDims, { nether: false, end: false });
  });

  await test('Compartido: si la compu que tiene lo último no está, se prende igual sin perder nada', async () => {
    const { folder, a, b, world, play } = await pair('apagada');
    // Beto juega y guarda, pero su compu se apaga antes de pasar el mundo:
    // a Ana le llega la lista (estado y versión) pero no los archivos.
    const beto = `${folder}-beto`;
    fs.cpSync(folder, beto, { recursive: true });
    await b.store.setFlags(b.id, { shared: { ...(await b.store.get(b.id)).shared, folder: beto } });
    play(b, 90000, 'lo de beto');
    await b.s.push(await b.store.get(b.id));
    const objects = (dir) => new Set(fs.readdirSync(path.join(dir, 'objetos'), { recursive: true }).map(String));
    const had = objects(folder);
    fs.cpSync(beto, folder, { recursive: true, filter: (src) => !src.includes(`${path.sep}objetos${path.sep}`) || had.has(path.relative(path.join(beto, 'objetos'), src)) || fs.statSync(src).isDirectory() });
    // Antes: "Todavía se está bajando… (99%)" y no dejaba prender.
    await assert.rejects(a.s.pull(await a.store.get(a.id)), /No tenés la última copia/);
    const opts = { offline: true };
    await a.s.pull(await a.store.get(a.id), null, opts);
    assert.equal(opts.usedLocal.savedBy, 'beto');
    assert.equal(world(a), 'mundo inicial');
    // Ana juega más que Beto: al apagar, la de Ana queda como la del grupo.
    play(a, 200000, 'lo de ana');
    await a.s.push(await a.store.get(a.id));
    // Cuando Beto vuelve, se queda lo de Ana y lo de Beto está en el historial.
    fs.cpSync(beto, folder, { recursive: true, filter: (src) => !/estado.*\.json$/.test(src) });
    await b.store.setFlags(b.id, { shared: { ...(await b.store.get(b.id)).shared, folder } });
    await b.s.pull(await b.store.get(b.id));
    assert.equal(world(b), 'lo de ana');
    const versions = await b.s.versions(await b.store.get(b.id));
    assert.ok(versions.some((v) => v.savedBy === 'beto' && !v.current), 'lo de Beto tiene que estar en el historial');
  });

  await test('Compartido: muestra cuánto va llegando de la copia de otro', async () => {
    const { folder, a, b, play } = await pair('llegando');
    // Al principio Beto ya tiene la misma versión: no hay nada que bajar.
    assert.equal((await b.s.status(await b.store.get(b.id))).incoming, null);
    const ana = `${folder}-ana`;
    fs.cpSync(folder, ana, { recursive: true });
    await a.store.setFlags(a.id, { shared: { ...(await a.store.get(a.id)).shared, folder: ana } });
    fs.writeFileSync(path.join(a.store.dir(a.id), 'world', 'r.1.0.mca'), Buffer.alloc(3000, 1));
    play(a, 90000, 'lo de ana');
    await a.s.push(await a.store.get(a.id));
    // A Beto le llega la lista, pero ningún archivo nuevo.
    const objects = (dir) => new Set(fs.readdirSync(path.join(dir, 'objetos'), { recursive: true }).map(String));
    const had = objects(folder);
    const fresh = [...objects(ana)].filter((rel) => !had.has(rel) && fs.statSync(path.join(ana, 'objetos', rel)).isFile());
    fs.cpSync(ana, folder, { recursive: true, filter: (src) => !src.includes(`${path.sep}objetos${path.sep}`) || had.has(path.relative(path.join(ana, 'objetos'), src)) || fs.statSync(src).isDirectory() });
    let inc = (await b.s.status(await b.store.get(b.id))).incoming;
    assert.equal(inc.savedBy, 'ana');
    assert.equal(inc.ready, false);
    assert.equal(inc.percent, 0);
    assert.ok(inc.total > 3000);
    await assert.rejects(b.s.pull(await b.store.get(b.id)), /No tenés la última copia/);
    // Llega el archivo grande: avanza la barra.
    const big = fresh.reduce((x, y) => (fs.statSync(path.join(ana, 'objetos', x)).size >= fs.statSync(path.join(ana, 'objetos', y)).size ? x : y));
    fs.mkdirSync(path.dirname(path.join(folder, 'objetos', big)), { recursive: true });
    fs.copyFileSync(path.join(ana, 'objetos', big), path.join(folder, 'objetos', big));
    inc = (await b.s.status(await b.store.get(b.id))).incoming;
    assert.equal(inc.ready, false);
    assert.ok(inc.percent > 50 && inc.percent < 100, `va ${inc.percent}%`);
    // Llega todo: lista para prender, y al prender ya no hay nada que bajar.
    fs.cpSync(ana, folder, { recursive: true });
    inc = (await b.s.status(await b.store.get(b.id))).incoming;
    assert.equal(inc.ready, true);
    await b.s.pull(await b.store.get(b.id));
    assert.equal((await b.s.status(await b.store.get(b.id))).incoming, null);
  });

  await test('Compartido: volver a una versión anterior (con menos juego) les llega a todos', async () => {
    const { a, b, world, play } = await pair('restaurar');
    play(a, 5000, 'primera');
    await a.s.push(await a.store.get(a.id));
    const old = (await a.s.versions(await a.store.get(a.id))).find((v) => v.current).name;
    play(a, 9000, 'segunda');
    await a.s.push(await a.store.get(a.id));
    await b.s.pull(await b.store.get(b.id));
    assert.equal(world(b), 'segunda');
    await a.s.restoreVersion(a.id, old);
    assert.equal(world(a), 'primera');
    await b.s.pull(await b.store.get(b.id));
    assert.equal(world(b), 'primera');
  });

  await test('Estadísticas: el mismo jugador con dos identificadores sale una vez', () => {
    const { mergeByName } = core('stats.js');
    const list = mergeByName([{ uuid: 'a', name: 'toinco', hours: 4, mined: 10 }, { uuid: 'b', name: 'Toinco', hours: 1, mined: 5 }, { uuid: 'c', name: 'otro', hours: 2, mined: 1 }]);
    assert.deepEqual(list, [{ uuid: 'a', name: 'toinco', hours: 5, mined: 15 }, { uuid: 'c', name: 'otro', hours: 2, mined: 1 }]);
  });

  await test('Texturas: varios packs en Paper, uno solo en los demás', async () => {
    const t = core('texturepacks');
    const dir = path.join(tmp, 'texturas');
    fs.mkdirSync(dir, { recursive: true });
    const lookup = async (id) => ({ url: `https://cdn.modrinth.com/${id}.zip`, sha1: 'ab'.repeat(20) });
    const opts = { binDir: path.join(__dirname, '..', 'bin'), lookup };
    // Como lo dejaba una versión vieja: un solo pack, en server.properties.
    let meta = { id: 'x', type: 'paper', releaseTime: '2026-09-15T00:00:00Z', resourcePack: { id: 'uno', title: 'Uno', required: false } };
    let props = { 'resource-pack': 'https://cdn.modrinth.com/viejo.zip', 'resource-pack-sha1': 'cd'.repeat(20) };
    const store = { dir: () => dir, properties: async () => props, setProps: async (_id, p) => (props = { ...props, ...p }), setFlags: async (_id, f) => (meta = { ...meta, ...f }) };
    await t.beforeStart(store, { ...meta }, opts);
    assert.equal(meta.resourcePack.packs[0].url, 'https://cdn.modrinth.com/viejo.zip');
    assert.equal(props['resource-pack'], '');
    await t.change(store, meta, { add: { id: 'dos', title: 'Dos' } }, opts);
    await t.change(store, meta, { add: { id: 'dos', title: 'Dos' } }, opts);
    assert.deepEqual(t.packsOf(meta).map((p) => p.id), ['uno', 'dos']);
    const file = path.join(dir, 'plugins', t.PLUGIN, 'packs.txt');
    let lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines[0], 'opcional');
    assert.equal(lines.length, 3);
    assert.ok(/^[0-9a-f-]{36}\t[0-9a-f]{40}\thttps:/.test(lines[2]));
    assert.ok(fs.existsSync(path.join(dir, 'plugins', `${t.PLUGIN}.jar`)));
    await t.change(store, meta, { required: true }, opts);
    assert.ok(fs.readFileSync(file, 'utf8').startsWith('obligatorio'));
    // Pasa a Fabric: queda el primero en server.properties y se va el plugin.
    meta = { ...meta, type: 'fabric' };
    await t.beforeStart(store, meta, opts);
    assert.ok(props['resource-pack'].includes('viejo.zip') && props['require-resource-pack'] === true);
    assert.ok(!fs.existsSync(path.join(dir, 'plugins', `${t.PLUGIN}.jar`)));
    meta = { ...meta, type: 'paper' };
    await t.change(store, meta, { remove: 'uno' }, opts);
    await t.change(store, meta, { remove: 'dos' }, opts);
    assert.equal(meta.resourcePack, null);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), 'opcional');
  });

  await test('Roles: un miembro mira y prende, pero no cambia nada', () => {
    const roles = core('roles');
    const preload = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'preload.js'), 'utf8');
    const calls = new Set([...preload.split('const EVENTS')[0].matchAll(/^  '([^']+)',$/gm)].map((m) => m[1]));
    for (const c of roles.MEMBER_CALLS) assert.ok(calls.has(c), `${c} no existe`);
    for (const c of ['server:start', 'server:stop', 'group:photos', 'group:openPhoto', 'group:vote', 'chat:send', 'shared:joinByCode']) assert.ok(roles.allowed(c), c);
    // Nada que suene a cambiar el server puede colarse en la lista.
    const verbs = /:(set(?!tings)|create|delete|remove|install|update|restore|command|ban|mute|kick|warn|unban|unmute|switch|import|add|save(?!s)|apply|rename|clean|change|share|invite)/;
    const fine = new Set(['group:setPhotosPrivate', 'mc:update', 'update:install', 'settings:set', 'wake:set', 'web:set', 'connection:set', 'servers:setRam', 'marks:importPhotos', 'marks:remove', 'marks:save', 'photoGroups:create', 'photoGroups:rename', 'photoGroups:set', 'personal:add', 'personal:remove']);
    for (const c of roles.MEMBER_CALLS) assert.ok(!verbs.test(c) || fine.has(c), `${c} no debería estar permitido`);
    for (const c of ['server:command', 'invites:setAdmin', 'group:addPhotos', 'photoGroups:remove', 'canal:nuevo']) assert.throws(() => roles.requireAllowed(c, [], false), /Solo un admin/);
    assert.ok(roles.allowed('client:prepare', ['x', { sodium: true }]));
    assert.ok(!roles.allowed('client:prepare', ['x', { forGroup: true }]));
    // Lo propio sí; recomendarle extras a todo el grupo, no.
    for (const c of ['personal:list', 'personal:search', 'personal:add', 'personal:remove']) assert.ok(roles.allowed(c), c);
    assert.throws(() => roles.requireAllowed('client:groupExtras', ['x', { sodium: true }], false), /Solo un admin/);
    assert.ok(roles.allowed('connection:set', ['x', { mode: 'tailscale' }]));
    assert.ok(!roles.allowed('connection:set', ['x', { mode: 'tailscale', port: 25570 }]));
    assert.ok(roles.allowed('diagnose:fix', ['x', { kind: 'retry-tunnel' }]));
    assert.ok(!roles.allowed('diagnose:fix', ['x', { kind: 'command', command: 'op yo' }]));
    roles.requireAllowed('server:command', [], true);
  });

  await test('Roles: un admin maneja los invitados desde su compu igual que el dueño', async () => {
    const { Invites } = core('invites');
    const { GithubAccess, codeHash } = core('github');
    let data = { invitados: [{ nombre: 'Dueño', hash: codeHash('BLOQ-AAAA-AAAA'), admin: true }] };
    const remote = (inv) => {
      inv.read = async () => ({ sha: '1', data: JSON.parse(JSON.stringify(data)) });
      inv.write = async (file) => ((data = JSON.parse(JSON.stringify(file.data))), file);
    };
    // La compu del dueño (con gh) invita a "Yo 2" y lo hace admin.
    const owner = new Invites({ dir: path.join(tmp, 'inv-dueño') });
    owner.access = async () => ({ token: 'token-del-dueño', secret: owner.localSecret() });
    remote(owner);
    const { code } = await owner.add('Yo 2');
    assert.equal(data.invitados[1].llave, undefined);
    await owner.setAdmin('Yo 2', true);
    assert.ok(data.invitados[1].llave && data.invitados[1].codigo);
    assert.ok(!JSON.stringify(data).includes('token-del-dueño') && !JSON.stringify(data).includes(code));
    // En otra compu, "Yo 2" entra con su código y abre la llave.
    const dir = path.join(tmp, 'inv-yo2');
    fs.mkdirSync(dir, { recursive: true });
    const gh = new GithubAccess({ dataDir: dir });
    gh.configured = () => true;
    gh.invited = async () => data.invitados;
    assert.equal((await gh.check({ code })).admin, true);
    const key = await gh.adminKey();
    assert.equal(key.token, 'token-del-dueño');
    // Sin gh, esa compu usa la llave: ve los códigos e invita como el dueño.
    const mine = new Invites({ dir, github: gh });
    mine.ghCanPush = async () => false;
    mine.canPush = async (token) => token === 'token-del-dueño';
    remote(mine);
    const list = await mine.list();
    assert.deepEqual(list.map((i) => [i.nombre, i.admin, i.code]), [['Dueño', true, null], ['Yo 2', true, code]]);
    const other = await mine.add('Amigo');
    await mine.setAdmin('Amigo', true);
    assert.ok(data.invitados[2].llave);
    // El dueño ve el código de quien invitó el otro admin.
    assert.equal((await owner.list()).find((i) => i.nombre === 'Amigo').code, other.code);
    // Al sacarle el admin, se le saca la llave.
    await owner.setAdmin('Amigo', false);
    assert.equal(data.invitados[2].llave, undefined);
    // Un admin que entró con una Bloque vieja (sin el código guardado) lo pone una vez.
    await gh.save({ code: undefined });
    assert.deepEqual(await gh.adminKey(), { needsCode: true });
    await assert.rejects(gh.rememberCode('BLOQ-ZZZZ-ZZZZ'), /no es tu código/);
    await gh.rememberCode(code.toLowerCase());
    assert.equal((await gh.adminKey()).token, 'token-del-dueño');
  });

  await test('Roles: el dueño elige admins y no se puede quedar afuera', async () => {
    const { Invites } = core('invites');
    const inv = new Invites({ dir: path.join(tmp, 'roles') });
    let data = { invitados: [{ nombre: 'Dueño', hash: 'a', admin: true }, { nombre: 'Amigo', hash: 'b' }] };
    inv.access = async () => ({ token: 't', secret: null });
    inv.read = async () => ({ sha: '1', data: JSON.parse(JSON.stringify(data)) });
    inv.write = async (file) => ((data = file.data), file);
    await inv.setAdmin('amigo', true);
    assert.deepEqual((await inv.list()).map((i) => [i.admin, i.owner]), [[true, true], [true, false]]);
    await assert.rejects(inv.setAdmin('Dueño', false), /dueño/);
    await assert.rejects(inv.remove('Dueño'), /dueño/);
    await assert.rejects(inv.setAdmin('Nadie', true), /No hay nadie/);
    await inv.setAdmin('Amigo', false);
    assert.equal(data.invitados[1].admin, undefined);
    await inv.setAdmin('Amigo', true);
    await inv.remove('Amigo');
    assert.equal(data.invitados.length, 1);
  });

  await test('Roles: el código dice si es admin, también sin internet', async () => {
    const { GithubAccess, codeHash } = core('github');
    const dir = path.join(tmp, 'roles-gh');
    fs.mkdirSync(dir, { recursive: true });
    const gh = new GithubAccess({ dataDir: dir });
    gh.configured = () => true;
    let list = [{ nombre: 'Amigo', hash: codeHash('BLOQ-1'), admin: true }];
    gh.invited = async () => list;
    assert.equal((await gh.check({ code: 'BLOQ-1' })).admin, true);
    const online = gh.invited;
    gh.invited = async () => { throw new Error('sin internet'); };
    assert.equal((await gh.check()).admin, true);
    gh.invited = online;
    list = [{ nombre: 'Amigo', hash: codeHash('BLOQ-1') }];
    assert.equal((await gh.check()).admin, false);
    list = [];
    assert.ok(!(await gh.check()).admin);
  });

  // ---------- Bugs que ya pasaron una vez ----------

  const bugStore = async (name, meta = {}) => {
    const { ServerStore } = core('servers');
    const dir = path.join(tmp, name);
    const store = new ServerStore(dir);
    fs.mkdirSync(store.dir('uno'), { recursive: true });
    await store.writeMeta({ id: 'uno', name: 'Uno', type: 'paper', mcVersion: '1.21.4', createdAt: '2026-01-01T00:00:00.000Z', ...meta });
    return store;
  };

  await test('Server: dos cambios a la vez no se borran entre sí', async () => {
    const store = await bugStore('bug-flags');
    await Promise.all([...Array(20)].map((_, i) => store.setFlags('uno', (m) => ({ lista: [...(m.lista || []), i] }))));
    await Promise.all([...Array(10)].map((_, i) => store.setProps('uno', { [`clave-${i}`]: i })));
    assert.strictEqual((await store.get('uno')).lista.length, 20);
    assert.strictEqual(Object.keys(await store.properties('uno')).length, 10);
    assert.deepStrictEqual(fs.readdirSync(store.dir('uno')).filter((n) => n.endsWith('.tmp')), []);
  });

  await test('Server: de NeoForge a Forge arranca el recién instalado', async () => {
    const dir = path.join(tmp, 'bug-forge');
    for (const f of ['net/neoforged/neoforge/21.1.77', 'net/minecraftforge/forge/1.21.1-52.0.1']) {
      fs.mkdirSync(path.join(dir, 'libraries', f), { recursive: true });
      fs.writeFileSync(path.join(dir, 'libraries', f, 'unix_args.txt'), '');
    }
    const { detectLaunch } = core('servers');
    assert.match((await detectLaunch(dir, '52.0.1')).unixArgs, /minecraftforge/);
    assert.match((await detectLaunch(dir, '21.1.77')).unixArgs, /neoforged/);
  });

  await test('Backup: si el server no confirma que guardó, vuelve a guardar solo', async () => {
    const { Backups } = core('backups');
    const store = await bugStore('bug-backup');
    const sent = [];
    const runner = { proc: {}, state: () => ({}), sendCommand: (c) => sent.push(c), waitForLine: () => Promise.reject(new Error('no confirmó')) };
    await assert.rejects(new Backups(store, runner).pauseSaving(), /no confirmó/);
    assert.deepStrictEqual(sent, ['save-off', 'save-all flush', 'save-on']);
  });

  await test('Sincronizar: un archivo que cambia mientras se copia no queda dañado', async () => {
    const { SyncStore } = core('sync');
    const data = path.join(tmp, 'bug-sync');
    const server = path.join(data, 'server');
    const folder = path.join(data, 'carpeta');
    fs.mkdirSync(path.join(server, 'world'), { recursive: true });
    const file = path.join(server, 'world', 'r.0.0.mca');
    fs.writeFileSync(file, 'viejo');
    const sync = new SyncStore(data);
    // Como si hubiera cambiado justo después de calcularle el hash.
    const stat = fs.statSync(file);
    fs.mkdirSync(path.join(data, 'sync-cache'), { recursive: true });
    fs.writeFileSync(path.join(data, 'sync-cache', 'x.json'), JSON.stringify({ 'world/r.0.0.mca': { size: stat.size, mtimeMs: Math.floor(stat.mtimeMs), h: 'ab'.repeat(32) } }));
    await sync.upload(folder, server, 'x', new Set(), { version: 1 }, '000001.json');
    const out = path.join(data, 'otro');
    fs.mkdirSync(out);
    await sync.download(folder, out, 'y', new Set(), await sync.manifest(folder, '000001.json'));
    assert.strictEqual(fs.readFileSync(path.join(out, 'world', 'r.0.0.mca'), 'utf8'), 'viejo');
    // Una lista con rutas raras no escribe afuera.
    const m = await sync.manifest(folder, '000001.json');
    const h = m.files['world/r.0.0.mca'].h;
    m.files = { '..\\..\\malo.txt': { h }, '../malo.txt': { h }, 'C:malo.txt': { h }, 'bien.txt': { h } };
    await sync.download(folder, out, 'y', new Set(), m);
    assert.deepStrictEqual(fs.readdirSync(out), ['bien.txt']);
  });

  await test('Sincronizar: se borran los conflictos más viejos, no los de un nombre', async () => {
    const { SyncStore } = core('sync');
    const folder = path.join(tmp, 'bug-conflictos');
    fs.mkdirSync(path.join(folder, 'versiones'), { recursive: true });
    const add = (who, day) => fs.writeFileSync(path.join(folder, 'versiones', `conflicto-${who}-${day}.json`), JSON.stringify({ savedAt: `2026-11-0${day}T00:00:00.000Z`, files: {} }));
    for (const day of [1, 2, 3, 4, 5]) add('Zoe', day);
    add('Ana', 6);
    await new SyncStore(tmp).prune(folder);
    const left = fs.readdirSync(path.join(folder, 'versiones'));
    assert.ok(left.includes('conflicto-Ana-6.json') && !left.includes('conflicto-Zoe-1.json') && left.length === 5, left.join());
  });

  await test('Compartido: si no se pudo copiar, se puede probar de nuevo', async () => {
    const { Shared } = core('shared');
    const store = await bugStore('bug-compartir');
    const folder = path.join(tmp, 'bug-carpeta');
    fs.mkdirSync(folder);
    const shared = new Shared(store, store.dataDir);
    const { upload } = shared.sync;
    shared.sync.upload = async () => {
      throw new Error('sin espacio');
    };
    await assert.rejects(shared.share('uno', folder), /sin espacio/);
    assert.ok(!(await store.get('uno')).shared);
    shared.sync.upload = upload;
    assert.strictEqual((await shared.share('uno', folder)).shared.version, 1);
  });

  await test('Compartido: con túnel del grupo, la dirección es una sola para todos', async () => {
    const { Shared } = core('shared');
    const store = await bugStore('bug-tunel-grupo');
    const folder = path.join(tmp, 'bug-tunel-grupo-carpeta');
    fs.mkdirSync(folder);
    const shared = new Shared(store, store.dataDir);
    let meta = await shared.share('uno', folder);
    // Antes se guardaba la IP de Tailscale de quien lo prendía.
    await shared.setAddress(meta, '100.96.207.84');
    assert.strictEqual((await shared.status(meta)).address, '100.96.207.84', 'sin túnel del grupo, se muestra la que hay');
    await shared.setTunnel(meta, 'abc123');
    meta = await store.get('uno');
    let st = await shared.status(meta);
    assert.ok(st.hasTunnel && st.address === null);
    assert.strictEqual(await shared.tunnelSecret(meta), 'abc123');
    await shared.setAddress(meta, '100.96.207.84');
    assert.strictEqual((await shared.status(meta)).address, null, 'una IP de Tailscale no es la del túnel');
    await shared.setAddress(meta, 'algo.joinmc.link');
    st = await shared.status(meta);
    assert.strictEqual(st.address, 'algo.joinmc.link');
  });

  await test('Actualizar en Windows: la nueva se copia en lugar de la vieja (app.asar como archivo)', async () => {
    const { installOver } = core('updater');
    const root = path.join(tmp, 'upd-ok', "José O'Neil");
    const target = path.join(root, 'Bloque');
    const source = path.join(tmp, 'upd-ok', 'nueva');
    fs.mkdirSync(path.join(target, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(target, 'Bloque.exe'), 'vieja');
    fs.writeFileSync(path.join(target, 'resources', 'app.asar'), 'vieja');
    fs.writeFileSync(path.join(target, 'resources', 'sobra.txt'), 'de la vieja');
    fs.mkdirSync(path.join(root, 'Bloque.viejo-1'));
    fs.mkdirSync(path.join(source, 'resources', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(source, 'Bloque.exe'), 'nueva');
    fs.writeFileSync(path.join(source, 'resources', 'app.asar'), 'nueva');
    fs.writeFileSync(path.join(source, 'resources', 'bin', 'x'), '1');
    const log = path.join(tmp, 'upd-ok', 'instalar.log');
    assert.strictEqual(await installOver({ pid: 0, target, source, log }), true);
    assert.strictEqual(fs.readFileSync(path.join(target, 'Bloque.exe'), 'utf8'), 'nueva');
    assert.strictEqual(fs.readFileSync(path.join(target, 'resources', 'app.asar'), 'utf8'), 'nueva');
    assert.ok(fs.existsSync(path.join(target, 'resources', 'bin', 'x')));
    assert.ok(!fs.existsSync(path.join(target, 'resources', 'sobra.txt')), 'no quedan archivos de la vieja');
    assert.deepStrictEqual(fs.readdirSync(root), ['Bloque'], 'se borran la vieja y los restos');
    assert.ok(fs.readFileSync(log, 'utf8').includes('Actualizada'));
  });

  await test('Actualizar en Windows: espera a que se cierre la vieja y, si no se puede copiar, la deja como estaba', async () => {
    const { installOver } = core('updater');
    const root = path.join(tmp, 'upd-falla');
    const target = path.join(root, 'Bloque');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'Bloque.exe'), 'vieja');
    const log = path.join(root, 'instalar.log');
    // Un proceso que tarda en cerrarse: tiene que esperarlo.
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1200)']);
    const t0 = Date.now();
    const ok = await installOver({ pid: child.pid, target, source: path.join(root, 'no-existe'), log, retries: 2, retryMs: 10 });
    assert.ok(Date.now() - t0 >= 1000, 'esperó a que se cierre');
    assert.strictEqual(ok, false);
    assert.strictEqual(fs.readFileSync(path.join(target, 'Bloque.exe'), 'utf8'), 'vieja');
    assert.ok(fs.readFileSync(log, 'utf8').includes('vuelve la versión anterior'));
  });

  await test('Compartido: dos cambios seguidos no se pisan ni sueltan el server prendido', async () => {
    const { Shared } = core('shared');
    const store = await bugStore('bug-turnos');
    const folder = path.join(tmp, 'bug-turnos-carpeta');
    fs.mkdirSync(folder);
    const shared = new Shared(store, store.dataDir);
    await shared.share('uno', folder);
    await Promise.all([1, 2, 3].map((n) => shared.withSession('uno', () => store.setFlags('uno', { [`c${n}`]: n }))));
    assert.strictEqual((await store.get('uno')).shared.version, 4);
    // Se prende mientras otro cambio espera su turno: ese ya no toma ni suelta nada.
    let on = false;
    shared.hosting = () => on;
    const start = shared.exclusive('uno', async () => {
      const meta = await store.get('uno');
      await shared.acquire(meta);
      shared.startHeartbeat(meta);
      on = true;
    });
    await Promise.all([start, shared.withSession('uno', () => store.setFlags('uno', { c4: 4 }))]);
    const meta = await store.get('uno');
    assert.ok(await shared.lockInfo(meta));
    // Un aviso en marcha al apagar no lo vuelve a marcar como prendido.
    shared.beatNow('uno');
    await shared.release(meta);
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(await shared.lockInfo(meta), null);
  });

  await test('Región: un archivo sin relleno al final no corre los demás chunks', async () => {
    const region = core('region');
    const file = path.join(tmp, 'r.0.0.mca');
    fakeRegion(file, { inhabited: 10 });
    const one = fs.readFileSync(file);
    const chunk = one.subarray(8192);
    const count = one[3];
    const buf = Buffer.alloc(8192 + count * 4096 * 3);
    // Tres chunks; el primero por orden es el último del archivo y está cortado.
    for (const [i, at] of [[0, 2 + count * 2], [1, 2], [2, 2 + count]]) {
      buf.writeUInt32BE((at << 8) | count, i * 4);
      chunk.copy(buf, at * 4096);
    }
    const used = 5 + chunk.readUInt32BE(0);
    fs.writeFileSync(file, buf.subarray(0, 8192 + count * 4096 * 2 + used));
    await region.rewriteWithout(file, [2]);
    const out = fs.readFileSync(file);
    for (const loc of region.locations(out).filter(Boolean)) assert.ok(region.readChunk(out, loc, file), `chunk ${loc.index}`);
  });

  await test('NBT: los emojis quedan como los escribe Java', () => {
    const nbt = core('nbt');
    const bytes = nbt.serialize({ LevelName: 'Casa 🏠 ñ' });
    assert.ok(bytes.includes(Buffer.from([0xed, 0xa0, 0xbc, 0xed, 0xbf, 0xa0])));
    assert.strictEqual(nbt.parse(bytes).LevelName, 'Casa 🏠 ñ');
  });

  await test('Jugadores: los de Bedrock mantienen su número', async () => {
    const { Players } = core('players');
    const store = await bugStore('bug-bedrock', { onlineMode: false });
    const list = [{ uuid: '00000000-0000-0000-0009-01f64f65c7c3', name: '.Toinco' }, { uuid: 'mal', name: 'Pepe' }];
    fs.writeFileSync(path.join(store.dir('uno'), 'whitelist.json'), JSON.stringify(list));
    const players = new Players(store, { state: () => ({ players: [] }) });
    await players.fixUuids('uno');
    const after = JSON.parse(fs.readFileSync(path.join(store.dir('uno'), 'whitelist.json'), 'utf8'));
    assert.strictEqual(after[0].uuid, list[0].uuid);
    assert.notStrictEqual(after[1].uuid, 'mal');
    await assert.rejects(players.setRole('uno', '.Toinco', 'admin'), /Bedrock/);
    assert.ok(!(await store.get('uno')).roles);
  });

  await test('Consola: el chat no puede hacer aparecer jugadores', () => {
    const { ServerRunner } = core('runner');
    const r = new ServerRunner({});
    r.status = 'running';
    for (const line of ['[12:00:00 INFO]: Ana joined the game', '[12:00:00] [Server thread/INFO]: Beto joined the game', '[01Dec2026 12:00:00.000] [Server thread/INFO] [net.minecraft.server.MinecraftServer/]: Ceci joined the game', '[12:00:00 INFO]: .Dani joined the game', '[12:44:40] [Server thread/INFO]: System chat: Eli joined the game']) r.handleLine(line, 'out');
    for (const line of ['[12:00:00 INFO]: <Ana> ]: Falso joined the game', '[12:00:00 INFO]: * Ana ]: Falso joined the game', '[12:00:00 INFO]: [Not Secure] <Ana> x]: Falso joined the game', '[12:00:00] [Server thread/INFO]: System chat: <Ana> Falso joined the game', '[12:00:00] [Server thread/INFO]: System chat: [Bloque] Falso joined the game']) r.handleLine(line, 'out');
    assert.deepStrictEqual(r.state().players, ['.Dani', 'Ana', 'Beto', 'Ceci', 'Eli']);
    r.handleLine('[12:46:51] [Server thread/INFO]: System chat: Eli left the game', 'out');
    assert.ok(!r.state().players.includes('Eli'));
    r.handleLine('[12:00:00 INFO]: Ana left the game', 'out');
    assert.ok(!r.state().players.includes('Ana'));
  });

  await test('Chat entre compus: cifrado, revisado y de ida y vuelta', async () => {
    const chatwire = core('chatwire');
    const http = require('http');
    const { key } = chatwire.channel('grupo-1');
    assert.deepStrictEqual(chatwire.unseal(key, chatwire.seal(key, { a: 1 })), { a: 1 });
    assert.throws(() => chatwire.unseal(chatwire.channel('otro').key, chatwire.seal(key, { a: 1 })));
    assert.strictEqual(chatwire.clean({ t: 'say', from: 'x', name: 'Ana', text: '' , id: '1' }), null);
    assert.strictEqual(chatwire.clean({ t: 'raro', from: 'x' }), null);
    const said = chatwire.clean({ t: 'say', id: '1', from: 'x', name: 'Ana\n§', text: 'hola\r\nque tal', at: 'cualquiera' });
    assert.strictEqual(said.text, 'hola que tal');
    assert.ok(!said.name.includes('\n'));
    const log = chatwire.clean({ t: 'log', from: 'h', entries: [{ system: 'join', name: 'Beto' }, { text: 'x'.repeat(999), name: 'Ana', sayId: 's1', fromApp: 1 }, 'basura', { system: 'raro' }] });
    assert.strictEqual(log.entries.length, 2);
    assert.strictEqual(log.entries[1].text.length, 240);
    assert.strictEqual(log.entries[1].sayId, 's1');

    // Un ntfy de mentira en esta compu.
    const messages = [];
    const streams = [];
    const fake = http.createServer((req, res) => {
      if (req.method === 'POST') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const event = { id: `m${messages.length}`, time: Math.floor(Date.now() / 1000), event: 'message', message: body };
          messages.push(event);
          for (const s of streams) s.write(`${JSON.stringify(event)}\n`);
          res.end('{}');
        });
        return;
      }
      res.writeHead(200);
      for (const e of messages) res.write(`${JSON.stringify(e)}\n`);
      streams.push(res);
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${fake.address().port}`;
    await chatwire.send('grupo-1', { t: 'say', id: 'viejo', from: 'amigo', name: 'Ana', text: 'de antes', at: new Date().toISOString() }, { base });
    // Un mensaje de antes de escuchar llega marcado como viejo.
    messages[0].time -= 60;
    const listener = new chatwire.ChatListener('grupo-1', { base });
    const got = [];
    listener.on('message', (m) => got.push(m));
    listener.start();
    await new Promise((r) => setTimeout(r, 300));
    await chatwire.send('grupo-1', { t: 'say', id: 'nuevo', from: 'amigo', name: 'Ana', text: 'hola', at: new Date().toISOString() }, { base });
    await chatwire.send('grupo-2', { t: 'say', id: 'ajeno', from: 'otro', name: 'Zed', text: 'no es de este grupo', at: new Date().toISOString() }, { base });
    await new Promise((r) => setTimeout(r, 300));
    listener.stop();
    for (const s of streams) s.destroy();
    fake.close();
    assert.deepStrictEqual(got.map((m) => [m.id, m.old]), [['viejo', true], ['nuevo', false]]);
  });

  await test('Nombre de cada compu: el de la invitación, no el usuario de Windows', async () => {
    const { Shared } = core('shared');
    const dir = path.join(tmp, 'nombre-invitado');
    fs.mkdirSync(dir, { recursive: true });
    const sinCodigo = await new Shared({}, dir).me();
    assert.ok(sinCodigo.name);
    fs.writeFileSync(path.join(dir, 'acceso.json'), JSON.stringify({ name: 'ALAN', admin: false }));
    const s = new Shared({}, dir);
    const me = await s.me();
    assert.strictEqual(me.name, 'ALAN');
    assert.strictEqual(me.id, sinCodigo.id);
    s.setInvitedName('TOMAS#x\n');
    assert.strictEqual((await s.me()).name, 'TOMAS x');
  });

  await test('Java: no usa uno más viejo que el que pide la versión', () => {
    const { javaChoice } = core('runner');
    assert.strictEqual(javaChoice({ javaMajor: 25, javaOverride: { major: 21, gc: 'zgc' } }).major, 25);
    assert.strictEqual(javaChoice({ javaMajor: 21, javaOverride: { major: 25, gc: 'g1' } }).major, 25);
  });

  await test('Solo para mí: la lista es de cada compu y de cada server', async () => {
    const personal = core('personal');
    const dir = path.join(tmp, 'personal');
    const paper = { id: 'srv-a', type: 'paper', mcVersion: '1.21.4', releaseTime: '2024-12-03T10:12:57+00:00' };
    const forge = { id: 'srv-b', type: 'forge', mcVersion: '1.20.1', releaseTime: '2023-06-12T13:25:51+00:00' };
    assert.strictEqual(personal.modLoader(paper), 'fabric');
    assert.strictEqual(personal.modLoader(forge), 'forge');
    assert.ok(personal.shadersSupported(paper));
    assert.ok(!personal.shadersSupported(forge));
    await personal.add(dir, paper, { id: 'AANobbMI', title: 'Sodium', kind: 'mod' });
    await personal.add(dir, paper, { id: 'faithful-32x', title: 'Faithful', kind: 'resourcepack' });
    await personal.add(dir, paper, { id: 'AANobbMI', title: 'Sodium', kind: 'mod' });
    await assert.rejects(personal.add(dir, forge, { id: 'bsl-shaders', kind: 'shader' }), /shaders no andan/);
    await assert.rejects(personal.add(dir, paper, { id: '../../x', kind: 'mod' }), /Modrinth/);
    assert.deepStrictEqual((await personal.list(dir, 'srv-a')).map((i) => i.id), ['AANobbMI', 'faithful-32x']);
    assert.deepStrictEqual(await personal.list(dir, 'srv-b'), []);
    await personal.remove(dir, 'srv-a', 'AANobbMI');
    assert.deepStrictEqual((await personal.list(dir, 'srv-a')).map((i) => i.id), ['faithful-32x']);
  });

  await test('Solo para mí: los packs de texturas propios quedan prendidos sin tocar los demás', async () => {
    const { setResourcePacks } = core('client');
    const file = path.join(tmp, 'options-rp.txt');
    fs.writeFileSync(file, 'fov:0.5\nresourcePacks:["vanilla","file/MiPack.zip","file/Viejo.zip"]\nlang:es_ar\n');
    await setResourcePacks(file, ['Faithful.zip'], ['Viejo.zip']);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes('resourcePacks:["vanilla","file/MiPack.zip","file/Faithful.zip"]'), text);
    assert.ok(text.includes('fov:0.5') && text.includes('lang:es_ar'));
    await setResourcePacks(file, ['Faithful.zip'], ['Faithful.zip']);
    assert.ok(fs.readFileSync(file, 'utf8').includes('resourcePacks:["vanilla","file/MiPack.zip","file/Faithful.zip"]'));
  });

  await test('Panel web: con un código nuevo se puede volver a probar', () => {
    const { WebPanel } = core('web');
    const panel = new WebPanel({});
    panel.fails.set('1.1.1.1', 99);
    panel.newPin();
    assert.strictEqual(panel.fails.size, 0);
  });

  await test('Red: dos servers con el mismo nombre no rompen Velocity', async () => {
    const { ServerStore } = core('servers');
    const network = core('network');
    const store = new ServerStore(path.join(tmp, 'bug-red'));
    for (const id of ['a', 'b', 'red']) {
      fs.mkdirSync(store.dir(id), { recursive: true });
      await store.writeMeta({ id, name: 'Survival', type: id === 'red' ? 'velocity' : 'paper', port: 25565, onlineMode: true });
    }
    const { members } = await network.writeConfig(store, { ...(await store.get('red')), network: { members: [{ id: 'a', alias: 'survival' }, { id: 'b', alias: 'survival' }] } });
    assert.deepStrictEqual(members.map((m) => m.alias), ['survival', 'survival-2']);
  });

  await test('Pasar de compu: Forge lleva lo que necesita para prender, y las fotos', async () => {
    const transfer = core('transfer');
    const store = await bugStore('bug-mudanza', { type: 'forge' });
    const put = (file) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
    };
    put(path.join(store.dir('uno'), 'libraries', 'a.txt'));
    put(path.join(store.dataDir, 'mapa-privado', 'uno', 'marcas.json'));
    put(path.join(store.dataDir, 'fotos-privadas', 'uno', 'f.png'));
    const file = path.join(tmp, 'todo.bloque');
    await transfer.exportAll(store.dataDir, file);
    const other = path.join(tmp, 'bug-otra-compu');
    await transfer.importAll(other, file);
    for (const f of ['servers/uno/libraries/a.txt', 'mapa-privado/uno/marcas.json', 'fotos-privadas/uno/f.png']) assert.ok(fs.existsSync(path.join(other, f)), f);
  });

  await test('Waypoints del mapa: la carpeta se llama igual que en Simple Map', () => {
    const w = core('waypoints');
    assert.strictEqual(w.folderName(''), 'mp_unknown_e3b0c44298fc');
    assert.strictEqual(w.folderName(' 100.64.0.1:25570 '), w.folderName('100.64.0.1:25570'));
    assert.ok(/^mp_100\.64\.0\.1_25570_[0-9a-f]{12}$/.test(w.folderName('100.64.0.1:25570')));
    assert.ok(/^mp_raro\.\._nombre_[0-9a-f]{12}$/.test(w.folderName('..Raro..@@nombre')));
    assert.strictEqual(w.folderName('x'.repeat(80)).length, 'mp_'.length + 48 + 1 + 12);
    assert.ok(w.groupFolder(w.folderName('100.101.5.7')) && w.groupFolder(w.folderName('100.64.0.1:25570')) && w.groupFolder(w.folderName('localhost')));
    assert.ok(!w.groupFolder(w.folderName('mc.hypixel.net')) && !w.groupFolder(w.folderName('8.8.8.8')) && !w.groupFolder('mp_100.64.0.1_000000000000'));
  });

  await test('Waypoints del mapa: en Windows sin WMI, ve la ventana del juego', () => {
    const { minecraftWindowOpen } = core('waypoints');
    const row = (image, title) => `"${image}","4242","Console","1","812.345 K","Running","PC\\thiago","0:01:02","${title}"`;
    assert.ok(minecraftWindowOpen([row('chrome.exe', 'YouTube'), row('javaw.exe', 'Minecraft* 26.3 - Multijugador (servidor de terceros)')].join('\r\n')));
    assert.ok(!minecraftWindowOpen([row('javaw.exe', 'N/A'), row('java.exe', 'N/D'), row('Minecraft.exe', 'Minecraft Launcher')].join('\r\n')));
    assert.ok(!minecraftWindowOpen(''));
  });

  await test('Waypoints del mapa: se ven los mismos lo prenda quien lo prenda', async () => {
    const w = core('waypoints');
    const { serversDat } = core('client');
    const dataDir = path.join(tmp, 'wp-datos');
    const gameDir = path.join(tmp, 'wp-juego');
    const saves = path.join(gameDir, 'simplemap', 'saves');
    const meta = { id: 'wp1', name: 'Survival' };
    const put = (address, list) => {
      fs.mkdirSync(path.join(saves, w.folderName(address)), { recursive: true });
      fs.writeFileSync(path.join(saves, w.folderName(address), 'waypoints.json'), JSON.stringify(list));
    };
    const get = (address) => JSON.parse(fs.readFileSync(path.join(saves, w.folderName(address), 'waypoints.json'), 'utf8')).map((p) => p.name).sort();
    const wp = (name, x) => ({ name, x, y: 64, z: -x, hasY: true, iconType: 0, iconItem: '', scale: 1, dimension: 'minecraft:overworld', deathPoint: false, group: 'Default' });
    fs.mkdirSync(gameDir, { recursive: true });
    fs.writeFileSync(path.join(gameDir, 'servers.dat'), serversDat([{ name: 'Survival', ip: '100.64.0.1' }, { name: 'Otro', ip: '192.168.1.50' }]));
    put('100.64.0.1', [wp('Casa', 10)]);
    put('100.64.0.2', [wp('Mina', 20)]);
    put('mc.hypixel.net', [wp('Ajeno', 30)]);
    put('192.168.1.50', [wp('Del otro', 40)]);
    const sync = (running, addresses = []) => w.sync({ dataDir, meta, gameDir, addresses, isGameRunning: async () => running });

    // Recupera los de las dos direcciones, sin tocar los de otros servers.
    await sync(false);
    assert.deepStrictEqual(get('100.64.0.1'), ['Casa', 'Mina']);
    assert.deepStrictEqual(get('100.64.0.2'), ['Casa', 'Mina']);
    assert.deepStrictEqual(get('mc.hypixel.net'), ['Ajeno']);
    assert.deepStrictEqual(get('192.168.1.50'), ['Del otro']);

    // Lo que se borra en una, se borra en todas (y no vuelve).
    put('100.64.0.2', [wp('Mina', 20)]);
    await sync(false);
    await sync(false);
    assert.deepStrictEqual(get('100.64.0.1'), ['Mina']);
    assert.deepStrictEqual(get('100.64.0.2'), ['Mina']);

    // Con el juego abierto no se escribe nada; al cerrarlo, sí.
    put('100.64.0.1', [wp('Mina', 20), wp('Portal', 50)]);
    await sync(true);
    assert.deepStrictEqual(get('100.64.0.2'), ['Mina']);
    assert.strictEqual((await w.status(dataDir, meta.id)).state, 'game-open');
    await sync(null);
    assert.deepStrictEqual(get('100.64.0.2'), ['Mina']);
    assert.strictEqual((await w.status(dataDir, meta.id)).state, 'unknown');
    await sync(false);
    assert.deepStrictEqual(get('100.64.0.2'), ['Mina', 'Portal']);
    assert.deepStrictEqual(await w.status(dataDir, meta.id).then((x) => [x.state, x.waypoints, x.folders]), ['ok', 2, 2]);
    assert.strictEqual(await w.status(dataDir, '../x'), null);

    // Si el archivo desaparece (el mod aparta uno roto), no cuenta como borrar todo.
    fs.rmSync(path.join(saves, w.folderName('100.64.0.1'), 'waypoints.json'));
    await sync(true);
    put('100.64.0.1', [wp('Aldea', 60)]);
    await sync(false);
    assert.deepStrictEqual(get('100.64.0.2'), ['Aldea', 'Mina', 'Portal']);
    assert.deepStrictEqual(get('100.64.0.1'), ['Aldea', 'Mina', 'Portal']);

    // Una dirección nueva que Bloque conoce ya tiene su carpeta antes de entrar.
    await sync(false, ['100.64.0.9']);
    assert.deepStrictEqual(get('100.64.0.9'), ['Aldea', 'Mina', 'Portal']);

    // Cambiar un waypoint (nombre o lugar) en una carpeta se ve en las otras.
    put('100.64.0.9', [wp('Aldea', 60), wp('Mina', 20), wp('Portal del Nether', 50)]);
    await sync(false);
    assert.deepStrictEqual(get('100.64.0.2'), ['Aldea', 'Mina', 'Portal del Nether']);
    assert.deepStrictEqual(get('mc.hypixel.net'), ['Ajeno']);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} bien, ${failed} mal`);
  process.exit(failed ? 1 : 0);
})();
