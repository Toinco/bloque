// Quién puede hacer qué en Bloque.
//
// Hay dos roles: admin (todo) y miembro (prender, apagar lo que prendió en su
// compu, mirar todo, hablar por el chat y votar). El rol viene de acceso.json,
// que solo puede escribir el dueño (ver invites.js).
//
// Lo que no está en esta lista es solo para admins: un canal nuevo queda
// cerrado para los miembros hasta que se lo agregue acá a propósito.

const MEMBER_CALLS = new Set([
  // Prender y apagar el server en esta compu
  'server:start',
  'server:state',
  'server:stop',
  'server:restart',
  'servers:acceptEula',
  // Cuánta memoria le da su propia compu al server
  'servers:setRam',
  'handoff:computers',
  'handoff:request',
  'wake:computer',
  'wake:set',
  'wake:state',
  // Sumarse a un server que le compartieron
  'shared:join',
  'shared:joinByCode',
  'shared:relocate',
  'shared:status',
  'shared:statuses',
  'shared:delivery',
  'shared:versions',
  'p2p:cancel',
  'p2p:state',
  // El túnel de su propia compu
  'tunnel:cancelLink',
  'tunnel:link',
  'tunnel:retry',
  'tunnel:state',
  'tailscale:download',
  'tailscale:status',
  // Mirar
  'activity:list',
  'addons:list',
  'addons:search',
  'app:info',
  'app:log',
  'backups:cloud',
  'backups:list',
  'backups:thumb',
  'chat:list',
  'client:extras',
  'connection:probe',
  // Cómo entran a su propia compu (cada compu guarda la suya; el puerto no)
  'connection:set',
  'datapacks:list',
  'diagnose:run',
  'discord:botGet',
  'disk:usage',
  'group:openPhoto',
  'group:overview',
  'group:photos',
  'health:days',
  'invites:state',
  'javatune:state',
  'map:info',
  'map:regions',
  'map:tile',
  'mc:check',
  'mc:update',
  'mod:log',
  'mods:all',
  'mods:check',
  'monitor:lag',
  'monitor:snapshot',
  'network:candidates',
  'network:state',
  'party:events',
  'party:state',
  'players:get',
  'players:profile',
  'players:stats',
  'pregen:state',
  'role:get',
  'seeds:cancel',
  'servers:checkVersion',
  'servers:list',
  'update:state',
  'versions:list',
  'world:get',
  'world:mapInfo',
  'world:saves',
  'worlds:list',
  // Llevarse una copia del mundo (no cambia el server)
  'bedrock:exportWorld',
  'world:export',
  // Participar
  'chat:send',
  // (cada uno cambia solo sus propias marcas del mapa: lo cuida mapmarks.js)
  'marks:importPhotos',
  'marks:list',
  'marks:openPhoto',
  'marks:remove',
  'marks:save',
  'marks:thumb',
  // Sus propias fotos (community.js controla que sean suyas)
  'group:setPhotosPrivate',
  // (solo sus propias fotos: lo cuida community.js)
  'group:setPhotosPrivate',
  'group:unvote',
  'group:vote',
  // Ordenar las fotos en grupos (borrar un grupo es de admins)
  'photoGroups:create',
  'photoGroups:rename',
  'photoGroups:set',
  // Su propia compu y su propio juego
  'client:prepare',
  // Mods, texturas y shaders solo para su juego (no los ve nadie más)
  'personal:add',
  'personal:list',
  'personal:remove',
  'personal:search',
  // Cómo van los waypoints del mapa en su propio juego
  'waypoints:status',
  'clipboard:copy',
  'diagnose:fix',
  'open:external',
  'remote:refresh',
  'settings:get',
  'settings:set',
  'update:install',
  'web:newPin',
  'web:set',
  'web:state',
]);

// Arreglos del diagnóstico que solo tocan esta compu, no el server.
const MEMBER_FIXES = ['retry-tunnel', 'reinstall-java', 'open-crash'];

const DENIED = 'Solo un admin puede hacer eso.';

function allowed(channel, args = []) {
  if (!MEMBER_CALLS.has(channel)) return false;
  if (channel === 'diagnose:fix') return Boolean(args[1]) && MEMBER_FIXES.includes(args[1].kind);
  // Preparar el Minecraft propio sí; recomendarle extras a todo el grupo, no.
  if (channel === 'client:prepare') return !(args[1] && args[1].forGroup);
  // La forma de conexión es de cada compu; el puerto cambia el server para todos.
  if (channel === 'connection:set') return !(args[1] && args[1].port !== undefined);
  return true;
}

function requireAllowed(channel, args, admin) {
  if (!admin && !allowed(channel, args)) throw new Error(DENIED);
}

module.exports = { MEMBER_CALLS, MEMBER_FIXES, allowed, requireAllowed, DENIED };
