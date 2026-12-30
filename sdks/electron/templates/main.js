const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const isHeadless = process.env.CODOCK_HEADLESS === '1';

if (isHeadless) {
  app.disableHardwareAcceleration();
}

function createMainWindow() {
  const win = new BrowserWindow({
    width: 720,
    height: 480,
    show: !isHeadless,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      offscreen: isHeadless,
    },
  });

  win.webContents.on('console-message', (_event, _level, message) => {
    console.log(`[RENDERER_CONSOLE] ${message}`);
  });

  win.webContents.on('did-finish-load', async () => {
    try {
      const snapshot = await win.webContents.executeJavaScript(`({
        title: document.title,
        greeting: document.getElementById('codock-greeting')?.textContent || '',
        desc: document.getElementById('codock-desc')?.textContent || '',
        runtime: document.getElementById('codock-runtime')?.textContent || ''
      })`);
      console.log(`[ELECTRON_DOM_SNAPSHOT] ${JSON.stringify(snapshot)}`);
      if (isHeadless) {
        const ok = snapshot.greeting === 'Hello, Codock!';
        app.exit(ok ? 0 : 2);
      }
    } catch (err) {
      console.error('[ELECTRON_ERROR]', err);
      if (isHeadless) app.exit(1);
    }
  });

  win.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(() => {
  createMainWindow();
});

app.on('window-all-closed', () => {
  app.quit();
});
