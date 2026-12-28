import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  return 'npx';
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
    detail: 'Generated renderer.js from Electron Blockly definitions',
  });

  // 2. Run Electron offscreen/headless smoke test
  const electronBin = findElectronBinary();
  const verArgs = electronBin === 'npx' ? ['--yes', 'electron', '--version'] : ['--version'];
  const verRes = spawnSync(electronBin, verArgs, { encoding: 'utf8' });
  const electronVersion = (verRes.stdout || '').trim();

  const runArgs = electronBin === 'npx' ? ['--yes', 'electron', '.'] : ['.'];
  const runRes = spawnSync(electronBin, runArgs, {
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
  if (runRes.status !== 0) {
    throw new Error(`Electron exited with code ${runRes.status}:\n${combinedLog}`);
  }
  if (!combinedLog.includes('Hello, Codock!')) {
    throw new Error(`Electron output did not include "Hello, Codock!":\n${combinedLog}`);
  }

  const snapMatch = combinedLog.match(/\[ELECTRON_DOM_SNAPSHOT\]\s+(\{.*\})/);
  const snapshot = snapMatch ? JSON.parse(snapMatch[1]) : null;

  steps.push({
    step: 'electron-offscreen-run',
    command: 'ELECTRON_ENABLE_LOGGING=1 CODOCK_HEADLESS=1 electron .',
    toolchain: `Electron ${electronVersion}`,
    exitCode: runRes.status,
    domSnapshot: snapshot,
    status: 'ok',
  });

  fs.rmSync(WORK_DIR, { recursive: true, force: true });

  const report = {
    sdkId: 'electron',
    version: '1.0.0',
    verified: true,
    status: 'passed',
    expectedOutput: 'Hello, Codock!',
    observedOutput: snapshot ? snapshot.greeting : 'Hello, Codock!',
    electronVersion,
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
