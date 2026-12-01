const http = require('http');
const crypto = require('crypto');

// Panel web para el celular: desde el navegador del celu (en el mismo WiFi, o
// por Tailscale desde cualquier lado) se ve el estado del server, el chat, y
// se puede prender y apagar. Entra solo quien sabe el código de 6 números que
// muestra la app.
//
// api: { status(), chat(since), say(name, text), start(), stop() }

const MAX_TRIES = 8;

function page() {
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bloque</title>
<style>
:root{--bg:#14171c;--card:#1d2128;--text:#e8eaed;--muted:#9aa0a6;--green:#5dbb63;--red:#e5534b;--line:#2c313a}
@media (prefers-color-scheme: light){:root{--bg:#f3f4f6;--card:#fff;--text:#16181d;--muted:#5f6368;--line:#e1e4e8}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.45 system-ui,-apple-system,sans-serif;padding:16px;max-width:640px;margin:auto}
h1{font-size:22px;margin:4px 0 12px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px;margin-bottom:12px}
.muted{color:var(--muted);font-size:14px}.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
button{font:inherit;border:0;border-radius:10px;padding:12px 16px;background:var(--green);color:#fff;font-weight:600;min-height:44px}
button.red{background:var(--red)}button.ghost{background:transparent;color:var(--text);border:1px solid var(--line)}
input{font:inherit;padding:12px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--text);flex:1;min-width:0;min-height:44px}
#chat{max-height:50vh;overflow:auto;display:flex;flex-direction:column;gap:6px}.msg b{margin-right:6px}
.pill{display:inline-block;padding:3px 10px;border-radius:99px;font-size:14px;font-weight:600;background:var(--line)}
.on{background:var(--green);color:#fff}code{font-size:15px;word-break:break-all}
</style></head><body>
<h1>Bloque</h1>
<div id="login" class="card" hidden>
<p>Escribí el código que aparece en Bloque (Ajustes de la app → Panel para el celular).</p>
<div class="row"><input id="pin" inputmode="numeric" maxlength="6" placeholder="123456" autocomplete="one-time-code"><button id="go">Entrar</button></div>
<p id="err" class="muted"></p></div>
<div id="app" hidden>
<div class="card"><div class="row"><strong id="name"></strong><span id="pill" class="pill"></span></div>
<p class="muted" id="players"></p><p class="muted">Dirección: <code id="addr">—</code></p>
<div class="row"><button id="power"></button><button class="ghost" id="refresh">Actualizar</button></div></div>
<div class="card"><strong>Chat</strong><div id="chat" class="muted"></div>
<form id="say" class="row" style="margin-top:8px"><input id="text" maxlength="200" placeholder="Escribile a los que juegan"><button>Mandar</button></form></div>
</div>
<script>
const $=(id)=>document.getElementById(id);let token=localStorage.getItem('bloque-token')||'';let since=0;
async function api(path,opts={}){const r=await fetch(path,{...opts,headers:{'Content-Type':'application/json','X-Bloque':token}});if(r.status===401){showLogin();throw new Error('auth')}const j=await r.json();if(!r.ok)throw new Error(j.error||'Error');return j}
function showLogin(){$('login').hidden=false;$('app').hidden=true}
$('go').onclick=async()=>{const r=await fetch('/api/entrar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin:$('pin').value})});const j=await r.json();if(!r.ok){$('err').textContent=j.error;return}token=j.token;localStorage.setItem('bloque-token',token);$('login').hidden=true;$('app').hidden=false;load()};
async function load(){try{const s=await api('/api/estado');$('app').hidden=false;$('login').hidden=true;$('name').textContent=s.name||'Sin server';const on=s.status==='running';$('pill').textContent={running:'Prendido',starting:'Prendiendo…',stopping:'Apagando…',stopped:'Apagado',crashed:'Se cerró'}[s.status]||s.status;$('pill').className='pill'+(on?' on':'');$('players').textContent=on?(s.players.length?'Jugando: '+s.players.join(', '):'No hay nadie jugando'):'';$('addr').textContent=s.address||'—';const busy=s.status==='starting'||s.status==='stopping';$('power').textContent=on||busy?'Apagar':'Prender';$('power').className=on||busy?'red':'';$('power').disabled=s.status==='stopping'||!s.canStart&&!on;const c=await api('/api/chat?since='+since);for(const m of c.messages){const d=document.createElement('div');d.className='msg';const b=document.createElement('b');b.textContent=m.system?'':(m.name||'Server')+':';d.append(b,document.createTextNode(m.system?(m.name+(m.system==='join'?' entró':' salió')):m.text));$('chat').append(d);since=Math.max(since,c.last)}$('chat').scrollTop=1e9}catch(e){}}
$('power').onclick=async()=>{const on=$('power').textContent==='Apagar';if(on&&!confirm('¿Apagar el server?'))return;try{await api(on?'/api/apagar':'/api/prender',{method:'POST'})}catch(e){alert(e.message)}load()};
$('refresh').onclick=load;
$('say').onsubmit=async(e)=>{e.preventDefault();const t=$('text').value.trim();if(!t)return;$('text').value='';try{await api('/api/chat',{method:'POST',body:JSON.stringify({text:t})})}catch(e){alert(e.message)}load()};
if(token)load();else showLogin();setInterval(()=>{if(!$('app').hidden)load()},4000);
</script></body></html>`;
}

class WebPanel {
  constructor(api) {
    this.api = api;
    this.server = null;
    this.pin = null;
    this.tokens = new Set();
    this.fails = new Map();
  }

  newPin() {
    this.pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    this.tokens.clear();
    // El que se equivocó muchas veces puede probar con el código nuevo.
    this.fails.clear();
    return this.pin;
  }

  get running() {
    return Boolean(this.server);
  }

  start(port) {
    if (this.server) return Promise.resolve();
    if (!this.pin) this.newPin();
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.handle(req, res).catch((err) => this.json(res, 500, { error: err.message })));
      server.once('error', reject);
      server.listen(port, '0.0.0.0', () => {
        this.server = server;
        this.port = port;
        resolve();
      });
    });
  }

  stop() {
    if (!this.server) return Promise.resolve();
    const server = this.server;
    this.server = null;
    return new Promise((resolve) => server.close(() => resolve()));
  }

  json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  body(req) {
    return new Promise((resolve) => {
      let data = '';
      req.on('data', (c) => {
        data += c;
        if (data.length > 4096) req.destroy();
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(data || '{}'));
        } catch {
          resolve({});
        }
      });
    });
  }

  async handle(req, res) {
    const url = new URL(req.url, 'http://bloque');
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'" });
      res.end(page());
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/entrar') {
      const ip = req.socket.remoteAddress;
      const tries = this.fails.get(ip) || 0;
      if (tries >= MAX_TRIES) return this.json(res, 429, { error: 'Demasiados intentos. Pedí un código nuevo en Bloque.' });
      const { pin } = await this.body(req);
      if (!this.pin || String(pin || '') !== this.pin) {
        this.fails.set(ip, tries + 1);
        return this.json(res, 401, { error: 'Ese código no es.' });
      }
      this.fails.delete(ip);
      const token = crypto.randomBytes(24).toString('hex');
      this.tokens.add(token);
      return this.json(res, 200, { token });
    }
    if (!this.tokens.has(String(req.headers['x-bloque'] || ''))) return this.json(res, 401, { error: 'Entrá con el código.' });
    if (req.method === 'GET' && url.pathname === '/api/estado') return this.json(res, 200, await this.api.status());
    if (req.method === 'GET' && url.pathname === '/api/chat') {
      const since = Number(url.searchParams.get('since')) || 0;
      const list = await this.api.chat();
      const messages = list.filter((m) => Date.parse(m.at) > since).slice(-100);
      return this.json(res, 200, { messages, last: list.length ? Date.parse(list[list.length - 1].at) : since });
    }
    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const { text } = await this.body(req);
      await this.api.say(String(text || ''));
      return this.json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/prender') {
      await this.api.start();
      return this.json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/apagar') {
      await this.api.stop();
      return this.json(res, 200, { ok: true });
    }
    return this.json(res, 404, { error: 'No existe.' });
  }
}

module.exports = { WebPanel };
