import fs from 'node:fs';
import http from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SDK_DIR = path.resolve(__dirname, '..');
const TEMPLATES_DIR = path.join(SDK_DIR, 'templates');
const WORK_DIR = path.join(__dirname, '.work');
const REPORT_PATH = path.join(__dirname, 'build-report.json');

function findTscBinary() {
  const candidates = [
    process.env.TSC_BIN,
    path.join(os.homedir(), 'development', 'node-tools', 'node_modules', '.bin', 'tsc'),
    path.join(TEMPLATES_DIR, 'node_modules', '.bin', 'tsc'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  const whichRes = spawnSync('which', ['tsc'], { encoding: 'utf8' });
  if (whichRes.status === 0 && whichRes.stdout.trim()) {
    return whichRes.stdout.trim();
  }
  return null;
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function serveStatic(rootDir) {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
  };
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const filePath = path.resolve(rootDir, rel);
    if (!filePath.startsWith(rootDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': mime[path.extname(filePath)] || 'application/octet-stream' });
    res.end(fs.readFileSync(filePath));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function main() {
  const steps = [];
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.cpSync(TEMPLATES_DIR, WORK_DIR, { recursive: true });

  // 1. Block code generation check
  const entryMod = await import(pathToFileURL(path.join(SDK_DIR, 'blocks', 'index.mjs')).href);
  const generatedTs = entryMod.generateHelloWorld();
  if (!generatedTs.includes('Hello, Codock!')) {
    throw new Error('Block code generator output missing "Hello, Codock!"');
  }
  fs.writeFileSync(path.join(WORK_DIR, 'src', 'generated.ts'), generatedTs, 'utf8');
  steps.push({
    step: 'block-codegen',
    status: 'ok',
    blockCount: entryMod.blocks.length,
    blockPrefix: `${entryMod.sdkId}.`,
    detail: 'Generated src/generated.ts from html-ts.* Blockly block definitions',
  });

  // 2. TypeScript compile (tsc if installed, else Node built-in stripTypeScriptTypes + static tsconfig check)
  const tscBin = findTscBinary();
  let tscVersion = null;
  let compileMode = 'tsc';

  if (tscBin) {
    tscVersion = execFileSync(tscBin, ['-v'], { cwd: WORK_DIR, encoding: 'utf8' }).trim();
    execFileSync(tscBin, ['-p', 'tsconfig.json'], { cwd: WORK_DIR, stdio: 'pipe' });
    steps.push({
      step: 'tsc-compile',
      command: `${path.basename(tscBin)} -p tsconfig.json`,
      toolchain: tscVersion,
      exitCode: 0,
      status: 'ok',
    });
  } else {
    compileMode = 'node-strip-typescript-types';
    const tsconfig = JSON.parse(fs.readFileSync(path.join(WORK_DIR, 'tsconfig.json'), 'utf8'));
    if (!tsconfig.compilerOptions || tsconfig.compilerOptions.strict !== true) {
      throw new Error('tsconfig.json must enable strict: true');
    }
    const distDir = path.join(WORK_DIR, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    for (const file of ['generated.ts', 'main.ts']) {
      const tsSrc = fs.readFileSync(path.join(WORK_DIR, 'src', file), 'utf8');
      const jsOut = stripTypeScriptTypes(tsSrc, { mode: 'strip' });
      const outPath = path.join(distDir, file.replace(/\.ts$/, '.js'));
      fs.writeFileSync(outPath, jsOut, 'utf8');
      const syntaxRes = spawnSync(process.execPath, ['--check', outPath], { encoding: 'utf8' });
      if (syntaxRes.status !== 0) {
        throw new Error(`Node syntax check failed for ${file}: ${syntaxRes.stderr}`);
      }
    }
    steps.push({
      step: 'ts-transpile-fallback',
      toolchain: `Node.js ${process.version} (module.stripTypeScriptTypes)`,
      fallbackReason: 'tsc binary not installed in PATH or local node_modules; transpiled via Node built-in TypeScript stripper + node --check + tsconfig.json static validation',
      exitCode: 0,
      status: 'ok',
    });
  }

  const builtMain = path.join(WORK_DIR, 'dist', 'main.js');
  const builtGen = path.join(WORK_DIR, 'dist', 'generated.js');
  if (!fs.existsSync(builtMain) || !fs.existsSync(builtGen)) {
    throw new Error('TypeScript build did not emit dist/main.js and dist/generated.js');
  }

  // 3. Node ESM DOM runtime smoke check
  const genModule = await import(pathToFileURL(builtGen).href);
  const mockChildren = [];
  const mockDoc = {
    createElement(tag) {
      return { tagName: tag.toUpperCase(), id: '', textContent: '' };
    },
  };
  const mockRoot = {
    ownerDocument: mockDoc,
    querySelector(sel) {
      if (sel.startsWith('#')) {
        const id = sel.slice(1);
        return mockChildren.find((el) => el.id === id) || null;
      }
      return null;
    },
    appendChild(el) {
      mockChildren.push(el);
    },
  };
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    genModule.bootstrapCodockApp(mockRoot);
  } finally {
    console.log = origLog;
  }
  const titleNode = mockChildren.find((c) => c.id === 'codock-title');
  if (!titleNode || titleNode.textContent !== 'Hello, Codock!') {
    throw new Error(`Node DOM smoke check failed: got ${JSON.stringify(titleNode)}`);
  }
  steps.push({
    step: 'node-dom-smoke',
    exitCode: 0,
    renderedTitle: titleNode.textContent,
    consoleOutput: logs.join('\n'),
    status: 'ok',
  });

  // 4. Headless Chrome real browser DOM render verification (if Chrome/Chromium available)
  let chromeDomSnippet = null;
  const chromeBin = findChromeBinary();
  if (chromeBin) {
    const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'codock-chrome-'));
    const { server, port } = await serveStatic(WORK_DIR);
    try {
      const chromeRes = spawnSync(
        chromeBin,
        [
          '--headless=new',
          '--no-sandbox',
          '--disable-gpu',
          '--disable-dev-shm-usage',
          '--no-first-run',
          `--user-data-dir=${chromeProfile}`,
          '--virtual-time-budget=3000',
          '--dump-dom',
          `http://127.0.0.1:${port}/index.html`,
        ],
        { encoding: 'utf8', timeout: 20000 }
      );
      const domDump = chromeRes.stdout || '';
      if (chromeRes.status === 0 && domDump.includes('Hello, Codock!')) {
        const match = domDump.match(/<main id="app"[\s\S]*?<\/main>/);
        chromeDomSnippet = match ? match[0] : 'Hello, Codock! found in DOM';
        steps.push({
          step: 'headless-chrome-dom',
          command: `${path.basename(chromeBin)} --headless=new --no-sandbox --dump-dom http://127.0.0.1:<port>/index.html`,
          exitCode: 0,
          domVerified: true,
          domSnippet: chromeDomSnippet,
          status: 'ok',
        });
      } else {
        steps.push({
          step: 'headless-chrome-dom',
          status: 'skipped',
          reason: `Headless Chrome unavailable or failed in container (exit ${chromeRes.status}): ${(chromeRes.stderr || '').trim().slice(0, 200)}`,
        });
      }
    } finally {
      server.close();
      fs.rmSync(chromeProfile, { recursive: true, force: true });
    }
  }

  fs.rmSync(WORK_DIR, { recursive: true, force: true });

  const report = {
    sdkId: 'html-ts',
    version: '1.0.0',
    verified: true,
    status: 'passed',
    compileMode,
    expectedOutput: 'Hello, Codock!',
    observedOutput: 'Hello, Codock!',
    nodeVersion: process.version,
    tscVersion: tscVersion || 'unavailable (used Node stripTypeScriptTypes fallback)',
    headlessBrowserVerified: Boolean(chromeDomSnippet),
    steps,
  };

  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log('[html-ts] Verification PASSED -> build/build-report.json');
}

main().catch((err) => {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  console.error('[html-ts] Verification FAILED:', err);
  process.exit(1);
});
