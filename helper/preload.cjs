'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ipc', {
  postMessage(message) {
    const limit = location.protocol === 'auroraview:' ? 2 * 1024 * 1024 : 1024 * 1024;
    if (typeof message !== 'string' || message.length > limit) throw new Error('invalid bridge message');
    ipcRenderer.send('auroraview:bridge', message);
  },
  onMessage(callback) {
    if (typeof callback !== 'function') throw new Error('bridge callback required');
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('auroraview:delivery', listener);
    return () => ipcRenderer.removeListener('auroraview:delivery', listener);
  },
});
