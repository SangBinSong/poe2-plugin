import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  computeBuildContext,
  getRefreshCooldownStatus,
  LocalStateStore,
  validatePoeNinjaUrl
} from "../src/state-store.js";
import {
  BuildProfileInput,
  POE_NINJA_REFRESH_COOLDOWN_MS,
  Poe2McpError,
  PROFILE_RETRY_COOLDOWN_MS,
  PROFILE_TTL_MS,
  SnapshotMeta
} from "../src/types.js";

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
    assert.equal(updatedStage.guide?.lastConfirmedStage, "Act 2 Boss");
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

test("LocalStateStore uses schemaVersion 2, auto-migrates v1 with backup, and rejects future/invalid versions", async () => {
  const { store, dir } = createTempStore();
  try {
    assert.equal(store.loadState().schemaVersion, 2);
    await store.registerCharacter({ label: "V2 Char", provider: "kakao" });
    assert.equal(store.loadState().schemaVersion, 2);

    const v1Payload = {
      schemaVersion: 1,
      activeCharacterId: "char-v1",
      characters: [
        {
          id: "char-v1",
          label: "Legacy Duelist",
          provider: "kakao",
          characterPageUrl: "https://poe.ninja/poe2/builds/legacy-duelist",
          stale: false,
          guide: {
            guideId: "g1",
            url: "https://mobalytics.gg/poe-2/builds/legacy",
            kind: "web_url_only",
            attachedAt: "2026-12-28T00:00:00.000Z",
            variant: "Act 1-3",
            lastConfirmedStage: "Act 2"
          }
        }
      ]
    };
    const v1Raw = JSON.stringify(v1Payload, null, 2);
    fs.writeFileSync(store.statePath, v1Raw, "utf8");

    const migrated = store.loadState();
    assert.equal(migrated.schemaVersion, 2);
    assert.equal(migrated.activeCharacterId, "char-v1");
    assert.equal(migrated.characters[0]?.label, "Legacy Duelist");
    assert.equal(migrated.characters[0]?.guide?.lastConfirmedStage, "Act 2");

    // Backup preserves original v1 JSON
    const backupPath = path.join(dir, "state.v1.bak.json");
    assert.equal(fs.existsSync(backupPath), true);
    assert.equal(fs.readFileSync(backupPath, "utf8"), v1Raw);

    // Migrated file is persisted on disk as schemaVersion 2
    const persisted = JSON.parse(fs.readFileSync(store.statePath, "utf8")) as { schemaVersion: number };
    assert.equal(persisted.schemaVersion, 2);

    // Future / invalid schema versions are rejected safely
    for (const badVersion of [0, 99]) {
      fs.writeFileSync(
        store.statePath,
        JSON.stringify({ schemaVersion: badVersion, activeCharacterId: null, characters: [] }, null, 2)
      );
      assert.throws(
        () => store.loadState(),
        (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_UNSUPPORTED_STATE_VERSION"
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalStateStore setBuildProfile validates bounds, HTTPS guideUrl, and updates stage canonically", async () => {
  const { store, dir } = createTempStore();
  try {
    const char = await store.registerCharacter({ label: "Profile Ranger", provider: "kakao" });
    const baseInput: BuildProfileInput = {
      buildName: "Lightning Arrow Deadeye",
      sourceKind: "web_guide",
      class: "Ranger",
      ascendancy: "Deadeye",
      mainSkill: "Lightning Arrow",
      guideUrl: "https://mobalytics.gg/poe-2/builds/la-deadeye",
      coreLogic: {
        summary: "Chain lightning arrows with Herald of Thunder",
        minLevel: 31,
        requiredSkills: ["Lightning Arrow", "Herald of Thunder"]
      }
    };

    await assert.rejects(
      () => store.setBuildProfile(char.id, { ...baseInput, buildName: "x".repeat(121) }),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_INVALID_INPUT"
    );
    await assert.rejects(
      () => store.setBuildProfile(char.id, { ...baseInput, notes: "n".repeat(2001) }),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_INVALID_INPUT"
    );
    await assert.rejects(
      () => store.setBuildProfile(char.id, { ...baseInput, guideUrl: "http://insecure.example.com/guide" }),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_INVALID_URL"
    );
    await assert.rejects(
      () =>
        store.setBuildProfile(char.id, {
          ...baseInput,
          coreLogic: {
            summary: "too many skills",
            requiredSkills: Array.from({ length: 21 }, (_, i) => `Skill ${i}`)
          }
        }),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_INVALID_INPUT"
    );

    const saved = await store.setBuildProfile(char.id, baseInput, Date.parse("2026-12-29T00:00:00.000Z"));
    assert.equal(saved.buildProfile.sourceCheckedAt, "2026-12-29T00:00:00.000Z");

    const stageRes = await store.setGuideStage(char.id, "Early Maps");
    assert.equal(stageRes.buildProfile?.stage, "Early Maps");
    assert.equal(store.loadState().characters[0]?.buildProfile?.stage, "Early Maps");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalStateStore enforces 24h TTL boundary, self-made exemption, and markBuildProfileChecked failure cooldown", async () => {
  const { store, dir } = createTempStore();
  try {
    const t0 = Date.parse("2026-12-29T00:00:00.000Z");
    const char = await store.registerCharacter({ label: "Freshness Char", provider: "kakao" });

    // Self-made build (no guideUrl) never goes stale
    await store.setBuildProfile(
      char.id,
      {
        buildName: "My Homebrew Spark",
        sourceKind: "self_made",
        class: "Sorceress",
        mainSkill: "Spark",
        coreLogic: { summary: "Cast Spark with Arc" }
      },
      t0
    );
    const selfCtx = computeBuildContext(store.loadState().characters[0]!, undefined, t0 + 10 * PROFILE_TTL_MS);
    assert.equal(selfCtx.profileStale, false);
    assert.equal(selfCtx.profileAgeHours, null);

    // Guide-backed build: 23h59m fresh, 24h00m stale
    await store.setBuildProfile(
      char.id,
      {
        buildName: "Spark Stormweaver",
        sourceKind: "web_guide",
        class: "Sorceress",
        ascendancy: "Stormweaver",
        mainSkill: "Spark",
        guideUrl: "https://maxroll.gg/poe2/build-guides/spark-stormweaver",
        coreLogic: { summary: "Mana stacking Spark" }
      },
      t0
    );

    const freshCtx = computeBuildContext(store.loadState().characters[0]!, undefined, t0 + PROFILE_TTL_MS - 60_000);
    assert.equal(freshCtx.profileStale, false);
    assert.equal(freshCtx.profileAgeHours, 24);

    const staleTime = t0 + PROFILE_TTL_MS;
    const staleCtx = computeBuildContext(store.loadState().characters[0]!, undefined, staleTime);
    assert.equal(staleCtx.profileStale, true);
    assert.equal(staleCtx.checkRecentlyFailed, false);

    // Failed check keeps profileStale = true and sets checkRecentlyFailed within 1h
    const failed = await store.markBuildProfileChecked(char.id, "failed", "Cloudflare 403\nblocked", staleTime);
    assert.equal(failed.profileStale, true);
    assert.equal(failed.buildProfile.lastCheckError, "Cloudflare 403 blocked");

    const withinCooldown = computeBuildContext(store.loadState().characters[0]!, undefined, staleTime + 30 * 60_000);
    assert.equal(withinCooldown.profileStale, true);
    assert.equal(withinCooldown.checkRecentlyFailed, true);

    const afterCooldown = computeBuildContext(store.loadState().characters[0]!, undefined, staleTime + PROFILE_RETRY_COOLDOWN_MS);
    assert.equal(afterCooldown.profileStale, true);
    assert.equal(afterCooldown.checkRecentlyFailed, false);

    // Successful check resets sourceCheckedAt and clears lastCheckError
    const checked = await store.markBuildProfileChecked(char.id, "up_to_date", undefined, staleTime + 60_000);
    assert.equal(checked.profileStale, false);
    assert.equal(checked.buildProfile.lastCheckError, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalStateStore manages setTransitionTarget, atomic commitTransition, and cancelTransition", async () => {
  const { store, dir } = createTempStore();
  try {
    const t0 = Date.parse("2026-12-29T00:00:00.000Z");
    const char = await store.registerCharacter({ label: "Switch Char", provider: "kakao" });

    await assert.rejects(
      () => store.commitTransition(char.id),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_INVALID_INPUT"
    );

    await store.setBuildProfile(
      char.id,
      {
        buildName: "Campaign Starter",
        sourceKind: "self_made",
        class: "Ranger",
        mainSkill: "Poisonburst Arrow",
        coreLogic: { summary: "Poison leveling" }
      },
      t0
    );

    await store.setTransitionTarget(
      char.id,
      {
        buildName: "Endgame Lightning Arrow",
        sourceKind: "web_guide",
        class: "Ranger",
        ascendancy: "Deadeye",
        mainSkill: "Lightning Arrow",
        guideUrl: "https://mobalytics.gg/poe-2/builds/la-endgame",
        coreLogic: { summary: "Crit bow endgame", minLevel: 65 }
      },
      "evaluating",
      undefined,
      t0 + 1000
    );
    assert.equal(store.loadState().characters[0]?.transitionTarget?.target.buildName, "Endgame Lightning Arrow");

    await store.cancelTransition(char.id);
    assert.equal(store.loadState().characters[0]?.transitionTarget, undefined);
    assert.equal(store.loadState().characters[0]?.buildProfile?.buildName, "Campaign Starter");

    await store.setTransitionTarget(
      char.id,
      {
        buildName: "Endgame Lightning Arrow",
        sourceKind: "web_guide",
        class: "Ranger",
        ascendancy: "Deadeye",
        mainSkill: "Lightning Arrow",
        coreLogic: { summary: "Crit bow endgame", minLevel: 65 }
      },
      "in_progress",
      undefined,
      t0 + 2000
    );

    const committed = await store.commitTransition(char.id, t0 + 5000);
    assert.equal(committed.transitionCleared, true);
    assert.equal(committed.buildProfile.buildName, "Endgame Lightning Arrow");
    assert.equal(store.loadState().characters[0]?.transitionTarget, undefined);
    assert.equal(store.loadState().characters[0]?.buildProfile?.buildName, "Endgame Lightning Arrow");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalStateStore enforces 1-minute poe.ninja refresh cooldown via lastRefreshAt", async () => {
  const { store, dir } = createTempStore();
  try {
    const t0 = Date.parse("2026-12-30T00:00:00.000Z");
    const char = await store.registerCharacter({
      label: "Refresh Char",
      provider: "kakao",
      characterPageUrl: "https://poe.ninja/poe2/builds/test"
    });

    assert.equal(getRefreshCooldownStatus(store.loadState().characters[0]!, t0).onCooldown, false);

    const first = await store.checkAndRecordRefreshCooldown(char.id, t0);
    assert.equal(first.lastRefreshAt, new Date(t0).toISOString());
    assert.equal(first.cooldownSeconds, 60);

    // 59s later -> rejected with ERR_REFRESH_COOLDOWN
    await assert.rejects(
      () => store.checkAndRecordRefreshCooldown(char.id, t0 + POE_NINJA_REFRESH_COOLDOWN_MS - 1000),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_REFRESH_COOLDOWN"
    );

    const mid = getRefreshCooldownStatus(
      store.loadState().characters[0]!,
      t0 + POE_NINJA_REFRESH_COOLDOWN_MS - 1000
    );
    assert.equal(mid.onCooldown, true);
    assert.equal(mid.remainingSeconds, 1);

    // Exactly 60s later -> allowed again and updates lastRefreshAt
    const second = await store.checkAndRecordRefreshCooldown(char.id, t0 + POE_NINJA_REFRESH_COOLDOWN_MS);
    assert.equal(second.lastRefreshAt, new Date(t0 + POE_NINJA_REFRESH_COOLDOWN_MS).toISOString());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
