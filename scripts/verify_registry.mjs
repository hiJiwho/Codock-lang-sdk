import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FORBIDDEN_MANIFEST_SELF_CLAIM_KEYS,
  evaluateRegistryTrust,
  validateBlocksSpec,
  validateManifestObject,
} from './build_registry.mjs';
import {
  assertNoSymlinkEscape,
  computePayloadSha256,
  createDeterministicZip,
  parseSafeJson,
  sha256Hex,
  verifyAndExtractZip,
} from './zip_util.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SDKS_DIR = path.join(ROOT_DIR, 'sdks');
const PACKAGES_DIR = path.join(ROOT_DIR, 'packages');
const ROOT_REGISTRY_PATH = path.join(ROOT_DIR, 'registry.json');
const DOCS_REGISTRY_PATH = path.join(ROOT_DIR, 'docs', 'registry.json');

const SHA256_REGEX = /^[0-9a-f]{64}$/;

function failClosed(errors) {
  console.error('[VERIFY FAIL] Integrity or schema verification failed:');
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

function main() {
  const errors = [];

  if (!fs.existsSync(ROOT_REGISTRY_PATH)) {
    errors.push('Missing root registry.json');
  }
  if (!fs.existsSync(DOCS_REGISTRY_PATH)) {
    errors.push('Missing docs/registry.json');
  }
  if (errors.length > 0) failClosed(errors);

  const rootRegRaw = fs.readFileSync(ROOT_REGISTRY_PATH, 'utf8');
  const docsRegRaw = fs.readFileSync(DOCS_REGISTRY_PATH, 'utf8');

  if (rootRegRaw !== docsRegRaw) {
    errors.push('registry.json and docs/registry.json are out of sync (byte mismatch)');
  }

  let registry;
  try {
    registry = parseSafeJson(rootRegRaw, 'registry.json');
  } catch (err) {
    failClosed([`Invalid JSON in registry.json: ${err.message}`]);
  }

  if (registry.schemaVersion !== 1) {
    errors.push(`registry.schemaVersion must be 1 (got ${registry.schemaVersion})`);
  }
  if (typeof registry.generatedAt !== 'string' || Number.isNaN(Date.parse(registry.generatedAt))) {
    errors.push('registry.generatedAt must be a valid ISO-8601 date string');
  }
  if (!Array.isArray(registry.packages) || registry.packages.length === 0) {
    errors.push('registry.packages must be a non-empty array');
  }

  const sdkFolders = fs
    .readdirSync(SDKS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort();

  if (registry.packages.length !== sdkFolders.length) {
    errors.push(
      `Package count mismatch: registry has ${registry.packages.length}, sdks/ has ${sdkFolders.length}`
    );
  }
  if (
    !registry.counts ||
    registry.counts.total !== sdkFolders.length ||
    registry.counts.lang !== sdkFolders.length ||
    registry.counts.verified !== registry.packages.filter((p) => p.verified === true).length ||
    registry.counts.unverified !== registry.packages.filter((p) => p.verified === false).length
  ) {
    errors.push(`registry.counts mismatch: ${JSON.stringify(registry.counts)}`);
  }

  const pkgById = new Map();
  for (const pkg of registry.packages) {
    if (pkgById.has(pkg.id)) {
      errors.push(`Duplicate package id in registry.json: "${pkg.id}"`);
    }
    pkgById.set(pkg.id, pkg);
  }

  const expectedZipNames = new Set();
  const globalBlockTypes = new Map();

  for (const folder of sdkFolders) {
    const sdkDir = path.join(SDKS_DIR, folder);
    const manifestPath = path.join(sdkDir, 'sdk.manifest.json');
    if (!fs.existsSync(manifestPath) || fs.lstatSync(manifestPath).isSymbolicLink()) {
      errors.push(`[${folder}] Missing or symlinked sdk.manifest.json`);
      continue;
    }

    let manifest;
    try {
      manifest = parseSafeJson(fs.readFileSync(manifestPath, 'utf8'), `sdk.manifest.json(${folder})`);
    } catch (err) {
      errors.push(`[${folder}] Invalid JSON in sdk.manifest.json: ${err.message}`);
      continue;
    }

    const mErrors = validateManifestObject(manifest, folder, sdkDir);
    if (mErrors.length > 0) {
      errors.push(...mErrors);
      continue;
    }

    if (!SHA256_REGEX.test(manifest.sha256)) {
      errors.push(`[${folder}] sdk.manifest.json sha256 must be a finalized 64-hex digest`);
      continue;
    }

    // 1. Re-verify blocks/blocks.json (<sdk-id>.* prefix & cross-SDK uniqueness)
    const blocksPath = assertNoSymlinkEscape(sdkDir, 'blocks/blocks.json', 'blocks/blocks.json');
    let blocksSpec;
    try {
      blocksSpec = parseSafeJson(fs.readFileSync(blocksPath, 'utf8'), `blocks.json(${manifest.id})`);
      const bErrors = validateBlocksSpec(blocksSpec, manifest.id);
      if (bErrors.length > 0) {
        errors.push(...bErrors);
        continue;
      }
      for (const blk of blocksSpec.blocks) {
        if (globalBlockTypes.has(blk.type)) {
          errors.push(`[${folder}] Block type "${blk.type}" collides with SDK "${globalBlockTypes.get(blk.type)}"`);
        } else {
          globalBlockTypes.set(blk.type, manifest.id);
        }
      }
    } catch (err) {
      errors.push(`[${folder}] Failed to validate blocks/blocks.json: ${err.message}`);
      continue;
    }

    // 2. Re-verify manifest payload SHA-256
    const payloadMap = new Map();
    for (const rel of manifest.files) {
      const absFile = assertNoSymlinkEscape(sdkDir, rel, 'files[]');
      payloadMap.set(rel, fs.readFileSync(absFile));
    }
    const actualPayloadSha = computePayloadSha256(payloadMap);
    if (manifest.sha256 !== actualPayloadSha) {
      errors.push(
        `[${folder}] sdk.manifest.json sha256 mismatch: manifest=${manifest.sha256}, actual=${actualPayloadSha}`
      );
    }

    // 3. Re-verify registry entry & ZIP package integrity
    const regPkg = pkgById.get(manifest.id);
    if (!regPkg) {
      errors.push(`[${folder}] Missing entry "${manifest.id}" in registry.json`);
      continue;
    }

    const zipName = `${manifest.id}-${manifest.version}.zip`;
    expectedZipNames.add(zipName);
    const zipPath = path.join(PACKAGES_DIR, zipName);
    if (!fs.existsSync(zipPath) || fs.lstatSync(zipPath).isSymbolicLink()) {
      errors.push(`[${folder}] Missing or symlinked package archive packages/${zipName}`);
      continue;
    }

    const zipDiskBuf = fs.readFileSync(zipPath);
    const actualZipSha = sha256Hex(zipDiskBuf);

    if (regPkg.sha256 !== actualZipSha) {
      errors.push(
        `[${folder}] ZIP sha256 mismatch: registry=${regPkg.sha256}, packages/${zipName}=${actualZipSha}`
      );
    }
    if (regPkg.sizeBytes !== zipDiskBuf.length) {
      errors.push(
        `[${folder}] ZIP sizeBytes mismatch: registry=${regPkg.sizeBytes}, actual=${zipDiskBuf.length}`
      );
    }
    if (regPkg.manifestPayloadSha256 !== actualPayloadSha) {
      errors.push(`[${folder}] registry manifestPayloadSha256 mismatch`);
    }
    if (regPkg.blockPrefix !== `${manifest.id}.`) {
      errors.push(`[${folder}] registry blockPrefix mismatch: expected "${manifest.id}.", got "${regPkg.blockPrefix}"`);
    }
    if (regPkg.blockCount !== blocksSpec.blocks.length) {
      errors.push(`[${folder}] registry blockCount mismatch: expected ${blocksSpec.blocks.length}, got ${regPkg.blockCount}`);
    }

    const expectedUrl = `https://raw.githubusercontent.com/hiJiwho/Codock-lang-sdk/main/packages/${zipName}`;
    if (regPkg.url !== expectedUrl) {
      errors.push(`[${folder}] Invalid package URL "${regPkg.url}" (expected "${expectedUrl}")`);
    }
    for (const forbiddenKey of FORBIDDEN_MANIFEST_SELF_CLAIM_KEYS) {
      if (Object.prototype.hasOwnProperty.call(manifest, forbiddenKey)) {
        errors.push(`[${folder}] E_VERIFIED_SPOOFING: manifest must not declare "${forbiddenKey}"`);
      }
    }
    const expectedTrust = evaluateRegistryTrust(manifest);
    if (regPkg.verified !== expectedTrust.verified) {
      errors.push(
        `[${folder}] verified flag mismatch with registry policy: expected ${expectedTrust.verified}, got ${regPkg.verified}`
      );
    }
    if (regPkg.badge !== expectedTrust.badge) {
      errors.push(`[${folder}] badge mismatch with registry policy: expected "${expectedTrust.badge}", got "${regPkg.badge}"`);
    }

    // 4. Re-verify deterministic ZIP reproducibility & extractable contents
    const expectedEntries = new Map(payloadMap);
    expectedEntries.set('sdk.manifest.json', fs.readFileSync(manifestPath));
    const rebuiltZip = createDeterministicZip(expectedEntries);
    if (sha256Hex(rebuiltZip) !== actualZipSha) {
      errors.push(
        `[${folder}] Deterministic ZIP rebuild mismatch: disk ZIP differs from current sdks/${folder} files`
      );
    }

    try {
      const extracted = verifyAndExtractZip(zipDiskBuf);
      if (extracted.size !== expectedEntries.size) {
        errors.push(`[${folder}] Extracted ZIP entry count mismatch`);
      }
      for (const [k, expectedBuf] of expectedEntries.entries()) {
        const gotBuf = extracted.get(k);
        if (!gotBuf || !gotBuf.equals(expectedBuf)) {
          errors.push(`[${folder}] Extracted ZIP content mismatch for "${k}"`);
        }
      }
    } catch (err) {
      errors.push(`[${folder}] ZIP archive structural/CRC verification failed: ${err.message}`);
    }
  }

  // 5. Reject stale/orphaned ZIP archives in packages/
  if (fs.existsSync(PACKAGES_DIR)) {
    for (const file of fs.readdirSync(PACKAGES_DIR)) {
      if (file.endsWith('.zip') && !expectedZipNames.has(file)) {
        errors.push(`Orphaned ZIP archive in packages/: "${file}"`);
      }
    }
  }

  if (errors.length > 0) {
    failClosed(errors);
  }

  console.log(
    `[VERIFY OK] All ${sdkFolders.length} SDK manifests, <sdk-id>.* blocks (${globalBlockTypes.size} total), deterministic ZIPs, and SHA-256 digests verified.`
  );
}

main();
