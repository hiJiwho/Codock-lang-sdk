import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { verifyAndExtractZip } from '../scripts/zip_util.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('docs/v2/registry.json matches html-ts-2.0.2.zip digest, size, contentSha256, and .cdk-row flex-wrap', () => {
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/v2/registry.json'), 'utf8'));
  assert.equal(reg.schemaVersion, 2);
  const pkg = reg.packages.find((p) => p.id === 'html-ts');
  assert.ok(pkg, 'html-ts package entry must exist');
  assert.equal(pkg.version, '2.0.2');
  assert.equal(pkg.url, 'https://lang.sdks.codock.753210.xyz/v2/packages/html-ts-2.0.2.zip');

  const zipPath = path.join(ROOT, 'docs/v2/packages/html-ts-2.0.2.zip');
  const zipBuf = fs.readFileSync(zipPath);
  const actualSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
  assert.equal(zipBuf.length, pkg.sizeBytes);
  assert.equal(actualSha, pkg.sha256);

  const entries = verifyAndExtractZip(zipBuf);
  const sdk = JSON.parse(entries.get('sdk.json').toString('utf8'));
  assert.equal(sdk.version, '2.0.2');
  const h = crypto.createHash('sha256');
  for (const f of sdk.files.filter((x) => x !== 'sdk.json').sort()) {
    h.update(f + '\0');
    h.update(entries.get(f));
    h.update('\0');
  }
  assert.equal(h.digest('hex'), sdk.contentSha256);

  const stylesSrc = entries.get('ui/styles.mjs').toString('utf8');
  assert.ok(
    stylesSrc.includes('.cdk-row { display: flex; flex-direction: row; flex-wrap: wrap; }'),
    'ui/styles.mjs must set flex-wrap: wrap on .cdk-row'
  );
});
