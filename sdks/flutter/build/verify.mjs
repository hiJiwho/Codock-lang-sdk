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

function resolveFlutterBinary() {
  const candidates = [
    process.env.FLUTTER_BIN,
    path.join(os.homedir(), 'development', 'flutter', 'bin', 'flutter'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'flutter';
}

async function main() {
  const steps = [];
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.cpSync(TEMPLATES_DIR, WORK_DIR, { recursive: true });

  const flutterBin = resolveFlutterBinary();

  // 1. Block codegen verification
  const entryMod = await import(pathToFileURL(path.join(SDK_DIR, 'blocks', 'index.mjs')).href);
  const generatedDart = entryMod.generateHelloWorld();
  if (!generatedDart.includes('Hello, Codock!')) {
    throw new Error('Flutter block generator output missing "Hello, Codock!"');
  }
  fs.writeFileSync(path.join(WORK_DIR, 'lib', 'main.dart'), generatedDart, 'utf8');
  steps.push({
    step: 'block-codegen',
    status: 'ok',
    detail: 'Generated lib/main.dart from Flutter Blockly definitions',
  });

  // 2. Flutter version check
  const verRes = spawnSync(flutterBin, ['--version'], { encoding: 'utf8' });
  if (verRes.status !== 0) {
    throw new Error(`flutter command failed:\n${verRes.stderr}`);
  }
  const flutterVersion = (verRes.stdout || '').trim().split('\n')[0];

  // 3. flutter pub get
  const pubRes = spawnSync(flutterBin, ['pub', 'get'], { cwd: WORK_DIR, encoding: 'utf8' });
  if (pubRes.status !== 0) {
    throw new Error(`flutter pub get failed:\n${pubRes.stderr || pubRes.stdout}`);
  }
  steps.push({
    step: 'flutter-pub-get',
    command: 'flutter pub get',
    exitCode: 0,
    status: 'ok',
  });

  // 4. flutter test (executes widget tree & verifies 'Hello, Codock!' rendered in widget hierarchy)
  const testRes = spawnSync(flutterBin, ['test', '--reporter', 'expanded'], {
    cwd: WORK_DIR,
    encoding: 'utf8',
    timeout: 120000,
  });
  const testOut = `${testRes.stdout || ''}\n${testRes.stderr || ''}`;
  if (testRes.status !== 0 || !testOut.includes('[FLUTTER_WIDGET_VERIFIED] Hello, Codock!')) {
    throw new Error(`flutter test failed (exit ${testRes.status}):\n${testOut}`);
  }
  steps.push({
    step: 'flutter-widget-test',
    command: 'flutter test --reporter expanded',
    exitCode: testRes.status,
    verifiedMarker: '[FLUTTER_WIDGET_VERIFIED] Hello, Codock!',
    status: 'ok',
  });

  // 5. flutter build web (compiles Dart/Flutter starter to production web bundle)
  const buildRes = spawnSync(flutterBin, ['build', 'web', '--release'], {
    cwd: WORK_DIR,
    encoding: 'utf8',
    timeout: 180000,
  });
  const buildOut = `${buildRes.stdout || ''}\n${buildRes.stderr || ''}`;
  if (buildRes.status !== 0) {
    throw new Error(`flutter build web failed (exit ${buildRes.status}):\n${buildOut}`);
  }
  const mainDartJs = path.join(WORK_DIR, 'build', 'web', 'main.dart.js');
  if (!fs.existsSync(mainDartJs)) {
    throw new Error('flutter build web did not emit build/web/main.dart.js');
  }
  const compiledJs = fs.readFileSync(mainDartJs, 'utf8');
  if (!compiledJs.includes('Hello, Codock!')) {
    throw new Error('Compiled build/web/main.dart.js missing "Hello, Codock!" payload');
  }
  steps.push({
    step: 'flutter-build-web',
    command: 'flutter build web --release',
    exitCode: buildRes.status,
    bundleBytes: Buffer.byteLength(compiledJs, 'utf8'),
    containsHelloCodockInCompiledJs: true,
    status: 'ok',
  });

  fs.rmSync(WORK_DIR, { recursive: true, force: true });

  const report = {
    sdkId: 'flutter',
    version: '1.0.0',
    verified: true,
    status: 'passed',
    verificationPath: 'flutter test (Widget runtime) + flutter build web --release (compiled main.dart.js verification; full Xcode.app absent on host so web/widget-test path verified)',
    expectedOutput: 'Hello, Codock!',
    observedOutput: 'Hello, Codock!',
    flutterVersion,
    steps,
  };

  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log('[flutter] Verification PASSED -> build/build-report.json');
}

main().catch((err) => {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  console.error('[flutter] Verification FAILED:', err);
  process.exit(1);
});
