const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gate', {
  status: () => ipcRenderer.invoke('gate:status'),
  enter: (code) => ipcRenderer.invoke('gate:enter', code),
});
