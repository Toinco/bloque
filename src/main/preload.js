const { contextBridge, ipcRenderer } = require('electron');

const CALLS = [
  'app:info',
  'versions:list',
  'servers:list',
  'servers:create',
  'servers:update',
  'servers:acceptEula',
  'servers:delete',
  'servers:openFolder',
  'servers:installSkins',
  'players:get',
  'players:add',
  'players:remove',
  'players:setWhitelist',
  'players:setAdmin',
  'addons:search',
  'addons:list',
  'addons:install',
  'addons:remove',
  'backups:list',
  'backups:create',
  'backups:restore',
  'backups:open',
  'servers:setFlags',
  'shared:status',
  'shared:share',
  'shared:join',
  'server:state',
  'server:start',
  'server:stop',
  'server:command',
  'tunnel:state',
  'tunnel:link',
  'tunnel:cancelLink',
  'tunnel:unlink',
  'tunnel:retry',
  'open:external',
  'clipboard:copy',
];
const EVENTS = ['runner:line', 'runner:state', 'tunnel:state', 'tunnel:check', 'install:progress', 'backups:changed', 'shared:changed'];

contextBridge.exposeInMainWorld('bloque', {
  async call(channel, ...args) {
    if (!CALLS.includes(channel)) throw new Error(`Canal desconocido: ${channel}`);
    const result = await ipcRenderer.invoke(channel, ...args);
    if (!result.ok) throw new Error(result.error);
    return result.value;
  },
  on(channel, listener) {
    if (!EVENTS.includes(channel)) throw new Error(`Evento desconocido: ${channel}`);
    ipcRenderer.on(channel, (_event, payload) => listener(payload));
  },
});
