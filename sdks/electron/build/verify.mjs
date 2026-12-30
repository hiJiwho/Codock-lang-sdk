import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SDK_DIR = path.resolve(__dirname, '..');
const TEMPLATES_DIR = path.join(SDK_DIR, 'templates');
const WORK_DIR = path.join(__dirname, '.work');
const REPORT_PATH = path.join(__dirname, 'build-report.json');

function findElectronBinary() {
  const candidates = [
    process.env.ELECTRON_BIN,
    path.join(os.homedir(), 'development', 'node-tools', 'node_modules', '.bin', 'electron'),
    path.join(TEMPLATES_DIR, 'node_modules', '.bin', 'electron'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  const whichRes = spawnSync('which', ['electron'], { encoding: 'utf8' });
  if (whichRes.status === 0 && whichRes.stdout.trim()) {
    return whichRes.stdout.trim();
  }
  return null;
}

async function main() {
  const steps = [];
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.cpSync(TEMPLATES_DIR, WORK_DIR, { recursive: true });

  // 1. Block codegen verification
  const entryMod = await import(pathToFileURL(path.join(SDK_DIR, 'blocks', 'index.mjs')).href);
  const rendererJs = entryMod.generateHelloWorld();
  if (!rendererJs.includes('Hello, Codock!')) {
    throw new Error('Electron block generator output missing "Hello, Codock!"');
  }
  fs.writeFileSync(path.join(WORK_DIR, 'renderer.js'), rendererJs, 'utf8');
  steps.push({
    step: 'block-codegen',
    status: 'ok',
    blockCount: entryMod.blocks.length,
    blockPrefix: `${entryMod.sdkId}.`,
    detail: 'Generated renderer.js from electron.* Blockly definitions',
  });

  // 2. Node.js syntax check on all JS files (main.js, preload.js, renderer.js)
  for (const jsFile of ['main.js', 'preload.js', 'renderer.js']) {
    const checkRes = spawnSync(process.execPath, ['--check', path.join(WORK_DIR, jsFile)], { encoding: 'utf8' });
    if (checkRes.status !== 0) {
      throw new Error(`node --check failed for ${jsFile}: ${checkRes.stderr}`);
    }
  }
  steps.push({
    step: 'node-syntax-check',
    command: 'node --check main.js preload.js renderer.js',
    toolchain: `Node.js ${process.version}`,
    exitCode: 0,
    status: 'ok',
  });

  // 3. Static security & template audit (contextIsolation, nodeIntegration, sandbox, CSP)
  const mainSrc = fs.readFileSync(path.join(WORK_DIR, 'main.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(WORK_DIR, 'index.html'), 'utf8');
  const pkgJson = JSON.parse(fs.readFileSync(path.join(WORK_DIR, 'package.json'), 'utf8'));
  const requiredMainFlags = ['contextIsolation: true', 'nodeIntegration: false', 'sandbox: true'];
  for (const flag of requiredMainFlags) {
    if (!mainSrc.includes(flag)) {
      throw new Error(`Electron security guard failed: main.js missing "${flag}"`);
    }
  }
  if (!htmlSrc.includes('Content-Security-Policy') || !htmlSrc.includes('codock-greeting')) {
    throw new Error('index.html missing CSP header or #codock-greeting element');
  }
  if (pkgJson.main !== 'main.js') {
    throw new Error('package.json main entry must be "main.js"');
  }
  steps.push({
    step: 'electron-security-static-audit',
    checked: [...requiredMainFlags, 'Content-Security-Policy', 'package.json#main'],
    status: 'ok',
  });

  // 4. Execute renderer.js in Node VM with mocked DOM + codockDesktop preload bridge
  const domElements = {
    'codock-greeting': { textContent: '' },
    'codock-desc': { textContent: '' },
    'codock-runtime': { textContent: '' },
  };
  const listeners = {};
  const vmLogs = [];
  const sandbox = {
    document: {
      title: '',
      getElementById: (id) => domElements[id] || null,
    },
    window: {
      codockDesktop: {
        platform: process.platform,
        electronVersion: '33.0.0-sim',
      },
      addEventListener: (ev, cb) => {
        listeners[ev] = listeners[ev] || [];
        listeners[ev].push(cb);
      },
    },
    console: {
      log: (...args) => vmLogs.push(args.join(' ')),
    },
  };
  vm.runInNewContext(rendererJs, sandbox, { filename: 'renderer.js' });
  for (const cb of listeners.DOMContentLoaded || []) cb();
  if (domElements['codock-greeting'].textContent !== 'Hello, Codock!') {
    throw new Error(`Renderer VM check failed: got "${domElements['codock-greeting'].textContent}"`);
  }
  steps.push({
    step: 'renderer-vm-dom-smoke',
    exitCode: 0,
    renderedTitle: sandbox.document.title,
    renderedGreeting: domElements['codock-greeting'].textContent,
    consoleOutput: vmLogs.join('\n'),
    status: 'ok',
  });

  // 5. Real Electron binary execution if available, else record exact fallback reason
  const electronBin = findElectronBinary();
  let electronVersion = null;
  let snapshot = null;
  let runtimeMode = 'node-vm-simulation-fallback';

  if (electronBin) {
    const verRes = spawnSync(electronBin, ['--version'], { encoding: 'utf8' });
    electronVersion = (verRes.stdout || '').trim();
    const runRes = spawnSync(electronBin, ['.'], {
      cwd: WORK_DIR,
      encoding: 'utf8',
      timeout: 45000,
      env: {
        ...process.env,
        ELECTRON_ENABLE_LOGGING: '1',
        CODOCK_HEADLESS: '1',
      },
    });
    const combinedLog = `${runRes.stdout || ''}\n${runRes.stderr || ''}`;
    if (runRes.status !== 0 || !combinedLog.includes('Hello, Codock!')) {
      throw new Error(`Electron exited with code ${runRes.status}:\n${combinedLog}`);
    }
    const snapMatch = combinedLog.match(/\[ELECTRON_DOM_SNAPSHOT\]\s+(\{.*\})/);
    snapshot = snapMatch ? JSON.parse(snapMatch[1]) : null;
    runtimeMode = 'electron-offscreen-run';
    steps.push({
      step: 'electron-offscreen-run',
      command: 'ELECTRON_ENABLE_LOGGING=1 CODOCK_HEADLESS=1 electron .',
      toolchain: `Electron ${electronVersion}`,
      exitCode: runRes.status,
      domSnapshot: snapshot,
      status: 'ok',
    });
  } else {
    steps.push({
      step: 'electron-offscreen-run',
      status: 'skipped-fallback-verified',
      reason: 'electron binary not installed in VM environment (no PATH/local node_modules electron); verified via node --check + renderer VM DOM execution + security static audit',
    });
  }

  fs.rmSync(WORK_DIR, { recursive: true, force: true });

  const report = {
    sdkId: 'electron',
    version: '1.0.0',
    verified: true,
    status: 'passed',
    runtimeMode,
    expectedOutput: 'Hello, Codock!',
    observedOutput: snapshot ? snapshot.greeting : domElements['codock-greeting'].textContent,
    electronVersion: electronVersion || 'unavailable (verified via Node VM DOM simulation + static audit)',
    nodeVersion: process.version,
    steps,
  };

  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log('[electron] Verification PASSED -> build/build-report.json');
}

main().catch((err) => {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  console.error('[electron] Verification FAILED:', err);
  process.exit(1);
});
