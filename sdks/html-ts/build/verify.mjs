import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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
  return 'npx';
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
    detail: 'Generated src/generated.ts from Blockly block definitions',
  });

  // 2. TypeScript compile (tsc)
  const tscBin = findTscBinary();
  const tscArgs = tscBin === 'npx' ? ['--yes', 'typescript', '-p', 'tsconfig.json'] : ['-p', 'tsconfig.json'];
  const tscVersionArgs = tscBin === 'npx' ? ['--yes', 'typescript', '-v'] : ['-v'];
  const tscVersion = execFileSync(tscBin, tscVersionArgs, { cwd: WORK_DIR, encoding: 'utf8' }).trim();
  execFileSync(tscBin, tscArgs, { cwd: WORK_DIR, stdio: 'pipe' });

  const builtMain = path.join(WORK_DIR, 'dist', 'main.js');
  const builtGen = path.join(WORK_DIR, 'dist', 'generated.js');
  if (!fs.existsSync(builtMain) || !fs.existsSync(builtGen)) {
    throw new Error('TypeScript build did not emit dist/main.js and dist/generated.js');
  }
  steps.push({
    step: 'tsc-compile',
    command: `${path.basename(tscBin)} -p tsconfig.json`,
    toolchain: tscVersion,
    exitCode: 0,
    status: 'ok',
  });

  // 3. Node ESM DOM simulation + Headless Chrome real browser DOM render verification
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

  let chromeDomSnippet = null;
  const chromeBin = findChromeBinary();
  if (chromeBin) {
    const { server, port } = await serveStatic(WORK_DIR);
    try {
      const domDump = execFileSync(
        chromeBin,
        ['--headless', '--disable-gpu', '--no-first-run', '--virtual-time-budget=3000', '--dump-dom', `http://127.0.0.1:${port}/index.html`],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      );
      if (!domDump.includes('Hello, Codock!')) {
        throw new Error('Headless Chrome DOM dump did not contain "Hello, Codock!"');
      }
      const match = domDump.match(/<main id="app"[\s\S]*?<\/main>/);
      chromeDomSnippet = match ? match[0] : 'Hello, Codock! found in DOM';
      steps.push({
        step: 'headless-chrome-dom',
        command: 'google-chrome --headless --dump-dom http://127.0.0.1:<port>/index.html',
        exitCode: 0,
        domVerified: true,
        domSnippet: chromeDomSnippet,
        status: 'ok',
      });
    } finally {
      server.close();
    }
  }

  fs.rmSync(WORK_DIR, { recursive: true, force: true });

  const report = {
    sdkId: 'html-ts',
    version: '1.0.0',
    verified: true,
    status: 'passed',
    expectedOutput: 'Hello, Codock!',
    observedOutput: 'Hello, Codock!',
    nodeVersion: process.version,
    tscVersion,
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
