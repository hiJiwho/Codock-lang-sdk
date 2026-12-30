import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const LIVE_CREATE_SDK_URL = 'https://lang.sdks.codock.753210.xyz/CREATE_SDK.md';
const STATIC_INDEX = fs.readFileSync(path.join(ROOT, 'docs', 'index.html'), 'utf8');

test('docs/index.html: "3분 만에 SDK 만들기" 는 라이브 200 URL 을 가리킨다 (GitHub main blob 404 제거)', () => {
  assert.ok(
    STATIC_INDEX.includes(`href="${LIVE_CREATE_SDK_URL}"`),
    'hero CTA must use the live lang.sdks CREATE_SDK.md URL',
  );
  assert.equal(
    STATIC_INDEX.includes('github.com/hiJiwho/Codock-lang-sdk/blob/main/docs/CREATE_SDK.md'),
    false,
    'GitHub main blob link 404s while main does not contain docs/ yet',
  );
});

test('docs/index.html: 정적 링크 중 존재하지 않는 GitHub main 경로(Docs)가 없다', () => {
  const hrefs = [...STATIC_INDEX.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m) => m[1]);
  for (const url of hrefs) {
    assert.equal(/\/blob\/main\/.*CREATE_SDK\.md$/.test(url), false, `stale GitHub main doc link: ${url}`);
  }
  // 저장소 홈 링크는 유지
  assert.ok(hrefs.includes('https://github.com/hiJiwho/Codock-lang-sdk'), 'repository home link');
});

test('docs/CREATE_SDK.md: 라이브 URL 이 서빙하는 파일이 저장소에 실제로 존재한다', () => {
  const docPath = path.join(ROOT, 'docs', 'CREATE_SDK.md');
  assert.ok(fs.existsSync(docPath), 'docs/CREATE_SDK.md must exist');
  assert.ok(fs.readFileSync(docPath, 'utf8').length > 500, 'docs/CREATE_SDK.md must not be empty');
});
