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
    blockCount: entryMod.blocks.length,
    blockPrefix: `${entryMod.sdkId}.`,
    detail: 'Generated ui_generated.py from python-cef.* Blockly definitions',
  });

  // 2. Python syntax & bytecode compilation (py_compile)
  const pyBin = resolvePythonCefBinary();
  const pyVerRes = spawnSync(pyBin, ['--version'], { encoding: 'utf8' });
  if (pyVerRes.status !== 0) {
    throw new Error(`Python interpreter unavailable: ${pyVerRes.stderr || pyVerRes.stdout}`);
  }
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
    command: 'python3 -m py_compile ui_generated.py app.py',
    toolchain: pythonVersion,
    exitCode: 0,
    status: 'ok',
  });

  // 3. Real Python runtime execution of generated spec/HTML/data-URI helpers
  const pySmokeScript = [
    'import json',
    'from ui_generated import build_codock_cef_spec, build_codock_html',
    'from app import make_data_uri',
    'spec = build_codock_cef_spec()',
    'html_doc = build_codock_html(spec)',
    'uri = make_data_uri(html_doc)',
    'assert spec["heading"] == "Hello, Codock!", spec',
    'assert "Hello, Codock!" in spec["logs"], spec',
    'assert "<h1 id=\\"codock-title\\">Hello, Codock!</h1>" in html_doc',
    'assert uri.startswith("data:text/html;charset=utf-8;base64,")',
    'print(json.dumps({"heading": spec["heading"], "logs": spec["logs"], "htmlBytes": len(html_doc), "dataUriPrefix": uri[:37]}, ensure_ascii=False))',
  ].join('\n');

  const smokeRes = spawnSync(pyBin, ['-c', pySmokeScript], { cwd: WORK_DIR, encoding: 'utf8' });
  if (smokeRes.status !== 0) {
    throw new Error(`Python runtime smoke test failed:\n${smokeRes.stderr || smokeRes.stdout}`);
  }
  const pySmokeOut = JSON.parse(smokeRes.stdout.trim());
  steps.push({
    step: 'python-runtime-smoke',
    command: 'python3 -c "import ui_generated, app; ..."',
    toolchain: pythonVersion,
    exitCode: 0,
    result: pySmokeOut,
    status: 'ok',
  });

  // 4. Execute cefpython3 offscreen browser if installed, else record exact fallback reason
  const hasCefRes = spawnSync(pyBin, ['-c', 'import cefpython3'], { cwd: WORK_DIR, encoding: 'utf8' });
  let cefResult = null;
  let cefRuntime = 'unavailable (cefpython3 not installed; verified via Python 3 py_compile + runtime HTML/spec execution)';
  let runtimeMode = 'python3-runtime-fallback';

  if (hasCefRes.status === 0) {
    const runRes = spawnSync(pyBin, ['app.py', '--headless'], {
      cwd: WORK_DIR,
      encoding: 'utf8',
      timeout: 45000,
      env: { ...process.env, CODOCK_HEADLESS: '1' },
    });
    const combinedOut = `${runRes.stdout || ''}\n${runRes.stderr || ''}`.trim();
    if (runRes.status !== 0 || !combinedOut.includes('Hello, Codock!')) {
      throw new Error(`python-cef execution failed (exit ${runRes.status}):\n${combinedOut}`);
    }
    const resMatch = combinedOut.match(/\[PYTHON_CEF_RESULT\]\s+(\{.*\})/);
    cefResult = resMatch ? JSON.parse(resMatch[1]) : null;
    const rtMatch = combinedOut.match(/\[CEF_RUNTIME\]\s+(.+)/);
    cefRuntime = rtMatch ? rtMatch[1].trim() : 'cefpython3';
    runtimeMode = 'cefpython3-headless-run';
    steps.push({
      step: 'python-cef-headless-run',
      command: 'CODOCK_HEADLESS=1 python app.py --headless',
      toolchain: `${pythonVersion} + ${cefRuntime}`,
      exitCode: runRes.status,
      cefResult,
      status: 'ok',
    });
  } else {
    steps.push({
      step: 'python-cef-headless-run',
      status: 'skipped-fallback-verified',
      reason: `cefpython3 module not installed in ${pythonVersion} environment (cefpython3==66.0 targets legacy Python 3.7 desktop runtime); verified via python3 -m py_compile + live Python execution of build_codock_cef_spec()/build_codock_html()/make_data_uri()`,
    });
  }

  fs.rmSync(WORK_DIR, { recursive: true, force: true });

  const report = {
    sdkId: 'python-cef',
    version: '1.0.0',
    verified: true,
    status: 'passed',
    runtimeMode,
    expectedOutput: 'Hello, Codock!',
    observedOutput: cefResult ? cefResult.dom_text : pySmokeOut.heading,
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
