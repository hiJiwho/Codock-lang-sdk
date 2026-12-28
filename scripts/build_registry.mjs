import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertSafeRelativePath,
  computePayloadSha256,
  createDeterministicZip,
  sha256Hex,
} from './zip_util.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SDKS_DIR = path.join(ROOT_DIR, 'sdks');
const PACKAGES_DIR = path.join(ROOT_DIR, 'packages');
const ROOT_REGISTRY_PATH = path.join(ROOT_DIR, 'registry.json');
const DOCS_REGISTRY_PATH = path.join(ROOT_DIR, 'docs', 'registry.json');

const REPO_OWNER = 'hiJiwho';
const REPO_NAME = 'Codock-lang-sdk';
const RAW_BASE_URL = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/packages`;

const ID_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER_REGEX = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_REGEX = /^[0-9a-f]{64}$/;
const ALLOWED_TARGETS = new Set(['web', 'desktop', 'mobile', 'jvm', 'native', 'cli', 'embedded']);

export function validateManifestObject(manifest, folderName, sdkDir) {
  const errors = [];
  const fail = (msg) => errors.push(`[${folderName}] ${msg}`);

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return [`[${folderName}] sdk.manifest.json must be a JSON object`];
  }

  // Prototype pollution / dangerous keys check
  for (const forbidden of ['__proto__', 'constructor', 'prototype']) {
    if (Object.prototype.hasOwnProperty.call(manifest, forbidden)) {
      fail(`Forbidden key "${forbidden}"`);
    }
  }

  if (manifest.schemaVersion !== 1) {
    fail(`schemaVersion must be 1 (got ${JSON.stringify(manifest.schemaVersion)})`);
  }

  if (typeof manifest.id !== 'string' || !ID_REGEX.test(manifest.id) || manifest.id.length > 64) {
    fail(`id must be lowercase kebab-case <= 64 chars (got ${JSON.stringify(manifest.id)})`);
  } else if (manifest.id !== folderName) {
    fail(`manifest.id "${manifest.id}" must match directory name "sdks/${folderName}"`);
  } else if (manifest.id.startsWith('sys-') || manifest.id.startsWith('mod-')) {
    fail(`id "${manifest.id}" cannot use reserved prefix sys- or mod-`);
  }

  if (typeof manifest.name !== 'string' || manifest.name.trim().length < 1 || manifest.name.length > 64) {
    fail('name must be a non-empty string (1..64 chars)');
  }

  if (typeof manifest.version !== 'string' || !SEMVER_REGEX.test(manifest.version)) {
    fail(`version must be valid SemVer (got ${JSON.stringify(manifest.version)})`);
  }

  if (manifest.kind !== 'lang') {
    fail(`kind must be "lang" (got ${JSON.stringify(manifest.kind)})`);
  }

  if (typeof manifest.description !== 'string' || manifest.description.trim().length < 1 || manifest.description.length > 300) {
    fail('description must be a non-empty string (1..300 chars)');
  }

  if (typeof manifest.author !== 'string' || manifest.author.trim().length < 1 || manifest.author.length > 64) {
    fail('author must be a non-empty string (1..64 chars)');
  }

  if (!manifest.developer || typeof manifest.developer !== 'object' || Array.isArray(manifest.developer)) {
    fail('developer must be an object with { name, github }');
  } else {
    if (typeof manifest.developer.name !== 'string' || !manifest.developer.name.trim()) {
      fail('developer.name must be a non-empty string');
    }
    if (typeof manifest.developer.github !== 'string' || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/?$/.test(manifest.developer.github)) {
      fail('developer.github must be a valid https://github.com/<handle> URL');
    }
  }

  if (typeof manifest.license !== 'string' || !manifest.license.trim()) {
    fail('license must be a non-empty SPDX license identifier (e.g. "MIT")');
  }

  if (typeof manifest.entry !== 'string') {
    fail('entry must be a relative POSIX file path string');
  } else {
    try {
      assertSafeRelativePath(manifest.entry, 'entry');
    } catch (err) {
      fail(err.message);
    }
  }

  if (!Array.isArray(manifest.targets) || manifest.targets.length === 0) {
    fail('targets must be a non-empty array');
  } else {
    const seenTargets = new Set();
    for (const t of manifest.targets) {
      if (typeof t !== 'string' || !ALLOWED_TARGETS.has(t)) {
        fail(`Unsupported target "${t}" (allowed: ${Array.from(ALLOWED_TARGETS).join(', ')})`);
      }
      if (seenTargets.has(t)) {
        fail(`Duplicate target "${t}"`);
      }
      seenTargets.add(t);
    }
  }

  if (typeof manifest.apiVersion !== 'string' || !SEMVER_REGEX.test(manifest.apiVersion)) {
    fail(`apiVersion must be valid SemVer (got ${JSON.stringify(manifest.apiVersion)})`);
  }

  if (typeof manifest.minCodockVersion !== 'string' || !SEMVER_REGEX.test(manifest.minCodockVersion)) {
    fail(`minCodockVersion must be valid SemVer (got ${JSON.stringify(manifest.minCodockVersion)})`);
  }

  if (typeof manifest.sha256 !== 'string' || (manifest.sha256 !== 'AUTO' && !SHA256_REGEX.test(manifest.sha256))) {
    fail('sha256 must be a 64-char lowercase hex SHA-256 string (or "AUTO" prior to initial build_registry run)');
  }

  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    fail('files must be a non-empty array of relative POSIX file paths');
  } else {
    const seenFiles = new Set();
    for (const f of manifest.files) {
      try {
        assertSafeRelativePath(f, 'files[]');
      } catch (err) {
        fail(err.message);
        continue;
      }
      if (f === 'sdk.manifest.json') {
        fail('files[] must not include sdk.manifest.json (prevents circular sha256 self-reference)');
      }
      if (seenFiles.has(f)) {
        fail(`Duplicate entry in files[]: "${f}"`);
      }
      seenFiles.add(f);

      const absFile = path.join(sdkDir, f);
      if (!fs.existsSync(absFile)) {
        fail(`Listed file does not exist: "${f}"`);
      } else {
        const st = fs.lstatSync(absFile);
        if (st.isSymbolicLink() || !st.isFile()) {
          fail(`Listed path "${f}" must be a regular file (symlinks/directories prohibited)`);
        }
      }
    }

    if (typeof manifest.entry === 'string' && !seenFiles.has(manifest.entry)) {
      fail(`entry "${manifest.entry}" must be listed in files[]`);
    }

    // Check required SDK subdirectories exist in files[] (blocks/, templates/, build/)
    const hasBlocks = manifest.files.some((f) => f.startsWith('blocks/'));
    const hasTemplates = manifest.files.some((f) => f.startsWith('templates/'));
    const hasBuild = manifest.files.some((f) => f.startsWith('build/'));
    if (!hasBlocks) fail('SDK must include at least one file under blocks/');
    if (!hasTemplates) fail('SDK must include at least one file under templates/');
    if (!hasBuild) fail('SDK must include at least one file under build/');
  }

  if (!manifest.compatibility || typeof manifest.compatibility !== 'object' || Array.isArray(manifest.compatibility)) {
    fail('compatibility must be an object');
  } else {
    if (!Number.isInteger(manifest.compatibility.bdmSchemaVersion) || manifest.compatibility.bdmSchemaVersion < 1) {
      fail('compatibility.bdmSchemaVersion must be a positive integer');
    }
    if (
      typeof manifest.compatibility.minBodockKernelVersion !== 'string' ||
      !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(manifest.compatibility.minBodockKernelVersion)
    ) {
      fail('compatibility.minBodockKernelVersion must be a valid version string (e.g. "0.8.0.0")');
    }
  }

  if (typeof manifest.verified !== 'boolean') {
    fail('verified must be a boolean (true for verified official/audited SDKs, false for unverified 3rd-party SDKs)');
  }

  return errors;
}

function main() {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has('--check');

  if (!fs.existsSync(SDKS_DIR)) {
    console.error(`[FAIL] Missing sdks directory: ${SDKS_DIR}`);
    process.exit(1);
  }

  const sdkFolders = fs
    .readdirSync(SDKS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort();

  if (sdkFolders.length === 0) {
    console.error('[FAIL] No SDK directories found under sdks/');
    process.exit(1);
  }

  const allErrors = [];
  const seenIds = new Set();
  const sdkRecords = [];

  for (const folder of sdkFolders) {
    const sdkDir = path.join(SDKS_DIR, folder);
    const manifestPath = path.join(sdkDir, 'sdk.manifest.json');
    if (!fs.existsSync(manifestPath)) {
      allErrors.push(`[${folder}] Missing sdk.manifest.json`);
      continue;
    }

    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      allErrors.push(`[${folder}] Invalid JSON in sdk.manifest.json: ${err.message}`);
      continue;
    }

    const errs = validateManifestObject(manifest, folder, sdkDir);
    if (errs.length > 0) {
      allErrors.push(...errs);
      continue;
    }

    if (seenIds.has(manifest.id)) {
      allErrors.push(`[${folder}] Duplicate SDK id "${manifest.id}"`);
      continue;
    }
    seenIds.add(manifest.id);

    // Load payload files
    const payloadMap = new Map();
    for (const relPath of manifest.files) {
      const absFile = path.join(sdkDir, relPath);
      payloadMap.set(relPath, fs.readFileSync(absFile));
    }

    const computedPayloadSha256 = computePayloadSha256(payloadMap);
    if (manifest.sha256 !== computedPayloadSha256) {
      if (checkOnly) {
        allErrors.push(
          `[${folder}] manifest.sha256 mismatch: expected ${computedPayloadSha256}, got ${manifest.sha256}`
        );
        continue;
      }
      manifest.sha256 = computedPayloadSha256;
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      console.log(`[SYNC] Updated ${folder}/sdk.manifest.json payload sha256 -> ${computedPayloadSha256}`);
    }

    const manifestBytes = fs.readFileSync(manifestPath);
    const zipEntries = new Map(payloadMap);
    zipEntries.set('sdk.manifest.json', manifestBytes);

    const zipBuffer = createDeterministicZip(zipEntries);
    const zipSha256 = sha256Hex(zipBuffer);
    const zipFileName = `${manifest.id}-${manifest.version}.zip`;

    sdkRecords.push({
      manifest,
      zipFileName,
      zipBuffer,
      zipSha256,
      payloadSha256: computedPayloadSha256,
      sizeBytes: zipBuffer.length,
    });
  }

  if (allErrors.length > 0) {
    console.error('[FAIL] SDK manifest validation failed (fail-closed):');
    for (const e of allErrors) {
      console.error(`  - ${e}`);
    }
    process.exit(1);
  }

  fs.mkdirSync(PACKAGES_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(DOCS_REGISTRY_PATH), { recursive: true });

  // Remove stale zip packages not matching current SDK versions
  const expectedZips = new Set(sdkRecords.map((r) => r.zipFileName));
  if (!checkOnly) {
    for (const existing of fs.readdirSync(PACKAGES_DIR)) {
      if (existing.endsWith('.zip') && !expectedZips.has(existing)) {
        fs.unlinkSync(path.join(PACKAGES_DIR, existing));
      }
    }
  }

  const packages = sdkRecords.map(({ manifest, zipFileName, zipBuffer, zipSha256, payloadSha256, sizeBytes }) => {
    const zipOutPath = path.join(PACKAGES_DIR, zipFileName);
    if (!checkOnly) {
      fs.writeFileSync(zipOutPath, zipBuffer);
    }
    return {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      kind: manifest.kind,
      verified: manifest.verified,
      badge: manifest.verified ? '공식 검증됨' : '미검증',
      description: manifest.description,
      author: manifest.author,
      developer: manifest.developer,
      license: manifest.license,
      url: `${RAW_BASE_URL}/${zipFileName}`,
      packagePath: `packages/${zipFileName}`,
      sha256: zipSha256,
      manifestPayloadSha256: payloadSha256,
      sizeBytes,
      targets: manifest.targets,
      entry: manifest.entry,
      apiVersion: manifest.apiVersion,
      minCodockVersion: manifest.minCodockVersion,
      compatibility: manifest.compatibility,
    };
  });

  const counts = {
    total: packages.length,
    lang: packages.filter((p) => p.kind === 'lang').length,
    verified: packages.filter((p) => p.verified).length,
    unverified: packages.filter((p) => !p.verified).length,
  };

  // Preserve generatedAt when package metadata & hashes have not changed (deterministic idempotency)
  let generatedAt = process.env.SOURCE_DATE_EPOCH
    ? new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000).toISOString()
    : new Date().toISOString();

  if (!process.env.SOURCE_DATE_EPOCH && fs.existsSync(ROOT_REGISTRY_PATH)) {
    try {
      const prev = JSON.parse(fs.readFileSync(ROOT_REGISTRY_PATH, 'utf8'));
      if (
        prev &&
        prev.schemaVersion === 1 &&
        typeof prev.generatedAt === 'string' &&
        JSON.stringify(prev.counts) === JSON.stringify(counts) &&
        JSON.stringify(prev.packages) === JSON.stringify(packages)
      ) {
        generatedAt = prev.generatedAt;
      }
    } catch {
      // ignore corrupted previous registry
    }
  }

  const registryObj = {
    schemaVersion: 1,
    generatedAt,
    counts,
    packages,
  };

  const registryJson = `${JSON.stringify(registryObj, null, 2)}\n`;

  if (!checkOnly) {
    fs.writeFileSync(ROOT_REGISTRY_PATH, registryJson, 'utf8');
    fs.writeFileSync(DOCS_REGISTRY_PATH, registryJson, 'utf8');
  }

  console.log(`[OK] Packaged ${packages.length} language SDK(s) -> registry.json & docs/registry.json`);
  for (const pkg of packages) {
    console.log(
      `  • ${pkg.id}@${pkg.version} [${pkg.verified ? 'verified' : '미검증'}] zip=${pkg.sizeBytes}B sha256=${pkg.sha256.slice(0, 16)}...`
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
