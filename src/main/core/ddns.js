const dns = require('dns');
const net = require('net');

// Nombre propio gratis con DuckDNS (duckdns.org): en vez de una IP o la
// dirección de playit, los amigos entran siempre a "elnombre.duckdns.org". Cada
// vez que se prende el server, Bloque actualiza a dónde apunta.

function cleanDomain(text) {
  const m = /^\s*(?:https?:\/\/)?([a-z0-9-]{1,63})(?:\.duckdns\.org)?\/?\s*$/i.exec(String(text || ''));
  return m ? m[1].toLowerCase() : null;
}

function validToken(token) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(token || '').trim());
}

async function update({ domain, token }, host) {
  if (!cleanDomain(domain) || !validToken(token)) throw new Error('Revisá el nombre y el token de DuckDNS.');
  const ip = net.isIPv4(host) ? host : (await dns.promises.resolve4(host))[0];
  const url = new URL('https://www.duckdns.org/update');
  url.searchParams.set('domains', cleanDomain(domain));
  url.searchParams.set('token', token.trim());
  url.searchParams.set('ip', ip);
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  const text = (await res.text()).trim();
  if (!/^OK/i.test(text)) throw new Error('DuckDNS no aceptó el nombre o el token. Copialos de nuevo desde duckdns.org.');
  return ip;
}

// Dirección que se muestra con el nombre propio. Los nombres de DuckDNS no
// guardan el puerto: si no es el 25565, va escrito.
function aliasFor(domain, port) {
  const name = `${cleanDomain(domain)}.duckdns.org`;
  return port && port !== 25565 ? `${name}:${port}` : name;
}

module.exports = { cleanDomain, validToken, update, aliasFor };
