import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LocalStateStore, validatePoeNinjaUrl } from "../src/state-store.js";
import { Poe2McpError, SnapshotMeta } from "../src/types.js";

function createTempStore(): { store: LocalStateStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poe2-mcp-test-"));
  return { store: new LocalStateStore(dir), dir };
}

test("validatePoeNinjaUrl enforces https and poe.ninja hostname", () => {
  assert.equal(
    validatePoeNinjaUrl("https://poe.ninja/poe2/builds/char1"),
    "https://poe.ninja/poe2/builds/char1"
  );
  assert.throws(
    () => validatePoeNinjaUrl("file:///C:/Windows/System32/calc.exe"),
    (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_INVALID_URL"
  );
  assert.throws(
    () => validatePoeNinjaUrl("https://evil.example.com/poe2"),
    (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_INVALID_URL"
  );
});

test("LocalStateStore stages Tier 2 pending snapshot without overwriting active, then promotes on confirm", async () => {
  const { store, dir } = createTempStore();
  try {
    const char = await store.registerCharacter({
      label: "Test Duelist",
      provider: "kakao",
      characterPageUrl: "https://poe.ninja/poe2/builds/test",
      expectedClass: "Duelist"
    });

    const initialMeta: SnapshotMeta = {
      contentHash: "hash_v1",
      sourceUpdatedAt: null,
      localReadAt: "2026-12-25T00:00:00.000Z",
      identityStatus: "user-confirmed",
      missingFields: ["characterName", "league"],
      class: "Duelist",
      level: 6
    };
    await store.writeImmutableSnapshot(char.id, "hash_v1", "<PathOfBuilding2/>");
    await store.commitActiveSnapshot(char.id, initialMeta);

    const pendingMeta: SnapshotMeta = {
      contentHash: "hash_v2",
      sourceUpdatedAt: null,
      localReadAt: "2026-12-25T00:05:00.000Z",
      identityStatus: "unconfirmed",
      missingFields: ["characterName", "league"],
      class: "Duelist",
      level: 7
    };
    await store.writeImmutableSnapshot(char.id, "hash_v2", "<PathOfBuilding2/>");
    await store.stagePendingSnapshot(char.id, pendingMeta);

    let state = store.loadState();
    assert.equal(state.characters[0]?.activeSnapshot?.contentHash, "hash_v1");
    assert.equal(state.characters[0]?.pendingSnapshot?.contentHash, "hash_v2");

    await store.confirmPendingSnapshot(char.id, "hash_v2");
    state = store.loadState();
    assert.equal(state.characters[0]?.activeSnapshot?.contentHash, "hash_v2");
    assert.equal(state.characters[0]?.activeSnapshot?.identityStatus, "user-confirmed");
    assert.equal(state.characters[0]?.pendingSnapshot, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalStateStore unlinkCharacter removes snapshots directory and reassigns activeCharacterId", async () => {
  const { store, dir } = createTempStore();
  try {
    const c1 = await store.registerCharacter({ label: "First", provider: "kakao" });
    const c2 = await store.registerCharacter({ label: "Second", provider: "kakao" });
    await store.writeImmutableSnapshot(c2.id, "abc123", "<PathOfBuilding2/>");
    assert.equal(fs.existsSync(path.join(store.snapshotsDir, c2.id)), true);

    const after = await store.unlinkCharacter(c2.id);
    assert.equal(fs.existsSync(path.join(store.snapshotsDir, c2.id)), false);
    assert.equal(after.activeCharacterId, c1.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalStateStore serializes concurrent cross-process registerCharacter calls without lost updates", async () => {
  const { store, dir } = createTempStore();
  const stateStoreUrl = new URL("../src/state-store.js", import.meta.url).href;
  try {
    const workers = [1, 2, 3].map(
      (i) =>
        new Promise<void>((resolve, reject) => {
          const code = `
import { LocalStateStore } from ${JSON.stringify(stateStoreUrl)};
const s = new LocalStateStore(${JSON.stringify(dir)});
await s.registerCharacter({ label: "Worker ${i}", provider: "kakao" });
`;
          const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
            stdio: ["ignore", "pipe", "pipe"]
          });
          let stderr = "";
          child.stderr.on("data", (d) => {
            stderr += d.toString("utf8");
          });
          child.on("error", reject);
          child.on("exit", (exitCode) => {
            if (exitCode === 0) resolve();
            else reject(new Error(`Worker ${i} exited with ${String(exitCode)}: ${stderr}`));
          });
        })
    );

    await Promise.all(workers);
    const finalState = store.loadState();
    assert.equal(finalState.characters.length, 3);
    assert.deepEqual(
      finalState.characters.map((c) => c.label).sort(),
      ["Worker 1", "Worker 2", "Worker 3"]
    );
    assert.equal(fs.existsSync(store.stateLockPath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalStateStore enforces ERR_STATE_LOCK_TIMEOUT and recovers immediately after holder SIGKILL", async () => {
  const { store, dir } = createTempStore();
  const stateStoreUrl = new URL("../src/state-store.js", import.meta.url).href;
  const holderCode = `
import { LocalStateStore } from ${JSON.stringify(stateStoreUrl)};
const s = new LocalStateStore(${JSON.stringify(dir)});
await s.withStateLock(async () => {
  process.stdout.write("LOCKED\\n");
  await new Promise((r) => setTimeout(r, 30000));
});
`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", holderCode], {
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    await new Promise<void>((resolve, reject) => {
      let stderr = "";
      child.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
      });
      child.stdout.on("data", (d) => {
        if (d.toString("utf8").includes("LOCKED")) resolve();
      });
      child.once("exit", (code) => reject(new Error(`Holder exited early (${String(code)}): ${stderr}`)));
      child.once("error", reject);
    });

    await assert.rejects(
      () => store.withStateLock(async () => "should-not-run", 250),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_STATE_LOCK_TIMEOUT"
    );

    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await exited;

    const recovered = await store.withStateLock(async () => "recovered", 2000);
    assert.equal(recovered, "recovered");
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalStateStore keeps engine.lock separate from state.lock", async () => {
  const { store, dir } = createTempStore();
  let releaseEngineLock!: () => void;
  const engineLockReleased = new Promise<void>((resolve) => {
    releaseEngineLock = resolve;
  });
  let engineLockHeldResolve!: () => void;
  const engineLockHeld = new Promise<void>((resolve) => {
    engineLockHeldResolve = resolve;
  });

  try {
    const enginePromise = store.withEngineLock(async () => {
      engineLockHeldResolve();
      await engineLockReleased;
    });
    await engineLockHeld;

    const char = await Promise.race([
      store.registerCharacter({ label: "Concurrent Char", provider: "kakao" }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("registerCharacter blocked on engine.lock")), 1000)
      )
    ]);
    assert.equal(char.label, "Concurrent Char");
    assert.equal(fs.existsSync(store.engineLockPath), true);

    releaseEngineLock();
    await enginePromise;
  } finally {
    releaseEngineLock();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalStateStore setGuide and setGuideSnapshot preserve url and variant while upgrading kind", async () => {
  const { store, dir } = createTempStore();
  try {
    const char = await store.registerCharacter({ label: "Guide Duelist", provider: "kakao" });
    const guideUrl = "https://mobalytics.gg/poe-2/builds/cyclone-duelist-build-leveling-starter";
    const initial = await store.setGuide(char.id, guideUrl, "Act 1-3 Leveling");
    assert.equal(initial.kind, "web_url_only");
    assert.equal(initial.variant, "Act 1-3 Leveling");

    const updated = await store.setGuideSnapshot(char.id, "guide_hash_1", "2026-12-25T01:00:00.000Z");
    assert.equal(updated.guide.kind, "pob_link");
    assert.equal(updated.guide.url, guideUrl);
    assert.equal(updated.guide.variant, "Act 1-3 Leveling");
    assert.equal(updated.guide.snapshotHash, "guide_hash_1");

    const preserved = await store.setGuide(char.id, guideUrl, "Act 1-3 Leveling");
    assert.equal(preserved.kind, "pob_link");
    assert.equal(preserved.snapshotHash, "guide_hash_1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalStateStore setGuideStage validates input and preserves lastConfirmedStage on same-guide setGuide", async () => {
  const { store, dir } = createTempStore();
  try {
    const char = await store.registerCharacter({ label: "Stage Duelist", provider: "kakao" });

    await assert.rejects(
      () => store.setGuideStage(char.id, "Act 2"),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_NO_SNAPSHOT"
    );

    const guideUrl = "https://mobalytics.gg/poe-2/builds/stage-test";
    await store.setGuide(char.id, guideUrl, "Leveling");

    await assert.rejects(
      () => store.setGuideStage(char.id, "   "),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_INVALID_INPUT"
    );

    const updatedStage = await store.setGuideStage(char.id, "  Act 2 Boss  ");
    assert.equal(updatedStage.lastConfirmedStage, "Act 2 Boss");
    assert.equal(store.loadState().characters[0]?.guide?.lastConfirmedStage, "Act 2 Boss");

    const preservedNoSnap = await store.setGuide(char.id, guideUrl, "Leveling");
    assert.equal(preservedNoSnap.kind, "web_url_only");
    assert.equal(preservedNoSnap.lastConfirmedStage, "Act 2 Boss");

    await store.setGuideSnapshot(char.id, "guide_hash_stage", "2026-12-25T02:00:00.000Z");
    const preservedWithSnap = await store.setGuide(char.id, guideUrl, "Leveling");
    assert.equal(preservedWithSnap.kind, "pob_link");
    assert.equal(preservedWithSnap.snapshotHash, "guide_hash_stage");
    assert.equal(preservedWithSnap.lastConfirmedStage, "Act 2 Boss");

    const changedVariant = await store.setGuide(char.id, guideUrl, "Endgame");
    assert.equal(changedVariant.lastConfirmedStage, undefined);

    await store.setGuideStage(char.id, "Mapping");
    const changedUrl = await store.setGuide(char.id, "https://mobalytics.gg/poe-2/builds/other", "Endgame");
    assert.equal(changedUrl.lastConfirmedStage, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalStateStore manages workingPatchXmlHash and clears it on commitActiveSnapshot and confirmPendingSnapshot", async () => {
  const { store, dir } = createTempStore();
  try {
    const char = await store.registerCharacter({ label: "Patch Duelist", provider: "kakao" });

    const withPatch = await store.setWorkingPatch(char.id, "patch_hash_1");
    assert.equal(withPatch.workingPatchXmlHash, "patch_hash_1");
    assert.equal(store.loadState().characters[0]?.workingPatchXmlHash, "patch_hash_1");

    const cleared = await store.clearWorkingPatch(char.id);
    assert.equal(cleared.workingPatchXmlHash, undefined);
    assert.equal(store.loadState().characters[0]?.workingPatchXmlHash, undefined);

    await store.setWorkingPatch(char.id, "patch_hash_2");
    const meta1: SnapshotMeta = {
      contentHash: "snap_1",
      sourceUpdatedAt: null,
      localReadAt: "2026-12-25T03:00:00.000Z",
      identityStatus: "user-confirmed",
      missingFields: [],
      class: "Duelist",
      level: 10
    };
    await store.commitActiveSnapshot(char.id, meta1);
    assert.equal(store.loadState().characters[0]?.workingPatchXmlHash, undefined);

    await store.setWorkingPatch(char.id, "patch_hash_3");
    const meta2: SnapshotMeta = {
      contentHash: "snap_2",
      sourceUpdatedAt: null,
      localReadAt: "2026-12-25T03:05:00.000Z",
      identityStatus: "unconfirmed",
      missingFields: [],
      class: "Duelist",
      level: 11
    };
    await store.stagePendingSnapshot(char.id, meta2);
    await store.confirmPendingSnapshot(char.id, "snap_2");
    assert.equal(store.loadState().characters[0]?.workingPatchXmlHash, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
