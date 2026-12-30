import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  FORBIDDEN_MANIFEST_SELF_CLAIM_KEYS,
  OFFICIAL_LANG_STARTER_IDS,
  evaluateRegistryTrust,
  validateBlocksSpec,
  validateManifestObject,
} from './build_registry.mjs';
import {
  assertNoSymlinkEscape,
  assertSafeRelativePath,
  computePayloadSha256,
  createDeterministicZip,
  parseSafeJson,
  sha256Hex,
  verifyAndExtractZip,
} from './zip_util.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
}

console.log('Running Codock-lang-sdk unit, block-prefix, and security tests...\n');

// 1. <sdk-id>.* block prefix rule tests
await runTest('blocks: valid <sdk-id>.* spec passes', () => {
  const errs = validateBlocksSpec(
    {
      sdkId: 'my-sdk',
      language: 'typescript',
      blocks: [
        {
          type: 'my-sdk.on_start',
          label: 'Start %1',
          shape: 'hat',
          args: [{ name: 'BODY', type: 'statement' }],
          codeTemplate: 'function main() {\n{{BODY}}\n}\n',
        },
        {
          type: 'my-sdk.print_msg',
          label: 'Print %1',
          shape: 'statement',
          args: [{ name: 'TEXT', type: 'string', default: 'Hello, Codock!' }],
          codeTemplate: 'console.log({{TEXT}});\n',
        },
      ],
    },
    'my-sdk'
  );
  assert.deepEqual(errs, []);
});

await runTest('blocks: legacy lang_* prefix is rejected fail-closed', () => {
  const errs = validateBlocksSpec(
    {
      sdkId: 'html-ts',
      language: 'typescript',
      blocks: [
        {
          type: 'lang_html_ts_on_dom_ready',
          label: 'Legacy',
          shape: 'hat',
          args: [],
          codeTemplate: 'void 0;',
        },
      ],
    },
    'html-ts'
  );
  assert.ok(errs.some((e) => e.includes('<sdk-id>.* prefix rule')));
});

await runTest('blocks: foreign SDK prefix, empty suffix, and uppercase are rejected', () => {
  const errs = validateBlocksSpec(
    {
      sdkId: 'html-ts',
      language: 'typescript',
      blocks: [
        { type: 'java.println', label: 'Wrong SDK', shape: 'statement', args: [], codeTemplate: 'a();' },
        { type: 'html-ts.', label: 'Empty suffix', shape: 'statement', args: [], codeTemplate: 'b();' },
        { type: 'html-ts.UpperCase', label: 'Upper', shape: 'statement', args: [], codeTemplate: 'c();' },
      ],
    },
    'html-ts'
  );
  assert.equal(errs.length, 3);
});

await runTest('blocks: duplicate block type & sdkId mismatch & undeclared placeholder rejected', () => {
  const errs = validateBlocksSpec(
    {
      sdkId: 'wrong-id',
      language: 'typescript',
      blocks: [
        { type: 'html-ts.dup', label: 'A', shape: 'statement', args: [], codeTemplate: '{{MISSING}}' },
        { type: 'html-ts.dup', label: 'B', shape: 'statement', args: [], codeTemplate: 'ok();' },
      ],
    },
    'html-ts'
  );
  assert.ok(errs.some((e) => e.includes('must exactly match manifest.id')));
  assert.ok(errs.some((e) => e.includes('Duplicate block type')));
  assert.ok(errs.some((e) => e.includes('undeclared placeholder')));
});

// 2. Path traversal & symlink escape tests
await runTest('security: path traversal, absolute paths, Windows separators, control chars rejected', () => {
  const badPaths = [
    '../etc/passwd',
    'templates/../../secret.txt',
    '/etc/passwd',
    'templates\\main.ts',
    'C:templates/main.ts',
    'templates//main.ts',
    'templates/./main.ts',
    'templates/main.ts/',
    'templates/bad\x00.ts',
    '',
  ];
  for (const p of badPaths) {
    assert.throws(() => assertSafeRelativePath(p, 'test'), `Expected throw for "${p}"`);
  }
});

await runTest('security: leaf symlink and intermediate directory symlink rejected', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codock-sym-test-'));
  try {
    const sdkRoot = path.join(tmp, 'sdk');
    const outside = path.join(tmp, 'outside.txt');
    fs.mkdirSync(path.join(sdkRoot, 'blocks'), { recursive: true });
    fs.writeFileSync(outside, 'secret', 'utf8');
    fs.symlinkSync(outside, path.join(sdkRoot, 'blocks', 'leak.txt'));

    const outsideDir = path.join(tmp, 'outside-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'x.txt'), 'secret2', 'utf8');
    fs.symlinkSync(outsideDir, path.join(sdkRoot, 'templates'));

    assert.throws(() => assertNoSymlinkEscape(sdkRoot, 'blocks/leak.txt'), /symbolic link prohibited/);
    assert.throws(() => assertNoSymlinkEscape(sdkRoot, 'templates/x.txt'), /symbolic link prohibited/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 3. JSON prototype pollution & depth limit tests
await runTest('security: deep JSON prototype pollution & excessive nesting rejected', () => {
  assert.throws(() => parseSafeJson('{"__proto__":{"polluted":true}}', 'test'), /prototype pollution/);
  assert.throws(() => parseSafeJson('{"nested":{"constructor":{"x":1}}}', 'test'), /prototype pollution/);
  assert.throws(() => parseSafeJson('{"arr":[{"prototype":{}}]}', 'test'), /prototype pollution/);

  let deep = '1';
  for (let i = 0; i < 20; i += 1) deep = `{"a":${deep}}`;
  assert.throws(() => parseSafeJson(deep, 'deep', 16), /nesting depth/);
});

// 4. Circular hash reference guard
await runTest('security: sdk.manifest.json in files[] rejected (circular sha256 guard)', () => {
  const m = new Map([['sdk.manifest.json', Buffer.from('{}')]]);
  assert.throws(() => computePayloadSha256(m), /must not be included/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codock-circ-test-'));
  try {
    const manifest = {
      schemaVersion: 1,
      id: 'demo',
      name: 'Demo',
      version: '1.0.0',
      kind: 'lang',
      description: 'Demo SDK',
      author: 'tester',
      developer: { name: 'Tester', github: 'https://github.com/tester' },
      license: 'MIT',
      entry: 'blocks/index.mjs',
      targets: ['web'],
      apiVersion: '1.0.0',
      minCodockVersion: '0.9.8',
      sha256: 'AUTO',
      files: ['sdk.manifest.json', 'blocks/blocks.json', 'blocks/index.mjs'],
      compatibility: { bdmSchemaVersion: 3, minBodockKernelVersion: '0.8.0.0' },
    };
    const errs = validateManifestObject(manifest, 'demo', tmp);
    assert.ok(errs.some((e) => e.includes('circular sha256')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 5. Deterministic ZIP, non-ZIP64, CRC-32, and ZIP bomb tests
await runTest('zip: deterministic ZIP is bit-for-bit reproducible and extracts cleanly', () => {
  const entries = new Map([
    ['b/file.txt', Buffer.from('Hello, Codock!\n', 'utf8')],
    ['a/hello.txt', Buffer.from('A'.repeat(200), 'utf8')],
  ]);
  const z1 = createDeterministicZip(entries);
  const z2 = createDeterministicZip(entries);
  assert.equal(sha256Hex(z1), sha256Hex(z2));
  const extracted = verifyAndExtractZip(z1);
  assert.equal(extracted.size, 2);
  assert.equal(extracted.get('b/file.txt').toString('utf8'), 'Hello, Codock!\n');
});

await runTest('zip: ZIP bomb (high compression ratio / oversized payload) is blocked', () => {
  const bombData = Buffer.alloc(200 * 1024, 0x41); // 200 KiB of 'A' compresses to ~250 bytes (>800x ratio)
  const zipBuf = createDeterministicZip(new Map([['bomb.txt', bombData]]));
  assert.throws(() => verifyAndExtractZip(zipBuf), /ZIP bomb guard/);
});

await runTest('zip: ZIP64 extra field (0x0001) and corrupted CRC-32 are blocked', () => {
  const entries = new Map([['hello.txt', Buffer.from('Hello, Codock!')]]);
  const goodZip = createDeterministicZip(entries);

  // Corrupt one byte of CRC-32 in Central Directory
  const badCrc = Buffer.from(goodZip);
  const eocdOffset = badCrc.length - 22;
  const cdOffset = badCrc.readUInt32LE(eocdOffset + 16);
  badCrc[cdOffset + 16] ^= 0xff;
  assert.throws(() => verifyAndExtractZip(badCrc), /CRC-32 mismatch/);

  // Craft a minimal ZIP with ZIP64 EOCD locator signature 0x07064b50
  const fakeZip64 = Buffer.alloc(42);
  fakeZip64.writeUInt32LE(0x07064b50, 0);
  fakeZip64.writeUInt32LE(0x06054b50, 20);
  assert.throws(() => verifyAndExtractZip(fakeZip64), /ZIP64 archives are prohibited/);
});

// 6. All 5 official SDKs codegen & <sdk-id>.* prefix smoke tests
const OFFICIAL_SDKS = ['html-ts', 'electron', 'flutter', 'java', 'python-cef'];
for (const id of OFFICIAL_SDKS) {
  await runTest(`sdk[${id}]: blocks follow ${id}.* prefix & generateHelloWorld() emits "Hello, Codock!"`, async () => {
    const blocksJson = parseSafeJson(
      fs.readFileSync(path.join(ROOT_DIR, 'sdks', id, 'blocks', 'blocks.json'), 'utf8'),
      `blocks.json(${id})`
    );
    assert.deepEqual(validateBlocksSpec(blocksJson, id), []);

    const mod = await import(pathToFileURL(path.join(ROOT_DIR, 'sdks', id, 'blocks', 'index.mjs')).href);
    assert.equal(mod.sdkId, id);
    for (const blk of mod.blocks) {
      assert.ok(blk.type.startsWith(`${id}.`), `Block "${blk.type}" must start with "${id}."`);
    }
    const code = mod.generateHelloWorld();
    assert.equal(typeof code, 'string');
    assert.ok(code.includes('Hello, Codock!'), `${id} generateHelloWorld() missing "Hello, Codock!"`);
    assert.throws(() => mod.renderBlock(`${id}.does_not_exist`), /Unknown block type/);
  });
}

// 7. Verified self-claim spoofing prevention & registry policy tests
await runTest('security: manifest with verified/official/badge self-claim is rejected with E_VERIFIED_SPOOFING', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codock-spoof-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'blocks'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'templates'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'build'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'blocks', 'blocks.json'),
      JSON.stringify({
        sdkId: 'demo',
        language: 'typescript',
        blocks: [{ type: 'demo.run', label: 'Run', shape: 'statement', args: [], codeTemplate: 'run();' }],
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(tmp, 'blocks', 'index.mjs'), 'export const sdkId = "demo";\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'templates', 'index.html'), '<!doctype html>\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'build', 'verify.mjs'), 'export {};\n', 'utf8');

    const baseManifest = {
      schemaVersion: 1,
      id: 'demo',
      name: 'Demo',
      version: '1.0.0',
      kind: 'lang',
      description: 'Demo SDK',
      author: 'tester',
      developer: { name: 'Tester', github: 'https://github.com/tester' },
      license: 'MIT',
      entry: 'blocks/index.mjs',
      targets: ['web'],
      apiVersion: '1.0.0',
      minCodockVersion: '0.9.8',
      sha256: 'AUTO',
      files: ['blocks/blocks.json', 'blocks/index.mjs', 'templates/index.html', 'build/verify.mjs'],
      compatibility: { bdmSchemaVersion: 3, minBodockKernelVersion: '0.8.0.0' },
    };
    assert.deepEqual(validateManifestObject(baseManifest, 'demo', tmp), []);

    for (const [key, val] of [
      ['verified', true],
      ['verified', false],
      ['official', true],
      ['badge', '공식 검증됨'],
    ]) {
      const spoofed = { ...baseManifest, [key]: val };
      const errs = validateManifestObject(spoofed, 'demo', tmp);
      assert.ok(
        errs.some((e) => e.includes('E_VERIFIED_SPOOFING') && e.includes(key)),
        `Expected E_VERIFIED_SPOOFING for key "${key}", got: ${JSON.stringify(errs)}`
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await runTest('policy: all 5 official SDK manifests contain no forbidden self-claim keys', () => {
  for (const id of OFFICIAL_LANG_STARTER_IDS) {
    const manifest = parseSafeJson(
      fs.readFileSync(path.join(ROOT_DIR, 'sdks', id, 'sdk.manifest.json'), 'utf8'),
      `sdk.manifest.json(${id})`
    );
    for (const key of FORBIDDEN_MANIFEST_SELF_CLAIM_KEYS) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(manifest, key),
        false,
        `sdks/${id}/sdk.manifest.json must not contain "${key}"`
      );
    }
  }
});

await runTest('policy: registry.json has all 5 official SDKs marked verified=true & badge="공식 검증됨"', () => {
  const registry = parseSafeJson(fs.readFileSync(path.join(ROOT_DIR, 'registry.json'), 'utf8'), 'registry.json');
  assert.equal(registry.counts.verified, 5);
  assert.equal(registry.counts.unverified, 0);
  for (const id of OFFICIAL_LANG_STARTER_IDS) {
    const entry = registry.packages.find((p) => p.id === id);
    assert.ok(entry, `Missing "${id}" in registry.json`);
    assert.equal(entry.verified, true);
    assert.equal(entry.badge, '공식 검증됨');
  }
});

await runTest('policy: evaluateRegistryTrust grants verified only to official allowlist + hiJiwho', () => {
  assert.deepEqual(
    evaluateRegistryTrust({ id: 'html-ts', author: 'hiJiwho', developer: { name: 'hiJiwho' } }),
    { verified: true, badge: '공식 검증됨' }
  );
  assert.deepEqual(
    evaluateRegistryTrust({ id: 'my-3p-sdk', author: 'hiJiwho', developer: { name: 'hiJiwho' } }),
    { verified: false, badge: '미검증' }
  );
  assert.deepEqual(
    evaluateRegistryTrust({ id: 'html-ts', author: 'attacker', developer: { name: 'hiJiwho' } }),
    { verified: false, badge: '미검증' }
  );
  assert.deepEqual(
    evaluateRegistryTrust({ id: 'html-ts', author: 'hiJiwho', developer: { name: 'attacker' } }),
    { verified: false, badge: '미검증' }
  );
});

console.log(`\nTest Summary: ${passed} passed, ${failed} failed.`);
if (failed > 0) {
  process.exit(1);
}
