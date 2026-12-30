const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('codockDesktop', {
  platform: process.platform,
  electronVersion: process.versions.electron,
  chromeVersion: process.versions.chrome,
  nodeVersion: process.versions.node,
});
