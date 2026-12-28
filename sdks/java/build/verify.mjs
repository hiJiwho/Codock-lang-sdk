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

function resolveJdkBinDir() {
  const candidates = [
    process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin') : null,
    path.join(os.homedir(), 'development', 'jdk-21', 'Contents', 'Home', 'bin'),
    path.join(os.homedir(), 'development', 'jdk-21', 'bin'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'javac')) && fs.existsSync(path.join(dir, 'java'))) {
      return dir;
    }
  }
  return null;
}

async function main() {
  const steps = [];
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.cpSync(TEMPLATES_DIR, WORK_DIR, { recursive: true });

  const jdkBinDir = resolveJdkBinDir();
  const javacCmd = jdkBinDir ? path.join(jdkBinDir, 'javac') : 'javac';
  const javaCmd = jdkBinDir ? path.join(jdkBinDir, 'java') : 'java';
  const jarCmd = jdkBinDir ? path.join(jdkBinDir, 'jar') : 'jar';

  // 1. Block codegen verification
  const entryMod = await import(pathToFileURL(path.join(SDK_DIR, 'blocks', 'index.mjs')).href);
  const generatedJava = entryMod.generateHelloWorld();
  if (!generatedJava.includes('Hello, Codock!')) {
    throw new Error('Java block generator output missing "Hello, Codock!"');
  }
  const mainJavaPath = path.join(WORK_DIR, 'src', 'xyz', 'codock', 'starter', 'Main.java');
  fs.writeFileSync(mainJavaPath, generatedJava, 'utf8');
  steps.push({
    step: 'block-codegen',
    status: 'ok',
    detail: 'Generated src/xyz/codock/starter/Main.java from Java Blockly definitions',
  });

  // 2. Check javac & java versions
  const javacVerRes = spawnSync(javacCmd, ['-version'], { encoding: 'utf8' });
  if (javacVerRes.status !== 0) {
    throw new Error(`javac unavailable: ${javacVerRes.stderr || javacVerRes.stdout}`);
  }
  const javacVersion = (`${javacVerRes.stdout || ''}${javacVerRes.stderr || ''}`).trim();

  const javaVerRes = spawnSync(javaCmd, ['-version'], { encoding: 'utf8' });
  const javaVersion = (`${javaVerRes.stdout || ''}${javaVerRes.stderr || ''}`).trim().split('\n')[0];

  // 3. Compile Main.java
  const outDir = path.join(WORK_DIR, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const compileRes = spawnSync(
    javacCmd,
    ['--release', '17', '-encoding', 'UTF-8', '-d', 'out', 'src/xyz/codock/starter/Main.java'],
    { cwd: WORK_DIR, encoding: 'utf8' }
  );
  if (compileRes.status !== 0) {
    throw new Error(`javac compile failed:\n${compileRes.stderr}`);
  }
  steps.push({
    step: 'javac-compile',
    command: 'javac --release 17 -encoding UTF-8 -d out src/xyz/codock/starter/Main.java',
    toolchain: javacVersion,
    exitCode: 0,
    status: 'ok',
  });

  // 4. Package executable JAR
  const jarRes = spawnSync(jarCmd, ['cfm', 'codock-hello.jar', 'MANIFEST.MF', '-C', 'out', '.'], {
    cwd: WORK_DIR,
    encoding: 'utf8',
  });
  if (jarRes.status !== 0) {
    throw new Error(`jar packaging failed:\n${jarRes.stderr}`);
  }
  steps.push({
    step: 'jar-package',
    command: 'jar cfm codock-hello.jar MANIFEST.MF -C out .',
    exitCode: 0,
    status: 'ok',
  });

  // 5. Execute JVM class & JAR and verify stdout
  const runRes = spawnSync(javaCmd, ['-jar', 'codock-hello.jar'], {
    cwd: WORK_DIR,
    encoding: 'utf8',
  });
  if (runRes.status !== 0) {
    throw new Error(`java execution failed (exit ${runRes.status}):\n${runRes.stderr}`);
  }
  const stdoutText = (runRes.stdout || '').trim();
  if (!stdoutText.includes('Hello, Codock!')) {
    throw new Error(`Expected "Hello, Codock!" in Java stdout, got:\n${stdoutText}`);
  }
  steps.push({
    step: 'java-run',
    command: 'java -jar codock-hello.jar',
    toolchain: javaVersion,
    exitCode: runRes.status,
    stdout: stdoutText,
    status: 'ok',
  });

  fs.rmSync(WORK_DIR, { recursive: true, force: true });

  const report = {
    sdkId: 'java',
    version: '1.0.0',
    verified: true,
    status: 'passed',
    expectedOutput: 'Hello, Codock!',
    observedOutput: stdoutText.split('\n')[0],
    javacVersion,
    javaVersion,
    steps,
  };

  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log('[java] Verification PASSED -> build/build-report.json');
}

main().catch((err) => {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  console.error('[java] Verification FAILED:', err);
  process.exit(1);
});
