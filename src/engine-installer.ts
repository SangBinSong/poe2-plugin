import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { ENGINE_MANIFEST_V0_28_0, EngineManifest } from "./engine-manifest.js";
import { sha256Hex } from "./pob-codec.js";
import { atomicWriteFile, LocalStateStore } from "./state-store.js";
import { EngineActiveFile, Poe2McpError } from "./types.js";

export interface ZipEocd {
  cdOffset: number;
  cdSize: number;
  totalEntries: number;
}

export interface ZipEntry {
  name: string;
  method: number;
  compSize: number;
  uncompSize: number;
  localOffset: number;
  estEnd: number;
}

export interface ByteRange<T = ZipEntry> {
  start: number;
  end: number;
  entries: T[];
}

export interface EngineSelfTestResult {
  passed: boolean;
  missingNodeCount: number;
}

export interface EngineInstallMeta {
  downloadMode: "range" | "full_zip_fallback";
  rangeRequests: number;
  downloadedBytes: number;
  extractedFileCount: number;
}

export interface InstallEngineOptions {
  manifest?: EngineManifest;
  onProgress?: (pct: number, msg: string) => void;
  runSelfTest?: (stagingDir: string) => Promise<EngineSelfTestResult>;
  onResultMeta?: (meta: EngineInstallMeta) => void;
}

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const EOCD_MIN_SIZE = 22;
const EOCD_MAX_COMMENT = 65535;
const LOCAL_HEADER_FIXED_SIZE = 30;
const LOCAL_HEADER_CUSHION = 512;

const ALLOWED_EXACT_NAMES = new Set([
  "lua51.dll",
  "lua-utf8.dll",
  "z.dll",
  "zlib1.dll",
  "manifest.xml",
  "license.md",
  "help.txt"
]);

export function findZipEocd(tailBuffer: Buffer): ZipEocd {
  const minPos = Math.max(0, tailBuffer.length - EOCD_MIN_SIZE - EOCD_MAX_COMMENT);
  for (let pos = tailBuffer.length - EOCD_MIN_SIZE; pos >= minPos; pos--) {
    if (tailBuffer.readUInt32LE(pos) !== EOCD_SIGNATURE) {
      continue;
    }
    const commentLen = tailBuffer.readUInt16LE(pos + 20);
    if (pos + EOCD_MIN_SIZE + commentLen === tailBuffer.length) {
      return {
        totalEntries: tailBuffer.readUInt16LE(pos + 10),
        cdSize: tailBuffer.readUInt32LE(pos + 12),
        cdOffset: tailBuffer.readUInt32LE(pos + 16)
      };
    }
  }
  throw new Poe2McpError({
    errorCode: "ERR_NETWORK_FAILED",
    message: "ZIP End of Central Directory record not found.",
    retryable: true
  });
}

export function parseZipCentralDirectory(cdBuffer: Buffer): ZipEntry[] {
  const entries: ZipEntry[] = [];
  let pos = 0;

  while (pos + 46 <= cdBuffer.length) {
    const sig = cdBuffer.readUInt32LE(pos);
    if (sig !== CD_SIGNATURE) {
      throw new Poe2McpError({
        errorCode: "ERR_NETWORK_FAILED",
        message: "Invalid ZIP Central Directory signature.",
        retryable: true
      });
    }

    const method = cdBuffer.readUInt16LE(pos + 10);
    const compSize = cdBuffer.readUInt32LE(pos + 20);
    const uncompSize = cdBuffer.readUInt32LE(pos + 24);
    const nameLen = cdBuffer.readUInt16LE(pos + 28);
    const extraLen = cdBuffer.readUInt16LE(pos + 30);
    const commentLen = cdBuffer.readUInt16LE(pos + 32);
    const localOffset = cdBuffer.readUInt32LE(pos + 42);

    const recordEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdBuffer.length) {
      throw new Poe2McpError({
        errorCode: "ERR_NETWORK_FAILED",
        message: "Truncated ZIP Central Directory entry.",
        retryable: true
      });
    }

    const name = cdBuffer.toString("utf8", pos + 46, pos + 46 + nameLen);
    const estEnd = localOffset + LOCAL_HEADER_FIXED_SIZE + nameLen + extraLen + compSize + LOCAL_HEADER_CUSHION;

    entries.push({
      name,
      method,
      compSize,
      uncompSize,
      localOffset,
      estEnd
    });

    pos = recordEnd;
  }

  return entries;
}

export function coalesceRanges<T extends Pick<ZipEntry, "localOffset" | "estEnd">>(
  entries: T[],
  zipSize: number,
  maxGapBytes = 65536
): ByteRange<T>[] {
  if (entries.length === 0 || zipSize <= 0) {
    return [];
  }

  const sorted = [...entries].sort((a, b) => a.localOffset - b.localOffset);
  const ranges: ByteRange<T>[] = [];

  for (const entry of sorted) {
    const start = Math.max(0, entry.localOffset);
    const end = Math.min(zipSize - 1, Math.max(start, entry.estEnd - 1));
    const last = ranges[ranges.length - 1];

    if (last && start <= last.end + 1 + maxGapBytes) {
      last.end = Math.max(last.end, end);
      last.entries.push(entry);
    } else {
      ranges.push({ start, end, entries: [entry] });
    }
  }

  return ranges;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/\\/g, "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

export function selectSubsetEntries(entries: ZipEntry[], excludeGlobs: string[]): ZipEntry[] {
  const excludeMatchers = excludeGlobs.map(globToRegExp);

  return entries.filter((entry) => {
    const normalized = entry.name.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!normalized || normalized.endsWith("/")) {
      return false;
    }
    if (excludeMatchers.some((re) => re.test(normalized))) {
      return false;
    }
    const lower = normalized.toLowerCase();
    return lower.endsWith(".lua") || ALLOWED_EXACT_NAMES.has(lower);
  });
}

export function sanitizeZipEntryPath(baseDir: string, entryName: string): string {
  if (
    !entryName ||
    entryName.includes("\0") ||
    entryName.startsWith("/") ||
    entryName.startsWith("\\") ||
    /^[a-zA-Z]:/.test(entryName)
  ) {
    throw new Poe2McpError({
      errorCode: "ERR_ZIP_SLIP",
      message: "Unsafe ZIP entry path rejected.",
      retryable: false
    });
  }

  const normalized = entryName.replace(/\\/g, "/");
  if (normalized.split("/").some((segment) => segment === "..")) {
    throw new Poe2McpError({
      errorCode: "ERR_ZIP_SLIP",
      message: "Unsafe ZIP entry path rejected.",
      retryable: false
    });
  }

  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, normalized);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Poe2McpError({
      errorCode: "ERR_ZIP_SLIP",
      message: "Unsafe ZIP entry path rejected.",
      retryable: false
    });
  }

  return resolvedTarget;
}

export function cleanupStaleStaging(engineDir: string): string[] {
  if (!fs.existsSync(engineDir)) {
    return [];
  }
  const removed: string[] = [];
  for (const entry of fs.readdirSync(engineDir, { withFileTypes: true })) {
    if (entry.isDirectory() && (entry.name.endsWith(".staging") || entry.name.includes(".backup."))) {
      const fullPath = path.join(engineDir, entry.name);
      fs.rmSync(fullPath, { recursive: true, force: true });
      removed.push(fullPath);
    }
  }
  return removed;
}

async function fetchBuffer(url: string, headers?: Record<string, string>): Promise<{ status: number; headers: Headers; body: Buffer }> {
  let response: Response;
  try {
    response = await fetch(url, { headers });
  } catch (err) {
    throw new Poe2McpError({
      errorCode: "ERR_NETWORK_FAILED",
      message: `Network request failed: ${err instanceof Error ? err.message : String(err)}`,
      retryable: true
    });
  }

  if (response.status !== 200 && response.status !== 206) {
    throw new Poe2McpError({
      errorCode: "ERR_NETWORK_FAILED",
      message: `HTTP ${response.status} while fetching engine asset.`,
      retryable: response.status >= 500
    });
  }

  const arrayBuf = await response.arrayBuffer();
  return {
    status: response.status,
    headers: response.headers,
    body: Buffer.from(arrayBuf)
  };
}

const RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 800];

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(src: string, dst: string): Promise<void> {
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < RENAME_RETRY_DELAYS_MS.length) {
        await sleep(RENAME_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw err;
    }
  }
}

async function probeZipSize(url: string): Promise<{ zipSize: number; fullZipBuffer?: Buffer; rangeRequestCount: number }> {
  try {
    const headRes = await fetch(url, { method: "HEAD" });
    if (headRes.ok) {
      const lenHeader = headRes.headers.get("content-length");
      const parsed = lenHeader ? Number.parseInt(lenHeader, 10) : NaN;
      if (Number.isFinite(parsed) && parsed > 0) {
        return { zipSize: parsed, rangeRequestCount: 0 };
      }
    }
  } catch {
    // Fall back to GET Range probe below
  }

  const probe = await fetchBuffer(url, { Range: "bytes=0-0" });
  if (probe.status === 200) {
    return { zipSize: probe.body.length, fullZipBuffer: probe.body, rangeRequestCount: 0 };
  }

  const contentRange = probe.headers.get("content-range") ?? "";
  const match = /\/(\d+)$/.exec(contentRange);
  if (match) {
    const total = Number.parseInt(match[1], 10);
    if (Number.isFinite(total) && total > 0) {
      return { zipSize: total, rangeRequestCount: 1 };
    }
  }

  throw new Poe2McpError({
    errorCode: "ERR_NETWORK_FAILED",
    message: "Unable to determine remote ZIP size.",
    retryable: true
  });
}

function decompressEntryData(entry: ZipEntry, compressedData: Buffer): Buffer {
  if (entry.method === 0) {
    return compressedData;
  }
  if (entry.method === 8) {
    return zlib.inflateRawSync(compressedData);
  }
  throw new Poe2McpError({
    errorCode: "ERR_NETWORK_FAILED",
    message: `Unsupported ZIP compression method ${entry.method} for ${entry.name}.`,
    retryable: false
  });
}

function writeStagedFile(stagingDir: string, relativePath: string, data: Buffer, hashes: Map<string, string>): void {
  const targetPath = sanitizeZipEntryPath(stagingDir, relativePath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, data);
  const normalizedKey = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  hashes.set(normalizedKey, sha256Hex(data));
}

function extractEntryFromSlice(
  entry: ZipEntry,
  sliceBuffer: Buffer,
  sliceStartOffset: number,
  stagingDir: string,
  hashes: Map<string, string>
): boolean {
  const localPos = entry.localOffset - sliceStartOffset;
  if (localPos < 0 || localPos + LOCAL_HEADER_FIXED_SIZE > sliceBuffer.length) {
    return false;
  }
  if (sliceBuffer.readUInt32LE(localPos) !== LOCAL_HEADER_SIGNATURE) {
    throw new Poe2McpError({
      errorCode: "ERR_NETWORK_FAILED",
      message: `Invalid local file header signature for ${entry.name}.`,
      retryable: true
    });
  }

  const localNameLen = sliceBuffer.readUInt16LE(localPos + 26);
  const localExtraLen = sliceBuffer.readUInt16LE(localPos + 28);
  const dataStart = localPos + LOCAL_HEADER_FIXED_SIZE + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compSize;

  if (dataEnd > sliceBuffer.length) {
    return false;
  }

  const compressedData = sliceBuffer.subarray(dataStart, dataEnd);
  const uncompressed = decompressEntryData(entry, compressedData);
  writeStagedFile(stagingDir, entry.name, uncompressed, hashes);
  return true;
}

function extractAllFromFullZip(
  fullZipBuf: Buffer,
  manifest: EngineManifest,
  stagingDir: string,
  hashes: Map<string, string>
): void {
  const actualSha = sha256Hex(fullZipBuf);
  if (actualSha !== manifest.portableZipSha256.toLowerCase()) {
    throw new Poe2McpError({
      errorCode: "ERR_ENGINE_HASH_MISMATCH",
      message: `Portable ZIP SHA-256 mismatch: expected ${manifest.portableZipSha256}, got ${actualSha}.`,
      retryable: true
    });
  }

  const tailStart = Math.max(0, fullZipBuf.length - EOCD_MIN_SIZE - EOCD_MAX_COMMENT);
  const eocd = findZipEocd(fullZipBuf.subarray(tailStart));
  const cdBuf = fullZipBuf.subarray(eocd.cdOffset, eocd.cdOffset + eocd.cdSize);
  const allEntries = parseZipCentralDirectory(cdBuf);
  const selected = selectSubsetEntries(allEntries, manifest.excludeGlobs);

  for (const entry of selected) {
    const ok = extractEntryFromSlice(entry, fullZipBuf, 0, stagingDir, hashes);
    if (!ok) {
      throw new Poe2McpError({
        errorCode: "ERR_NETWORK_FAILED",
        message: `Entry ${entry.name} extends beyond ZIP bounds.`,
        retryable: true
      });
    }
  }
}

export async function installEngine(store: LocalStateStore, options?: InstallEngineOptions): Promise<EngineActiveFile> {
  return store.withEngineLock(async () => {
    const manifest = options?.manifest ?? ENGINE_MANIFEST_V0_28_0;
    const report = options?.onProgress ?? (() => undefined);

    fs.mkdirSync(store.engineDir, { recursive: true });
    cleanupStaleStaging(store.engineDir);

    const stagingDir = path.join(store.engineDir, `${manifest.version}.staging`);
    fs.mkdirSync(stagingDir, { recursive: true });

    const fileHashes = new Map<string, string>();
    let downloadMode: "range" | "full_zip_fallback" = "range";
    let rangeRequests = 0;
    let downloadedBytes = 0;

    try {
      report(5, "Probing PoB2 portable ZIP metadata");
      const probed = await probeZipSize(manifest.portableZipUrl);
      rangeRequests += probed.rangeRequestCount;
      let fullZipFallback: Buffer | undefined = probed.fullZipBuffer;
      if (fullZipFallback) {
        downloadMode = "full_zip_fallback";
        downloadedBytes += fullZipFallback.length;
      }

      if (!fullZipFallback) {
        const tailStart = Math.max(0, probed.zipSize - EOCD_MIN_SIZE - EOCD_MAX_COMMENT);
        const tailRes = await fetchBuffer(manifest.portableZipUrl, {
          Range: `bytes=${tailStart}-${probed.zipSize - 1}`
        });

        if (tailRes.status === 200) {
          fullZipFallback = tailRes.body;
          downloadMode = "full_zip_fallback";
          downloadedBytes += tailRes.body.length;
        } else {
          rangeRequests += 1;
          downloadedBytes += tailRes.body.length;
          report(15, "Parsing ZIP Central Directory");
          const eocd = findZipEocd(tailRes.body);
          let cdBuf: Buffer;

          if (eocd.cdOffset >= tailStart && eocd.cdOffset + eocd.cdSize <= tailStart + tailRes.body.length) {
            const relStart = eocd.cdOffset - tailStart;
            cdBuf = tailRes.body.subarray(relStart, relStart + eocd.cdSize);
          } else {
            const cdRes = await fetchBuffer(manifest.portableZipUrl, {
              Range: `bytes=${eocd.cdOffset}-${eocd.cdOffset + eocd.cdSize - 1}`
            });
            if (cdRes.status === 200) {
              fullZipFallback = cdRes.body;
              downloadMode = "full_zip_fallback";
              downloadedBytes += cdRes.body.length;
              cdBuf = Buffer.alloc(0);
            } else {
              rangeRequests += 1;
              downloadedBytes += cdRes.body.length;
              cdBuf = cdRes.body;
            }
          }

          if (!fullZipFallback) {
            const allEntries = parseZipCentralDirectory(cdBuf);
            const selected = selectSubsetEntries(allEntries, manifest.excludeGlobs);
            const ranges = coalesceRanges(selected, probed.zipSize);

            report(25, `Downloading ${selected.length} subset entries in ${ranges.length} range requests`);
            for (let i = 0; i < ranges.length; i++) {
              const range = ranges[i];
              const rangeRes = await fetchBuffer(manifest.portableZipUrl, {
                Range: `bytes=${range.start}-${range.end}`
              });
              if (rangeRes.status === 200) {
                fullZipFallback = rangeRes.body;
                downloadMode = "full_zip_fallback";
                downloadedBytes += rangeRes.body.length;
                break;
              }
              rangeRequests += 1;
              downloadedBytes += rangeRes.body.length;

              for (const entry of range.entries) {
                const extracted = extractEntryFromSlice(entry, rangeRes.body, range.start, stagingDir, fileHashes);
                if (!extracted) {
                  const exactEnd = Math.min(probed.zipSize - 1, entry.localOffset + LOCAL_HEADER_FIXED_SIZE + 1024 + entry.compSize);
                  const exactRes = await fetchBuffer(manifest.portableZipUrl, {
                    Range: `bytes=${entry.localOffset}-${exactEnd}`
                  });
                  if (exactRes.status === 200) {
                    fullZipFallback = exactRes.body;
                    downloadMode = "full_zip_fallback";
                    downloadedBytes += exactRes.body.length;
                    break;
                  }
                  rangeRequests += 1;
                  downloadedBytes += exactRes.body.length;
                  if (!extractEntryFromSlice(entry, exactRes.body, entry.localOffset, stagingDir, fileHashes)) {
                    throw new Poe2McpError({
                      errorCode: "ERR_NETWORK_FAILED",
                      message: `Failed to extract ZIP entry ${entry.name} from range response.`,
                      retryable: true
                    });
                  }
                }
              }
              if (fullZipFallback) {
                break;
              }

              const pct = 25 + Math.round(((i + 1) / Math.max(1, ranges.length)) * 45);
              report(pct, `Extracted range chunk ${i + 1}/${ranges.length}`);
            }
          }
        }
      }

      if (fullZipFallback) {
        report(50, "Verifying full ZIP SHA-256 and extracting subset");
        fileHashes.clear();
        extractAllFromFullZip(fullZipFallback, manifest, stagingDir, fileHashes);
      }

      report(75, "Downloading pinned raw Lua wrapper files");
      for (const rawFile of manifest.separateRawFiles) {
        const res = await fetchBuffer(rawFile.url);
        downloadedBytes += res.body.length;
        const actualSha = sha256Hex(res.body);
        if (actualSha !== rawFile.sha256.toLowerCase()) {
          throw new Poe2McpError({
            errorCode: "ERR_ENGINE_HASH_MISMATCH",
            message: `Pinned file ${rawFile.relativePath} SHA-256 mismatch: expected ${rawFile.sha256}, got ${actualSha}.`,
            retryable: true
          });
        }
        writeStagedFile(stagingDir, rawFile.relativePath, res.body, fileHashes);
      }

      report(85, "Running engine self-test");
      const selfTest: EngineSelfTestResult = options?.runSelfTest
        ? await options.runSelfTest(stagingDir)
        : {
            passed:
              fileHashes.size > manifest.separateRawFiles.length &&
              manifest.separateRawFiles.every((f) => fs.existsSync(sanitizeZipEntryPath(stagingDir, f.relativePath))),
            missingNodeCount: manifest.knownMissingNodeIds.length
          };

      if (!selfTest.passed) {
        throw new Poe2McpError({
          errorCode: "ERR_ENGINE_SELFTEST_FAILED",
          message: "Staged PoB2 engine self-test failed.",
          retryable: false
        });
      }

      report(95, "Activating staged engine");
      const sortedManifestInput = [...fileHashes.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}:${v}\n`)
        .join("");
      const subsetSha256 = sha256Hex(sortedManifestInput);

      const finalDir = path.join(store.engineDir, manifest.version);
      const nowIso = new Date().toISOString();
      const activeFile: EngineActiveFile = {
        schemaVersion: 1,
        version: manifest.version,
        installedAt: nowIso,
        subsetSha256,
        lastSelfTest: {
          passed: selfTest.passed,
          ranAt: nowIso,
          missingNodeCount: selfTest.missingNodeCount
        }
      };

      await store.withStateLock(async () => {
        let backupDir: string | null = null;
        try {
          if (fs.existsSync(finalDir)) {
            backupDir = `${finalDir}.backup.${process.pid}.${Date.now()}`;
            await renameWithRetry(finalDir, backupDir);
          }
          await renameWithRetry(stagingDir, finalDir);
          await atomicWriteFile(path.join(store.engineDir, "active.json"), JSON.stringify(activeFile, null, 2));
        } catch (swapErr) {
          if (backupDir && fs.existsSync(backupDir)) {
            if (fs.existsSync(finalDir)) {
              try {
                fs.rmSync(finalDir, { recursive: true, force: true });
              } catch {
                // ignore cleanup failure before restore
              }
            }
            try {
              await renameWithRetry(backupDir, finalDir);
            } catch {
              // ignore restore failure; rethrow original error
            }
          }
          throw swapErr;
        }
        if (backupDir && fs.existsSync(backupDir)) {
          try {
            fs.rmSync(backupDir, { recursive: true, force: true });
          } catch {
            // defer deletion to next startup cleanup if files are locked
          }
        }
      });

      options?.onResultMeta?.({
        downloadMode,
        rangeRequests,
        downloadedBytes,
        extractedFileCount: fileHashes.size
      });
      report(100, "PoB2 engine installation complete");
      return activeFile;
    } catch (err) {
      if (fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
      if (err instanceof Poe2McpError) {
        throw err;
      }
      throw new Poe2McpError({
        errorCode: "ERR_NETWORK_FAILED",
        message: err instanceof Error ? err.message : "Engine installation failed.",
        retryable: true
      });
    }
  });
}
