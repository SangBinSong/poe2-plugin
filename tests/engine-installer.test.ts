import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import {
  cleanupStaleStaging,
  coalesceRanges,
  type EngineInstallMeta,
  findZipEocd,
  installEngine,
  parseZipCentralDirectory,
  selectSubsetEntries
} from "../src/engine-installer.js";
import { EngineManifest } from "../src/engine-manifest.js";
import { sha256Hex } from "../src/pob-codec.js";
import { LocalStateStore } from "../src/state-store.js";
import { EngineActiveFile, Poe2McpError } from "../src/types.js";

interface SyntheticZipInput {
  name: string;
  content: Buffer;
  method: 0 | 8;
}

function buildSyntheticZip(inputs: SyntheticZipInput[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const item of inputs) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const crc = zlib.crc32(item.content) >>> 0;
    const comp = item.method === 8 ? zlib.deflateRawSync(item.content) : item.content;

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(item.method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(comp.length, 18);
    localHeader.writeUInt32LE(item.content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    localParts.push(localHeader, comp);

    const cdHeader = Buffer.alloc(46 + nameBuf.length);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(item.method, 10);
    cdHeader.writeUInt16LE(0, 12);
    cdHeader.writeUInt16LE(0, 14);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(comp.length, 20);
    cdHeader.writeUInt32LE(item.content.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(0, 38);
    cdHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(cdHeader, 46);

    cdParts.push(cdHeader);
    offset += localHeader.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(inputs.length, 8);
  eocd.writeUInt16LE(inputs.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function createTempStore(): { store: LocalStateStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poe2-installer-test-"));
  return { store: new LocalStateStore(dir), dir };
}

interface MockServerHandle {
  baseUrl: string;
  rangeRequests: string[];
  close: () => Promise<void>;
}

async function startMockAssetServer(opts: {
  zipBuffer: Buffer;
  rawFiles: Record<string, Buffer>;
  supportRange: boolean;
}): Promise<MockServerHandle> {
  const rangeRequests: string[] = [];

  const server = http.createServer((req, res) => {
    const reqUrl = req.url ?? "/";
    if (reqUrl === "/portable.zip") {
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "Content-Length": String(opts.zipBuffer.length),
          "Accept-Ranges": opts.supportRange ? "bytes" : "none"
        });
        res.end();
        return;
      }

      const rangeHeader = req.headers.range;
      if (opts.supportRange && rangeHeader) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        if (!match) {
          res.writeHead(416);
          res.end();
          return;
        }
        const start = Number.parseInt(match[1], 10);
        const end = Math.min(opts.zipBuffer.length - 1, Number.parseInt(match[2], 10));
        rangeRequests.push(rangeHeader);
        const slice = opts.zipBuffer.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${opts.zipBuffer.length}`,
          "Content-Length": String(slice.length)
        });
        res.end(slice);
        return;
      }

      res.writeHead(200, { "Content-Length": String(opts.zipBuffer.length) });
      res.end(opts.zipBuffer);
      return;
    }

    const rawBuf = opts.rawFiles[reqUrl];
    if (rawBuf) {
      res.writeHead(200, { "Content-Length": String(rawBuf.length) });
      res.end(rawBuf);
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Unexpected server address");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    rangeRequests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  };
}

function makeTestManifest(baseUrl: string, zipBuf: Buffer, headlessBuf: Buffer, simpleGraphicBuf: Buffer): EngineManifest {
  return {
    version: "v0.28.0-test",
    releaseTagUrl: `${baseUrl}/tag`,
    portableZipUrl: `${baseUrl}/portable.zip`,
    portableZipBytes: zipBuf.length,
    portableZipSha256: sha256Hex(zipBuf),
    excludeGlobs: ["TreeData/0_*"],
    expectedSubsetFileCount: 5,
    expectedSubsetBytes: 0,
    separateRawFiles: [
      {
        relativePath: "HeadlessWrapper.lua",
        url: `${baseUrl}/HeadlessWrapper.lua`,
        bytes: headlessBuf.length,
        sha256: sha256Hex(headlessBuf)
      },
      {
        relativePath: "_SimpleGraphic.def.lua",
        url: `${baseUrl}/_SimpleGraphic.def.lua`,
        bytes: simpleGraphicBuf.length,
        sha256: sha256Hex(simpleGraphicBuf)
      }
    ],
    knownMissingNodeIds: [24665, 63710]
  };
}

test("findZipEocd and parseZipCentralDirectory parse stored and deflated entries", () => {
  const zip = buildSyntheticZip([
    { name: "Modules/Main.lua", content: Buffer.from("print('main')", "utf8"), method: 8 },
    { name: "lua51.dll", content: Buffer.from("MZ_FAKE_DLL", "utf8"), method: 0 }
  ]);

  const eocd = findZipEocd(zip);
  assert.equal(eocd.totalEntries, 2);
  const cdBuf = zip.subarray(eocd.cdOffset, eocd.cdOffset + eocd.cdSize);
  const entries = parseZipCentralDirectory(cdBuf);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.name, "Modules/Main.lua");
  assert.equal(entries[0]?.method, 8);
  assert.equal(entries[1]?.name, "lua51.dll");
  assert.equal(entries[1]?.method, 0);
});

test("coalesceRanges merges nearby ranges, splits distant ones, and clamps to zipSize - 1", () => {
  const ranges = coalesceRanges(
    [
      { localOffset: 100, estEnd: 200 },
      { localOffset: 250, estEnd: 400 },
      { localOffset: 200000, estEnd: 200500 }
    ],
    200300,
    1000
  );

  assert.equal(ranges.length, 2);
  assert.equal(ranges[0]?.start, 100);
  assert.equal(ranges[0]?.end, 399);
  assert.equal(ranges[0]?.entries.length, 2);
  assert.equal(ranges[1]?.start, 200000);
  assert.equal(ranges[1]?.end, 200299);
});

test("selectSubsetEntries includes Lua and required DLL/docs while excluding TreeData/0_* and assets", () => {
  const selected = selectSubsetEntries(
    [
      { name: "Modules/", method: 0, compSize: 0, uncompSize: 0, localOffset: 0, estEnd: 50 },
      { name: "Modules/Main.lua", method: 8, compSize: 10, uncompSize: 20, localOffset: 0, estEnd: 50 },
      { name: "TreeData/0_1/tree.lua", method: 8, compSize: 10, uncompSize: 20, localOffset: 0, estEnd: 50 },
      { name: "TreeData/1_0/tree.lua", method: 8, compSize: 10, uncompSize: 20, localOffset: 0, estEnd: 50 },
      { name: "lua51.dll", method: 0, compSize: 10, uncompSize: 10, localOffset: 0, estEnd: 50 },
      { name: "LICENSE.md", method: 0, compSize: 10, uncompSize: 10, localOffset: 0, estEnd: 50 },
      { name: "Assets/icon.png", method: 0, compSize: 10, uncompSize: 10, localOffset: 0, estEnd: 50 }
    ],
    ["TreeData/0_*"]
  );

  assert.deepEqual(
    selected.map((e) => e.name),
    ["Modules/Main.lua", "TreeData/1_0/tree.lua", "lua51.dll", "LICENSE.md"]
  );
});

test("installEngine extracts subset via 206 Range requests, cleans stale staging, and activates engine", async () => {
  const { store, dir } = createTempStore();
  const staleDir = path.join(store.engineDir, "v0.27.0.staging");
  fs.mkdirSync(staleDir, { recursive: true });

  const zipBuf = buildSyntheticZip([
    { name: "Modules/Main.lua", content: Buffer.from("return 'main'", "utf8"), method: 8 },
    { name: "TreeData/0_1/old.lua", content: Buffer.from("return 'excluded'", "utf8"), method: 8 },
    { name: "TreeData/1_0/tree.lua", content: Buffer.from("return 'tree'", "utf8"), method: 8 },
    { name: "lua51.dll", content: Buffer.from("DLL", "utf8"), method: 0 },
    { name: "Assets/big.dds", content: Buffer.alloc(4096, 65), method: 0 }
  ]);
  const headlessBuf = Buffer.from("-- HeadlessWrapper", "utf8");
  const simpleGraphicBuf = Buffer.from("-- SimpleGraphic", "utf8");

  const srv = await startMockAssetServer({
    zipBuffer: zipBuf,
    rawFiles: {
      "/HeadlessWrapper.lua": headlessBuf,
      "/_SimpleGraphic.def.lua": simpleGraphicBuf
    },
    supportRange: true
  });

  try {
    const progressEvents: number[] = [];
    let installMeta: EngineInstallMeta | undefined;
    const manifest = makeTestManifest(srv.baseUrl, zipBuf, headlessBuf, simpleGraphicBuf);
    const active = await installEngine(store, {
      manifest,
      onProgress: (pct) => progressEvents.push(pct),
      onResultMeta: (meta) => {
        installMeta = meta;
      }
    });

    assert.equal(fs.existsSync(staleDir), false);
    assert.ok(srv.rangeRequests.length >= 2);
    assert.equal(installMeta?.downloadMode, "range");
    assert.ok((installMeta?.rangeRequests ?? 0) >= 2);
    assert.equal(installMeta?.extractedFileCount, 5);
    assert.equal(active.version, manifest.version);
    assert.equal(active.lastSelfTest.passed, true);
    assert.ok(progressEvents.includes(100));

    const installedDir = path.join(store.engineDir, manifest.version);
    assert.equal(fs.readFileSync(path.join(installedDir, "Modules/Main.lua"), "utf8"), "return 'main'");
    assert.equal(fs.readFileSync(path.join(installedDir, "HeadlessWrapper.lua"), "utf8"), "-- HeadlessWrapper");
    assert.equal(fs.existsSync(path.join(installedDir, "TreeData/0_1/old.lua")), false);
    assert.equal(fs.existsSync(path.join(installedDir, "Assets/big.dds")), false);
    assert.equal(store.loadEngineActive()?.version, manifest.version);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("installEngine falls back to 200 full-ZIP download when Range is rejected", async () => {
  const { store, dir } = createTempStore();
  const zipBuf = buildSyntheticZip([
    { name: "Modules/Main.lua", content: Buffer.from("return 'fallback'", "utf8"), method: 8 },
    { name: "lua51.dll", content: Buffer.from("DLL", "utf8"), method: 0 }
  ]);
  const headlessBuf = Buffer.from("-- HeadlessWrapper", "utf8");
  const simpleGraphicBuf = Buffer.from("-- SimpleGraphic", "utf8");

  const srv = await startMockAssetServer({
    zipBuffer: zipBuf,
    rawFiles: {
      "/HeadlessWrapper.lua": headlessBuf,
      "/_SimpleGraphic.def.lua": simpleGraphicBuf
    },
    supportRange: false
  });

  try {
    const manifest = makeTestManifest(srv.baseUrl, zipBuf, headlessBuf, simpleGraphicBuf);
    let installMeta: EngineInstallMeta | undefined;
    const active = await installEngine(store, {
      manifest,
      onResultMeta: (meta) => {
        installMeta = meta;
      }
    });

    assert.equal(srv.rangeRequests.length, 0);
    assert.equal(installMeta?.downloadMode, "full_zip_fallback");
    assert.equal(installMeta?.extractedFileCount, 4);
    assert.equal(active.version, manifest.version);
    assert.equal(
      fs.readFileSync(path.join(store.engineDir, manifest.version, "Modules/Main.lua"), "utf8"),
      "return 'fallback'"
    );
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("installEngine rolls back staging and preserves active.json on hash mismatch", async () => {
  const { store, dir } = createTempStore();
  fs.mkdirSync(store.engineDir, { recursive: true });
  const priorActive: EngineActiveFile = {
    schemaVersion: 1,
    version: "v0.27.9",
    installedAt: "2026-12-24T00:00:00.000Z",
    subsetSha256: "prior_sha",
    lastSelfTest: { passed: true, ranAt: "2026-12-24T00:00:00.000Z", missingNodeCount: 0 }
  };
  fs.writeFileSync(path.join(store.engineDir, "active.json"), JSON.stringify(priorActive));

  const zipBuf = buildSyntheticZip([
    { name: "Modules/Main.lua", content: Buffer.from("return 'ok'", "utf8"), method: 8 }
  ]);
  const headlessBuf = Buffer.from("-- HeadlessWrapper", "utf8");
  const simpleGraphicBuf = Buffer.from("-- SimpleGraphic", "utf8");

  const srv = await startMockAssetServer({
    zipBuffer: zipBuf,
    rawFiles: {
      "/HeadlessWrapper.lua": headlessBuf,
      "/_SimpleGraphic.def.lua": simpleGraphicBuf
    },
    supportRange: false
  });

  try {
    const badZipManifest = makeTestManifest(srv.baseUrl, zipBuf, headlessBuf, simpleGraphicBuf);
    badZipManifest.portableZipSha256 = "0".repeat(64);

    await assert.rejects(
      () => installEngine(store, { manifest: badZipManifest }),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_ENGINE_HASH_MISMATCH"
    );
    assert.equal(cleanupStaleStaging(store.engineDir).length, 0);
    assert.equal(store.loadEngineActive()?.version, "v0.27.9");

    const badRawManifest = makeTestManifest(srv.baseUrl, zipBuf, headlessBuf, simpleGraphicBuf);
    badRawManifest.separateRawFiles[0]!.sha256 = "f".repeat(64);

    await assert.rejects(
      () => installEngine(store, { manifest: badRawManifest }),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_ENGINE_HASH_MISMATCH"
    );
    assert.equal(cleanupStaleStaging(store.engineDir).length, 0);
    assert.equal(store.loadEngineActive()?.version, "v0.27.9");
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("installEngine rejects zip-slip traversal entries and cleans up staging", async () => {
  const { store, dir } = createTempStore();
  const zipBuf = buildSyntheticZip([
    { name: "../evil.lua", content: Buffer.from("os.execute('calc')", "utf8"), method: 0 }
  ]);
  const headlessBuf = Buffer.from("-- HeadlessWrapper", "utf8");
  const simpleGraphicBuf = Buffer.from("-- SimpleGraphic", "utf8");

  const srv = await startMockAssetServer({
    zipBuffer: zipBuf,
    rawFiles: {
      "/HeadlessWrapper.lua": headlessBuf,
      "/_SimpleGraphic.def.lua": simpleGraphicBuf
    },
    supportRange: true
  });

  try {
    const manifest = makeTestManifest(srv.baseUrl, zipBuf, headlessBuf, simpleGraphicBuf);
    await assert.rejects(
      () => installEngine(store, { manifest }),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_ZIP_SLIP"
    );
    assert.equal(fs.existsSync(path.join(store.engineDir, "evil.lua")), false);
    assert.equal(cleanupStaleStaging(store.engineDir).length, 0);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("installEngine rolls back staging when runSelfTest fails", async () => {
  const { store, dir } = createTempStore();
  const zipBuf = buildSyntheticZip([
    { name: "Modules/Main.lua", content: Buffer.from("return 'ok'", "utf8"), method: 8 }
  ]);
  const headlessBuf = Buffer.from("-- HeadlessWrapper", "utf8");
  const simpleGraphicBuf = Buffer.from("-- SimpleGraphic", "utf8");

  const srv = await startMockAssetServer({
    zipBuffer: zipBuf,
    rawFiles: {
      "/HeadlessWrapper.lua": headlessBuf,
      "/_SimpleGraphic.def.lua": simpleGraphicBuf
    },
    supportRange: true
  });

  try {
    const manifest = makeTestManifest(srv.baseUrl, zipBuf, headlessBuf, simpleGraphicBuf);
    await assert.rejects(
      () =>
        installEngine(store, {
          manifest,
          runSelfTest: async () => ({ passed: false, missingNodeCount: 3 })
        }),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_ENGINE_SELFTEST_FAILED"
    );
    assert.equal(cleanupStaleStaging(store.engineDir).length, 0);
    assert.equal(store.loadEngineActive(), null);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("installEngine reinstall rollback preserves existing engine directory and active.json on failed self-test", async () => {
  const { store, dir } = createTempStore();
  const zipV1 = buildSyntheticZip([
    { name: "Modules/Main.lua", content: Buffer.from("return 'v1'", "utf8"), method: 8 }
  ]);
  const headlessV1 = Buffer.from("-- HeadlessWrapper v1", "utf8");
  const simpleGraphicV1 = Buffer.from("-- SimpleGraphic v1", "utf8");

  const srv1 = await startMockAssetServer({
    zipBuffer: zipV1,
    rawFiles: {
      "/HeadlessWrapper.lua": headlessV1,
      "/_SimpleGraphic.def.lua": simpleGraphicV1
    },
    supportRange: true
  });

  const zipV2 = buildSyntheticZip([
    { name: "Modules/Main.lua", content: Buffer.from("return 'v2-broken'", "utf8"), method: 8 }
  ]);
  const headlessV2 = Buffer.from("-- HeadlessWrapper v2", "utf8");
  const simpleGraphicV2 = Buffer.from("-- SimpleGraphic v2", "utf8");

  const srv2 = await startMockAssetServer({
    zipBuffer: zipV2,
    rawFiles: {
      "/HeadlessWrapper.lua": headlessV2,
      "/_SimpleGraphic.def.lua": simpleGraphicV2
    },
    supportRange: true
  });

  try {
    const manifestV1 = makeTestManifest(srv1.baseUrl, zipV1, headlessV1, simpleGraphicV1);
    const activeV1 = await installEngine(store, { manifest: manifestV1 });
    const mainLuaPath = path.join(store.engineDir, manifestV1.version, "Modules/Main.lua");
    assert.equal(fs.readFileSync(mainLuaPath, "utf8"), "return 'v1'");

    const manifestV2 = makeTestManifest(srv2.baseUrl, zipV2, headlessV2, simpleGraphicV2);
    await assert.rejects(
      () =>
        installEngine(store, {
          manifest: manifestV2,
          runSelfTest: async () => ({ passed: false, missingNodeCount: 1 })
        }),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_ENGINE_SELFTEST_FAILED"
    );

    assert.equal(fs.readFileSync(mainLuaPath, "utf8"), "return 'v1'");
    assert.deepEqual(store.loadEngineActive(), activeV1);
    assert.deepEqual(
      fs
        .readdirSync(store.engineDir)
        .filter((name) => name.endsWith(".staging") || name.includes(".backup.")),
      []
    );
  } finally {
    await srv1.close();
    await srv2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
