const dgram = require('dgram');
const net = require('net');

// Conexión directa: le pide al router (por UPnP) que deje pasar el puerto del
// server. Los amigos entran a la IP de la casa, sin intermediarios: es lo que
// menos ping tiene. A cambio, los que tienen la dirección ven esa IP, y no anda
// si el proveedor de internet usa CGNAT (varias casas con la misma IP).

const SSDP_HOST = '239.255.255.250';
const SSDP_PORT = 1900;
const LEASE_S = 2 * 3600;
const RENEW_MS = 30 * 60 * 1000;
const SERVICES = ['WANIPConnection:2', 'WANIPConnection:1', 'WANPPPConnection:1'].map((s) => `urn:schemas-upnp-org:service:${s}`);

function privateIp(ip) {
  const p = String(ip || '').split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !(n >= 0 && n <= 255))) return true;
  return p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 169 && p[1] === 254);
}

const permanent = (text) => Object.assign(new Error(text), { permanent: true });

const NO_UPNP = 'Tu router no tiene UPnP activado. Activalo en su configuración (o abrí el puerto a mano y usá "Mi propia dirección"). Si no, dejá playit o Tailscale.';

// Busca el router en la red de la casa. Devuelve las URLs de su descripción.
function discover(timeoutMs = 4000) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const found = new Set();
    const done = () => {
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Ya estaba cerrado.
      }
      resolve([...found]);
    };
    const timer = setTimeout(done, timeoutMs);
    socket.on('error', done);
    socket.on('message', (msg, from) => {
      const m = /^location:\s*(\S+)/im.exec(msg.toString());
      if (!m) return;
      try {
        // La descripción tiene que estar en el mismo aparato que contestó.
        if (new URL(m[1]).hostname === from.address) found.add(m[1]);
      } catch {
        // Dirección inválida.
      }
    });
    socket.bind(() => {
      for (const st of ['urn:schemas-upnp-org:device:InternetGatewayDevice:1', 'urn:schemas-upnp-org:device:InternetGatewayDevice:2', ...SERVICES]) {
        const text = `M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_HOST}:${SSDP_PORT}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`;
        socket.send(text, SSDP_PORT, SSDP_HOST, () => {});
      }
    });
  });
}

// Dirección de esta compu en la red del router.
function localIpTowards(host, port) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port: Number(port) || 80, timeout: 4000 });
    s.once('connect', () => {
      const ip = s.localAddress.replace(/^::ffff:/, '');
      s.destroy();
      resolve(ip);
    });
    s.once('timeout', () => s.destroy(new Error('El router no contestó.')));
    s.once('error', reject);
  });
}

// De la descripción del router, el servicio que maneja los puertos.
function parseService(xml, base) {
  for (const type of SERVICES) {
    for (const block of xml.split(/<service>/i).slice(1)) {
      const body = block.split(/<\/service>/i)[0];
      const is = (/<serviceType>\s*([^<]+?)\s*<\/serviceType>/i.exec(body) || [])[1];
      const url = (/<controlURL>\s*([^<]+?)\s*<\/controlURL>/i.exec(body) || [])[1];
      if (is === type && url) {
        const root = (/<URLBase>\s*([^<]+?)\s*<\/URLBase>/i.exec(xml) || [])[1];
        const control = new URL(url, root || base);
        // Solo se le habla al mismo aparato que contestó.
        if (control.hostname !== new URL(base).hostname) continue;
        return { type, control: control.href };
      }
    }
  }
  return null;
}

async function soap(service, action, args = {}) {
  const body = Object.entries(args).map(([k, v]) => `<${k}>${v}</${k}>`).join('');
  const res = await fetch(service.control, {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${service.type}#${action}"` },
    body: `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${service.type}">${body}</u:${action}></s:Body></s:Envelope>`,
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  if (!res.ok) {
    const code = Number((/<errorCode>\s*(\d+)/i.exec(text) || [])[1]) || res.status;
    throw Object.assign(new Error(`El router respondió con el error ${code}.`), { upnp: code });
  }
  return text;
}

async function publicIp() {
  for (const url of ['https://api.ipify.org', 'https://ipv4.icanhazip.com']) {
    try {
      const text = (await (await fetch(url, { signal: AbortSignal.timeout(6000) })).text()).trim();
      if (net.isIPv4(text)) return text;
    } catch {
      // Se prueba con el otro.
    }
  }
  return null;
}

class DirectLink {
  constructor({ find = discover, myIp = publicIp } = {}) {
    this.find = find;
    this.myIp = myIp;
    this.service = null;
    this.local = null;
    this.ports = [];
    this.timer = null;
  }

  async locate() {
    for (const location of await this.find()) {
      try {
        const xml = await (await fetch(location, { signal: AbortSignal.timeout(6000) })).text();
        const service = parseService(xml, location);
        if (!service) continue;
        const { hostname, port } = new URL(service.control);
        this.local = await localIpTowards(hostname, port);
        this.service = service;
        return;
      } catch {
        // Otro aparato de la red que contestó pero no es el router.
      }
    }
    throw permanent(NO_UPNP);
  }

  async externalIp() {
    return (/<NewExternalIPAddress>\s*([\d.]+)/i.exec(await soap(this.service, 'GetExternalIPAddress')) || [])[1] || null;
  }

  async map({ port, proto }) {
    const args = (lease) => ({ NewRemoteHost: '', NewExternalPort: port, NewProtocol: proto, NewInternalPort: port, NewInternalClient: this.local, NewEnabled: 1, NewPortMappingDescription: 'Bloque (Minecraft)', NewLeaseDuration: lease });
    try {
      await soap(this.service, 'AddPortMapping', args(LEASE_S));
    } catch (err) {
      // Algunos routers solo aceptan permisos sin vencimiento.
      if (err.upnp === 725 || err.upnp === 402) return soap(this.service, 'AddPortMapping', args(0));
      if (err.upnp === 718) throw permanent(`El router ya tiene el puerto ${port} abierto para otro aparato. Cambiá el puerto del server en Ajustes.`);
      if (err.upnp === 606) throw permanent('El router no deja abrir puertos con UPnP (no autorizado). Abrilo a mano y usá "Mi propia dirección".');
      throw err;
    }
    return null;
  }

  // Abre los puertos y devuelve la IP pública.
  async open(ports) {
    await this.locate();
    const external = await this.externalIp();
    const mine = await this.myIp();
    if (privateIp(external) || (mine && external !== mine)) {
      throw permanent('Tu proveedor de internet comparte tu IP con otras casas (CGNAT), así que no se puede entrar directo. Usá playit o Tailscale, o pedile al proveedor una IP pública.');
    }
    try {
      for (const p of ports) {
        await this.map(p);
        this.ports.push(p);
      }
    } catch (err) {
      await this.close();
      throw err;
    }
    // El permiso vence en dos horas: se renueva mientras el server esté prendido.
    this.timer = setInterval(() => {
      for (const p of this.ports) this.map(p).catch(() => {});
    }, RENEW_MS);
    if (this.timer.unref) this.timer.unref();
    return external;
  }

  async close() {
    clearInterval(this.timer);
    const { ports } = this;
    this.ports = [];
    for (const { port, proto } of ports) await soap(this.service, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: port, NewProtocol: proto }).catch(() => {});
  }
}

module.exports = { DirectLink, parseService, privateIp, publicIp, discover };
