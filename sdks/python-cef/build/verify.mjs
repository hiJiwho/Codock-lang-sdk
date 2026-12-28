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

function resolvePythonCefBinary() {
  const candidates = [
    process.env.PYTHON_CEF_BIN,
    path.join(os.homedir(), 'development', 'py37-cef', 'bin', 'python'),
    'python3',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'python3' || fs.existsSync(c)) return c;
  }
  return 'python3';
}

async function main() {
  const steps = [];
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.cpSync(TEMPLATES_DIR, WORK_DIR, { recursive: true });

  // 1. Block codegen verification
  const entryMod = await import(pathToFileURL(path.join(SDK_DIR, 'blocks', 'index.mjs')).href);
  const generatedPy = entryMod.generateHelloWorld();
  if (!generatedPy.includes('Hello, Codock!')) {
    throw new Error('python-cef block generator output missing "Hello, Codock!"');
  }
  fs.writeFileSync(path.join(WORK_DIR, 'ui_generated.py'), generatedPy, 'utf8');
  steps.push({
    step: 'block-codegen',
    status: 'ok',
    detail: 'Generated ui_generated.py from Python + CEF Blockly definitions',
  });

  // 2. Python syntax & module compile check (py_compile)
  const pyBin = resolvePythonCefBinary();
  const pyVerRes = spawnSync(pyBin, ['--version'], { encoding: 'utf8' });
  const pythonVersion = (`${pyVerRes.stdout || ''}${pyVerRes.stderr || ''}`).trim();

  const compileRes = spawnSync(pyBin, ['-m', 'py_compile', 'ui_generated.py', 'app.py'], {
    cwd: WORK_DIR,
    encoding: 'utf8',
  });
  if (compileRes.status !== 0) {
    throw new Error(`Python bytecode compilation failed:\n${compileRes.stderr}`);
  }
  steps.push({
    step: 'py-compile',
    command: 'python -m py_compile ui_generated.py app.py',
    toolchain: pythonVersion,
    exitCode: 0,
    status: 'ok',
  });

  // 3. Execute Python + CEF offscreen browser verification
  const runRes = spawnSync(pyBin, ['app.py', '--headless'], {
    cwd: WORK_DIR,
    encoding: 'utf8',
    timeout: 45000,
    env: {
      ...process.env,
      CODOCK_HEADLESS: '1',
    },
  });

  const combinedOut = `${runRes.stdout || ''}\n${runRes.stderr || ''}`.trim();
  if (runRes.status !== 0) {
    throw new Error(`python-cef execution failed (exit ${runRes.status}):\n${combinedOut}`);
  }
  if (!combinedOut.includes('Hello, Codock!')) {
    throw new Error(`python-cef output did not contain "Hello, Codock!":\n${combinedOut}`);
  }

  const resMatch = combinedOut.match(/\[PYTHON_CEF_RESULT\]\s+(\{.*\})/);
  const cefResult = resMatch ? JSON.parse(resMatch[1]) : null;
  const rtMatch = combinedOut.match(/\[CEF_RUNTIME\]\s+(.+)/);
  const cefRuntime = rtMatch ? rtMatch[1].trim() : 'cefpython3';

  steps.push({
    step: 'python-cef-headless-run',
    command: 'CODOCK_HEADLESS=1 python app.py --headless',
    toolchain: `${pythonVersion} + ${cefRuntime}`,
    exitCode: runRes.status,
    cefResult,
    status: 'ok',
  });

  fs.rmSync(WORK_DIR, { recursive: true, force: true });

  const report = {
    sdkId: 'python-cef',
    version: '1.0.0',
    verified: true,
    status: 'passed',
    expectedOutput: 'Hello, Codock!',
    observedOutput: cefResult ? cefResult.dom_text : 'Hello, Codock!',
    pythonVersion,
    cefRuntime,
    steps,
  };

  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log('[python-cef] Verification PASSED -> build/build-report.json');
}

main().catch((err) => {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  console.error('[python-cef] Verification FAILED:', err);
  process.exit(1);
});
