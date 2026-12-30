import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertNoDangerousKeys,
  assertNoSymlinkEscape,
  assertSafeRelativePath,
  computePayloadSha256,
  createDeterministicZip,
  parseSafeJson,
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
const ARG_NAME_REGEX = /^[A-Z][A-Z0-9_]{0,31}$/;
const PLACEHOLDER_REGEX = /\{\{([A-Za-z0-9_]+)\}\}/g;
const ALLOWED_TARGETS = new Set(['web', 'desktop', 'mobile', 'jvm', 'native', 'cli', 'embedded']);
const ALLOWED_SHAPES = new Set(['hat', 'statement', 'value']);
const ALLOWED_ARG_TYPES = new Set(['string', 'number', 'boolean', 'dropdown', 'comp_id', 'value', 'statement']);

export const OFFICIAL_LANG_STARTER_IDS = Object.freeze([
  'html-ts',
  'electron',
  'flutter',
  'java',
  'python-cef',
]);
const OFFICIAL_LANG_STARTER_ID_SET = new Set(OFFICIAL_LANG_STARTER_IDS);
export const FORBIDDEN_MANIFEST_SELF_CLAIM_KEYS = Object.freeze(['verified', 'official', 'badge']);

/**
 * Determine registry-level trust (verified/badge) strictly by registry policy,
 * never by manifest self-declaration.
 */
export function evaluateRegistryTrust(manifest) {
  const isOfficial =
    Boolean(manifest && typeof manifest === 'object' && !Array.isArray(manifest)) &&
    OFFICIAL_LANG_STARTER_ID_SET.has(manifest.id) &&
    manifest.author === 'hiJiwho' &&
    manifest.developer?.name === 'hiJiwho';
  return {
    verified: isOfficial,
    badge: isOfficial ? '공식 검증됨' : '미검증',
  };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Validate `blocks/blocks.json` against the strict `<sdk-id>.*` block prefix rule
 * and structural invariants. Fail-closed on any violation.
 */
export function validateBlocksSpec(blocksSpec, sdkId) {
  const errors = [];
  const fail = (msg) => errors.push(`[${sdkId}] blocks/blocks.json: ${msg}`);

  if (!blocksSpec || typeof blocksSpec !== 'object' || Array.isArray(blocksSpec)) {
    return [`[${sdkId}] blocks/blocks.json must be a JSON object`];
  }

  try {
    assertNoDangerousKeys(blocksSpec, `blocks.json(${sdkId})`);
  } catch (err) {
    fail(err.message);
    return errors;
  }

  if (blocksSpec.sdkId !== sdkId) {
    fail(`sdkId "${blocksSpec.sdkId}" must exactly match manifest.id "${sdkId}"`);
  }

  if (typeof blocksSpec.language !== 'string' || !blocksSpec.language.trim()) {
    fail('language must be a non-empty string');
  }

  if (!Array.isArray(blocksSpec.blocks) || blocksSpec.blocks.length === 0) {
    fail('blocks must be a non-empty array');
    return errors;
  }
  if (blocksSpec.blocks.length > 128) {
    fail(`blocks count (${blocksSpec.blocks.length}) exceeds maximum 128`);
  }

  const blockTypeRegex = new RegExp(`^${escapeRegExp(sdkId)}\\.[a-z][a-z0-9_]{1,63}$`);
  const seenTypes = new Set();

  for (let i = 0; i < blocksSpec.blocks.length; i += 1) {
    const blk = blocksSpec.blocks[i];
    if (!blk || typeof blk !== 'object' || Array.isArray(blk)) {
      fail(`blocks[${i}] must be an object`);
      continue;
    }

    if (typeof blk.type !== 'string' || !blockTypeRegex.test(blk.type)) {
      fail(
        `blocks[${i}].type "${blk.type}" violates <sdk-id>.* prefix rule (expected "${sdkId}.<snake_case>", matching ${blockTypeRegex})`
      );
    } else if (seenTypes.has(blk.type)) {
      fail(`Duplicate block type "${blk.type}"`);
    } else {
      seenTypes.add(blk.type);
    }

    if (typeof blk.label !== 'string' || !blk.label.trim()) {
      fail(`blocks[${i}] ("${blk.type || '?'}") must have a non-empty label`);
    }
    if (!ALLOWED_SHAPES.has(blk.shape)) {
      fail(`blocks[${i}] ("${blk.type || '?'}") has invalid shape "${blk.shape}" (allowed: hat, statement, value)`);
    }
    if (typeof blk.codeTemplate !== 'string' || blk.codeTemplate.length === 0) {
      fail(`blocks[${i}] ("${blk.type || '?'}") must have a non-empty codeTemplate`);
    }

    const declaredArgs = new Set();
    if (blk.args !== undefined) {
      if (!Array.isArray(blk.args)) {
        fail(`blocks[${i}] ("${blk.type || '?'}") args must be an array`);
      } else {
        for (const arg of blk.args) {
          if (!arg || typeof arg !== 'object' || Array.isArray(arg)) {
            fail(`blocks[${i}] ("${blk.type || '?'}") contains invalid arg entry`);
            continue;
          }
          if (typeof arg.name !== 'string' || !ARG_NAME_REGEX.test(arg.name)) {
            fail(`blocks[${i}] ("${blk.type || '?'}") arg.name "${arg.name}" must match ${ARG_NAME_REGEX}`);
          } else if (declaredArgs.has(arg.name)) {
            fail(`blocks[${i}] ("${blk.type || '?'}") duplicate arg.name "${arg.name}"`);
          } else {
            declaredArgs.add(arg.name);
          }
          if (typeof arg.type !== 'string' || !ALLOWED_ARG_TYPES.has(arg.type)) {
            fail(`blocks[${i}] ("${blk.type || '?'}") arg "${arg.name}" has unsupported type "${arg.type}"`);
          }
        }
      }
    }

    if (typeof blk.codeTemplate === 'string') {
      for (const m of blk.codeTemplate.matchAll(PLACEHOLDER_REGEX)) {
        const placeholder = m[1];
        if (!declaredArgs.has(placeholder)) {
          fail(
            `blocks[${i}] ("${blk.type || '?'}") codeTemplate references undeclared placeholder "{{${placeholder}}}"`
          );
        }
      }
    }
  }

  return errors;
}

export function validateManifestObject(manifest, folderName, sdkDir) {
  const errors = [];
  const fail = (msg) => errors.push(`[${folderName}] ${msg}`);

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return [`[${folderName}] sdk.manifest.json must be a JSON object`];
  }

  // Deep prototype pollution & JSON depth check
  try {
    assertNoDangerousKeys(manifest, `sdk.manifest.json(${folderName})`);
  } catch (err) {
    fail(err.message);
    return errors;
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

  const seenFiles = new Set();
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    fail('files must be a non-empty array of relative POSIX file paths');
  } else {
    for (const f of manifest.files) {
      try {
        assertSafeRelativePath(f, 'files[]');
      } catch (err) {
        fail(err.message);
        continue;
      }
      if (f === 'sdk.manifest.json') {
        fail('files[] must not include sdk.manifest.json (prevents circular sha256 self-reference)');
        continue;
      }
      if (seenFiles.has(f)) {
        fail(`Duplicate entry in files[]: "${f}"`);
        continue;
      }
      seenFiles.add(f);

      try {
        assertNoSymlinkEscape(sdkDir, f, 'files[]');
      } catch (err) {
        fail(err.message);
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
    if (!seenFiles.has('blocks/blocks.json')) {
      fail('SDK must list "blocks/blocks.json" in files[] for block prefix validation');
    }
  }

  // Validate blocks/blocks.json (<sdk-id>.* prefix rule) when present
  if (typeof manifest.id === 'string' && seenFiles.has('blocks/blocks.json')) {
    const blocksPath = path.join(sdkDir, 'blocks', 'blocks.json');
    if (fs.existsSync(blocksPath) && !fs.lstatSync(blocksPath).isSymbolicLink()) {
      try {
        const blocksSpec = parseSafeJson(fs.readFileSync(blocksPath, 'utf8'), `blocks.json(${manifest.id})`);
        errors.push(...validateBlocksSpec(blocksSpec, manifest.id));
      } catch (err) {
        fail(`Invalid blocks/blocks.json: ${err.message}`);
      }
    }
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

  for (const forbiddenKey of FORBIDDEN_MANIFEST_SELF_CLAIM_KEYS) {
    if (Object.prototype.hasOwnProperty.call(manifest, forbiddenKey)) {
      fail(
        `E_VERIFIED_SPOOFING: sdk.manifest.json must not self-declare "${forbiddenKey}" (registry trust is determined exclusively by official registry policy)`
      );
    }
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
    .filter((d) => d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort();

  if (sdkFolders.length === 0) {
    console.error('[FAIL] No SDK directories found under sdks/');
    process.exit(1);
  }

  const allErrors = [];
  const seenIds = new Set();
  const globalBlockTypes = new Map();
  const sdkRecords = [];

  for (const folder of sdkFolders) {
    const sdkDir = path.join(SDKS_DIR, folder);
    const manifestPath = path.join(sdkDir, 'sdk.manifest.json');
    if (!fs.existsSync(manifestPath) || fs.lstatSync(manifestPath).isSymbolicLink()) {
      allErrors.push(`[${folder}] Missing or symlinked sdk.manifest.json`);
      continue;
    }

    let manifest;
    try {
      manifest = parseSafeJson(fs.readFileSync(manifestPath, 'utf8'), `sdk.manifest.json(${folder})`);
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

    // Check cross-SDK block type uniqueness and collect block count
    const blocksSpec = parseSafeJson(
      fs.readFileSync(path.join(sdkDir, 'blocks', 'blocks.json'), 'utf8'),
      `blocks.json(${manifest.id})`
    );
    for (const blk of blocksSpec.blocks) {
      if (globalBlockTypes.has(blk.type)) {
        allErrors.push(
          `[${folder}] Block type "${blk.type}" collides with SDK "${globalBlockTypes.get(blk.type)}"`
        );
      } else {
        globalBlockTypes.set(blk.type, manifest.id);
      }
    }

    // Load payload files
    const payloadMap = new Map();
    for (const relPath of manifest.files) {
      const absFile = assertNoSymlinkEscape(sdkDir, relPath, 'files[]');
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
      blockCount: blocksSpec.blocks.length,
      blockPrefix: `${manifest.id}.`,
      zipFileName,
      zipBuffer,
      zipSha256,
      payloadSha256: computedPayloadSha256,
      sizeBytes: zipBuffer.length,
    });
  }

  if (allErrors.length > 0) {
    console.error('[FAIL] SDK manifest/block validation failed (fail-closed):');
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

  const packages = sdkRecords.map(
    ({ manifest, blockCount, blockPrefix, zipFileName, zipBuffer, zipSha256, payloadSha256, sizeBytes }) => {
      const zipOutPath = path.join(PACKAGES_DIR, zipFileName);
      if (!checkOnly) {
        fs.writeFileSync(zipOutPath, zipBuffer);
      }
      const trust = evaluateRegistryTrust(manifest);
      return {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        kind: manifest.kind,
        verified: trust.verified,
        badge: trust.badge,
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
        blockPrefix,
        blockCount,
        apiVersion: manifest.apiVersion,
        minCodockVersion: manifest.minCodockVersion,
        compatibility: manifest.compatibility,
      };
    }
  );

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
      const prev = parseSafeJson(fs.readFileSync(ROOT_REGISTRY_PATH, 'utf8'), 'registry.json');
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
      `  • ${pkg.id}@${pkg.version} [${pkg.verified ? 'verified' : '미검증'}] blocks=${pkg.blockCount} (${pkg.blockPrefix}*) zip=${pkg.sizeBytes}B sha256=${pkg.sha256.slice(0, 16)}...`
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
