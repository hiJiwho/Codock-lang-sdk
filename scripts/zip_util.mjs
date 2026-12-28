import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// Precompute CRC-32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

export const ZIP_LIMITS = Object.freeze({
  maxEntries: 256,
  maxSingleFileBytes: 10 * 1024 * 1024, // 10 MiB
  maxTotalUncompressedBytes: 32 * 1024 * 1024, // 32 MiB
  maxArchiveBytes: 16 * 1024 * 1024, // 16 MiB
  maxCompressionRatio: 100, // Reject >100x ratio for files > 1024B
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Recursively reject prototype-pollution keys and excessive JSON nesting depth.
 */
export function assertNoDangerousKeys(value, label = 'JSON', maxDepth = 16, depth = 0) {
  if (depth > maxDepth) {
    throw new Error(`${label}: exceeds maximum JSON nesting depth (${maxDepth})`);
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoDangerousKeys(value[i], `${label}[${i}]`, maxDepth, depth + 1);
    }
    return;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`${label}: forbidden key "${key}" (prototype pollution guard)`);
    }
    assertNoDangerousKeys(value[key], `${label}.${key}`, maxDepth, depth + 1);
  }
}

/**
 * Parse JSON safely with prototype-pollution and nesting-depth checks.
 */
export function parseSafeJson(rawText, label = 'JSON', maxDepth = 16) {
  const parsed = JSON.parse(rawText);
  assertNoDangerousKeys(parsed, label, maxDepth);
  return parsed;
}

/**
 * Validate a relative POSIX path inside an SDK directory or ZIP archive.
 * Rejects absolute paths, Windows backslashes/drive colons, traversal (`..`),
 * empty segments, control chars, or trailing slashes.
 */
export function assertSafeRelativePath(relPath, label = 'path') {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > 240) {
    throw new Error(`Invalid ${label}: must be a non-empty string <= 240 chars`);
  }
  if (relPath.startsWith('/') || relPath.endsWith('/') || relPath.includes('\\') || relPath.includes(':')) {
    throw new Error(`Unsafe ${label} "${relPath}": must be a normalized relative POSIX file path`);
  }
  if (/[\x00-\x1f\x7f]/.test(relPath)) {
    throw new Error(`Unsafe ${label} "${relPath}": contains control characters`);
  }
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Unsafe ${label} "${relPath}": path traversal or empty segment prohibited`);
    }
  }
}

/**
 * Verify that every path segment from baseDir to relPath is free of symlinks
 * and that the resolved real path stays strictly inside realpath(baseDir).
 */
export function assertNoSymlinkEscape(baseDir, relPath, label = 'path') {
  assertSafeRelativePath(relPath, label);
  const realBase = fs.realpathSync(baseDir);
  const segments = relPath.split('/');
  let cur = baseDir;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]);
    if (!fs.existsSync(cur)) {
      throw new Error(`Listed ${label} does not exist: "${relPath}"`);
    }
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Unsafe ${label} "${relPath}": symbolic link prohibited at "${segments.slice(0, i + 1).join('/')}"`);
    }
    const isLeaf = i === segments.length - 1;
    if (isLeaf && !st.isFile()) {
      throw new Error(`Listed ${label} "${relPath}" must be a regular file`);
    }
    if (!isLeaf && !st.isDirectory()) {
      throw new Error(`Invalid ${label} "${relPath}": intermediate segment is not a directory`);
    }
  }
  const realLeaf = fs.realpathSync(cur);
  const prefix = realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`;
  if (!realLeaf.startsWith(prefix)) {
    throw new Error(`Unsafe ${label} "${relPath}": resolves outside SDK root`);
  }
  return cur;
}

/**
 * Compute deterministic SHA-256 of the SDK payload (`files` array, excluding `sdk.manifest.json`).
 * Avoids circular hash reference with `sdk.manifest.json` while binding every file path & byte content.
 *
 * Canonical form:
 *   codock-lang-sdk-payload-v1\n
 *   <posix-path>\0<sha256-of-file-bytes>\0<byte-length>\n  (sorted by UTF-8 byte order of posix-path)
 */
export function computePayloadSha256(fileMap) {
  const names = Array.from(fileMap.keys()).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const hash = crypto.createHash('sha256');
  hash.update('codock-lang-sdk-payload-v1\n', 'utf8');
  for (const relPath of names) {
    assertSafeRelativePath(relPath, 'payload file');
    if (relPath === 'sdk.manifest.json') {
      throw new Error('sdk.manifest.json must not be included in manifest.files (prevents circular sha256)');
    }
    const data = fileMap.get(relPath);
    const fileHash = sha256Hex(data);
    hash.update(`${relPath}\0${fileHash}\0${data.length}\n`, 'utf8');
  }
  return hash.digest('hex');
}

// Fixed DOS timestamp: 1980-01-01 00:00:00 for 100% deterministic ZIP output across OS/timezones.
const DOS_TIME_FIXED = 0x0000;
const DOS_DATE_FIXED = 0x0021;
const UTF8_FLAG = 0x0800;

/**
 * Inspect a ZIP extra field buffer TLV chain and reject ZIP64 header tag 0x0001.
 */
function assertNoZip64ExtraField(extraBuf, contextLabel) {
  let pos = 0;
  while (pos + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(pos);
    const dataSize = extraBuf.readUInt16LE(pos + 2);
    if (headerId === 0x0001) {
      throw new Error(`ZIP64 extra field (0x0001) detected in ${contextLabel}`);
    }
    pos += 4 + dataSize;
  }
}

/**
 * Build a deterministic, standard 32-bit (strictly non-ZIP64) ZIP buffer.
 * @param {Map<string, Buffer>} entriesMap - Map of relative POSIX path -> file Buffer
 * @param {Partial<typeof ZIP_LIMITS>} [opts]
 * @returns {Buffer}
 */
export function createDeterministicZip(entriesMap, opts = {}) {
  const limits = { ...ZIP_LIMITS, ...opts };
  const sortedNames = Array.from(entriesMap.keys()).sort((a, b) =>
    Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
  );

  if (sortedNames.length === 0) {
    throw new Error('Cannot create an empty SDK ZIP package');
  }
  if (sortedNames.length > limits.maxEntries || sortedNames.length >= 0xffff) {
    throw new Error(`Too many ZIP entries (${sortedNames.length} > ${limits.maxEntries})`);
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let totalUncompressed = 0;

  for (const name of sortedNames) {
    assertSafeRelativePath(name, 'ZIP entry');
    const rawData = entriesMap.get(name);
    if (!Buffer.isBuffer(rawData)) {
      throw new Error(`ZIP entry "${name}" content must be a Buffer`);
    }
    if (rawData.length > limits.maxSingleFileBytes || rawData.length >= 0xffffffff) {
      throw new Error(`ZIP entry "${name}" exceeds single-file limit (${rawData.length} > ${limits.maxSingleFileBytes})`);
    }
    totalUncompressed += rawData.length;
    if (totalUncompressed > limits.maxTotalUncompressedBytes) {
      throw new Error(`Total uncompressed size exceeds limit (${totalUncompressed} > ${limits.maxTotalUncompressedBytes})`);
    }

    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(rawData);
    let method = 0;
    let compData = rawData;

    if (rawData.length > 0) {
      const deflated = zlib.deflateRawSync(rawData, { level: 9 });
      if (deflated.length < rawData.length) {
        method = 8;
        compData = deflated;
      }
    }

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(DOS_TIME_FIXED, 10);
    localHeader.writeUInt16LE(DOS_DATE_FIXED, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compData.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len = 0 (strictly non-ZIP64)
    nameBuf.copy(localHeader, 30);

    const localOffset = offset;
    localParts.push(localHeader, compData);
    offset += localHeader.length + compData.length;

    if (offset >= 0xffffffff) {
      throw new Error('Archive size exceeds non-ZIP64 4GiB boundary');
    }

    const unixMode = name.endsWith('.sh') ? 0o100755 : 0o100644;
    const extAttr = (unixMode << 16) >>> 0;

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4); // Unix + 2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(DOS_TIME_FIXED, 12);
    centralHeader.writeUInt16LE(DOS_DATE_FIXED, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compData.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len = 0
    centralHeader.writeUInt16LE(0, 32); // comment len = 0
    centralHeader.writeUInt16LE(0, 34); // disk start = 0
    centralHeader.writeUInt16LE(0, 36); // internal attr = 0
    centralHeader.writeUInt32LE(extAttr, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    nameBuf.copy(centralHeader, 46);

    centralParts.push(centralHeader);
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const centralDirOffset = offset;

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sortedNames.length, 8);
  eocd.writeUInt16LE(sortedNames.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(centralDirOffset, 16);
  eocd.writeUInt16LE(0, 20);

  const out = Buffer.concat([...localParts, centralDirBuf, eocd]);
  if (out.length > limits.maxArchiveBytes) {
    throw new Error(`ZIP archive exceeds maximum size (${out.length} > ${limits.maxArchiveBytes})`);
  }
  return out;
}

/**
 * Parse and strictly verify a non-ZIP64 archive buffer, returning extracted entries.
 * Enforces ZIP bomb / size / ratio limits, absence of ZIP64 markers, safe relative paths,
 * bounded decompression, and CRC-32 integrity.
 * @param {Buffer} zipBuf
 * @param {Partial<typeof ZIP_LIMITS>} [opts]
 * @returns {Map<string, Buffer>}
 */
export function verifyAndExtractZip(zipBuf, opts = {}) {
  const limits = { ...ZIP_LIMITS, ...opts };

  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error('Invalid ZIP buffer: too short');
  }
  if (zipBuf.length > limits.maxArchiveBytes) {
    throw new Error(`ZIP archive exceeds maximum size limit (${zipBuf.length} > ${limits.maxArchiveBytes})`);
  }

  // Reject ZIP64 End of Central Directory signatures anywhere at tail
  const eocdOffset = zipBuf.length - 22;
  if (zipBuf.readUInt32LE(eocdOffset) !== 0x06054b50) {
    throw new Error('Invalid ZIP: EOCD signature not found (or trailing comment present)');
  }
  if (eocdOffset >= 20 && zipBuf.readUInt32LE(eocdOffset - 20) === 0x07064b50) {
    throw new Error('ZIP64 archives are prohibited by Codock SDK policy');
  }

  const diskNum = zipBuf.readUInt16LE(eocdOffset + 4);
  const cdDisk = zipBuf.readUInt16LE(eocdOffset + 6);
  const diskEntries = zipBuf.readUInt16LE(eocdOffset + 8);
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const commentLenEocd = zipBuf.readUInt16LE(eocdOffset + 20);

  if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== totalEntries || commentLenEocd !== 0) {
    throw new Error('Multi-disk ZIP archives or EOCD comments are prohibited');
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 sentinel values prohibited');
  }
  if (totalEntries > limits.maxEntries) {
    throw new Error(`ZIP entry count exceeds limit (${totalEntries} > ${limits.maxEntries})`);
  }
  if (cdOffset + cdSize !== eocdOffset) {
    throw new Error('ZIP central directory bounds mismatch');
  }

  const extracted = new Map();
  let ptr = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (ptr + 46 > eocdOffset || zipBuf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error(`Corrupt Central Directory entry #${i}`);
    }
    const flags = zipBuf.readUInt16LE(ptr + 8);
    const method = zipBuf.readUInt16LE(ptr + 10);
    const expectedCrc = zipBuf.readUInt32LE(ptr + 16);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localOffset = zipBuf.readUInt32LE(ptr + 42);

    if ((flags & 0x0001) !== 0) {
      throw new Error(`Encrypted ZIP entry #${i} is prohibited`);
    }
    if ((flags & 0x0008) !== 0) {
      throw new Error(`Streaming data descriptor in ZIP entry #${i} is prohibited`);
    }
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error(`ZIP64 field detected in entry #${i}`);
    }
    if (ptr + 46 + nameLen + extraLen + commentLen > eocdOffset) {
      throw new Error(`Central Directory entry #${i} extends past EOCD`);
    }

    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    assertSafeRelativePath(name, 'ZIP entry');
    if (extracted.has(name)) {
      throw new Error(`Duplicate ZIP entry "${name}"`);
    }

    // ZIP bomb & size guards before decompression
    if (uncompSize > limits.maxSingleFileBytes) {
      throw new Error(`ZIP bomb guard: "${name}" uncompressed size ${uncompSize} exceeds ${limits.maxSingleFileBytes}`);
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > limits.maxTotalUncompressedBytes) {
      throw new Error(`ZIP bomb guard: total uncompressed size ${totalUncompressed} exceeds ${limits.maxTotalUncompressedBytes}`);
    }
    if (uncompSize > 1024 && (compSize === 0 || uncompSize / compSize > limits.maxCompressionRatio)) {
      throw new Error(`ZIP bomb guard: "${name}" compression ratio exceeds ${limits.maxCompressionRatio}x`);
    }

    if (extraLen > 0) {
      const extra = zipBuf.subarray(ptr + 46 + nameLen, ptr + 46 + nameLen + extraLen);
      assertNoZip64ExtraField(extra, `central header "${name}"`);
    }

    // Verify Local File Header
    if (localOffset + 30 > cdOffset || zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid local header for "${name}"`);
    }
    const lFlags = zipBuf.readUInt16LE(localOffset + 6);
    if ((lFlags & 0x0009) !== 0) {
      throw new Error(`Unsupported local header flags in "${name}"`);
    }
    const lNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart > cdOffset || dataStart + compSize > cdOffset) {
      throw new Error(`ZIP entry "${name}" compressed payload out of bounds`);
    }

    const lName = zipBuf.subarray(localOffset + 30, localOffset + 30 + lNameLen).toString('utf8');
    if (lName !== name) {
      throw new Error(`Local/Central filename mismatch: "${lName}" vs "${name}"`);
    }
    if (lExtraLen > 0) {
      const lExtra = zipBuf.subarray(localOffset + 30 + lNameLen, localOffset + 30 + lNameLen + lExtraLen);
      assertNoZip64ExtraField(lExtra, `local header "${name}"`);
    }

    const compSlice = zipBuf.subarray(dataStart, dataStart + compSize);
    let rawData;
    if (method === 0) {
      rawData = Buffer.from(compSlice);
    } else if (method === 8) {
      const maxOut = Math.min(uncompSize + 1, limits.maxSingleFileBytes);
      try {
        rawData = zlib.inflateRawSync(compSlice, { maxOutputLength: maxOut });
      } catch (err) {
        throw new Error(`ZIP decompression failed (possible ZIP bomb) in "${name}": ${err.message}`);
      }
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} in "${name}"`);
    }

    if (rawData.length !== uncompSize) {
      throw new Error(`Uncompressed size mismatch in "${name}" (declared ${uncompSize}, actual ${rawData.length})`);
    }
    if (crc32(rawData) !== expectedCrc) {
      throw new Error(`CRC-32 mismatch in "${name}"`);
    }

    extracted.set(name, rawData);
    ptr += 46 + nameLen + extraLen + commentLen;
  }

  if (ptr !== eocdOffset) {
    throw new Error('Trailing bytes detected in ZIP Central Directory');
  }

  return extracted;
}
