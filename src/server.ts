import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { cleanupStaleStaging, type EngineInstallMeta, installEngine } from "./engine-installer.js";
import { ENGINE_MANIFEST_V0_28_0 } from "./engine-manifest.js";
import {
  applySimChangeToXml,
  BATCH_SIM_TIMEOUT_MS,
  getCalculatedSummary,
  simulateBatchChanges,
  WarmLuaWorker
} from "./lua-worker.js";
import {
  computeInMemoryDiff,
  decodePobCode,
  MAX_RAW_POB_BYTES,
  parseAndValidatePobXml,
  sha256Hex
} from "./pob-codec.js";
import { computeBuildContext, LocalStateStore, validatePoeNinjaUrl } from "./state-store.js";
import {
  AtomicSimChange,
  BuildProfile,
  BuildSummaryResult,
  ImportPobResult,
  InferredSnapshotProfile,
  McpErrorEnvelope,
  Poe2McpError,
  SimChange,
  SnapshotMeta
} from "./types.js";

const execFileAsync = promisify(execFile);
const store = new LocalStateStore();
const luaWorker = new WarmLuaWorker();
let clipboardHashAtOpen: string | null = null;

const SELFTEST_POE2_XML = `<PathOfBuilding2>
  <Build level="40" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="1"><Spec treeVersion="1_0" nodes=""/></Tree>
  <Skills><SkillSet id="1"/></Skills>
  <Items activeItemSet="1"><ItemSet id="1"/></Items>
  <Config/>
</PathOfBuilding2>`;

function getReadyEngineDir(): string {
  const active = store.loadEngineActive();
  if (!active || !active.lastSelfTest.passed) {
    throw new Poe2McpError({
      errorCode: "ERR_ENGINE_NOT_READY",
      message: "PoB2 v0.28.0 headless runtime is not installed yet. Run poe2_engine(action='install', userApproved=true) first.",
      retryable: false
    });
  }
  const dir = path.join(store.engineDir, active.version);
  if (!fs.existsSync(dir)) {
    throw new Poe2McpError({
      errorCode: "ERR_ENGINE_NOT_READY",
      message: `Engine directory for ${active.version} is missing.`,
      retryable: false
    });
  }
  return dir;
}

function tryGetReadyEngineDir(): string | null {
  try {
    return getReadyEngineDir();
  } catch {
    return null;
  }
}

const KNOWN_COMPATIBLE_TREE_VERSIONS = new Set(["1_0", "0_1", "0_2"]);

function checkTreeVersionWarning(treeVersion?: string): string | undefined {
  if (!treeVersion || KNOWN_COMPATIBLE_TREE_VERSIONS.has(treeVersion)) {
    return undefined;
  }
  return `Build treeVersion "${treeVersion}" may not be compatible with installed PoB2 engine ${ENGINE_MANIFEST_V0_28_0.version}.`;
}

async function resolveClipboardChanges(changes: SimChange[]): Promise<SimChange[]> {
  const needsClipboard = changes.some((c) => {
    if (c.kind === "item_swap") {
      return "clipboard" in c.source && c.source.clipboard === true;
    }
    if (c.kind === "composite") {
      return c.steps.some(
        (step) => step.kind === "item_swap" && "clipboard" in step.source && step.source.clipboard === true
      );
    }
    return false;
  });

  if (!needsClipboard) {
    return changes;
  }

  const clipText = await readWindowsClipboardOnce();
  if (!clipText.trim()) {
    throw new Poe2McpError({
      errorCode: "ERR_CLIPBOARD_EMPTY",
      message: "Clipboard is empty.",
      retryable: true
    });
  }

  const resolveAtomic = (change: AtomicSimChange): AtomicSimChange => {
    if (change.kind === "item_swap" && "clipboard" in change.source && change.source.clipboard === true) {
      return { ...change, source: { rawItemText: clipText } };
    }
    return change;
  };

  return changes.map((change): SimChange => {
    if (change.kind === "composite") {
      return { ...change, steps: change.steps.map(resolveAtomic) };
    }
    return resolveAtomic(change);
  });
}

function formatError(err: unknown) {
  const envelope: McpErrorEnvelope =
    err instanceof Poe2McpError
      ? err.envelope
      : {
          errorCode: "ERR_INTERNAL",
          message: err instanceof Error ? err.message : "Unexpected error",
          retryable: false
        };
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: JSON.stringify(envelope, null, 2) }]
  };
}

function jsonResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }]
  };
}

async function readWindowsClipboardOnce(): Promise<string> {
  if (process.platform !== "win32") {
    throw new Poe2McpError({
      errorCode: "ERR_CLIPBOARD_EMPTY",
      message: "Clipboard read is only supported on Windows.",
      retryable: false
    });
  }
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-Command", "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw"],
    { timeout: 5000, maxBuffer: 1024 * 1024 }
  );
  return stdout ?? "";
}

function readLocalPobFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (![".txt", ".xml", ".pob"].includes(ext)) {
    throw new Poe2McpError({
      errorCode: "ERR_FILE_READ_FAILED",
      message: "Failed to read local PoB file.",
      retryable: false
    });
  }
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > MAX_RAW_POB_BYTES) {
      throw new Error("invalid size");
    }
    return fs.readFileSync(filePath, "utf8");
  } catch {
    throw new Poe2McpError({
      errorCode: "ERR_FILE_READ_FAILED",
      message: "Failed to read local PoB file.",
      retryable: false
    });
  }
}

async function launchBrowserUrl(rawUrl: string): Promise<boolean> {
  const safeUrl = validatePoeNinjaUrl(rawUrl);
  if (process.platform !== "win32") return false;
  await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-Command", `Start-Process -FilePath '${safeUrl.replace(/'/g, "''")}'`],
    { timeout: 5000 }
  );
  return true;
}

const server = new McpServer({
  name: "poe2-mcp",
  version: "0.2.0"
});

function normalizeComparable(value?: string): string {
  const trimmed = (value ?? "").trim().toLowerCase();
  return trimmed === "none" ? "" : trimmed;
}

function getMainSkillFromParsed(parsed: ReturnType<typeof parseAndValidatePobXml>): string | undefined {
  const main = parsed.skills.find((s) => s.isMainSkill) ?? parsed.skills[0];
  const gem = main?.activeGem?.trim();
  return gem ? gem : undefined;
}

function inferFromSnapshotXml(xml: string | null): InferredSnapshotProfile | undefined {
  if (!xml) return undefined;
  try {
    const parsed = parseAndValidatePobXml(xml);
    const mainSkill = getMainSkillFromParsed(parsed);
    const ascendancy =
      parsed.ascendancyName && parsed.ascendancyName.toLowerCase() !== "none"
        ? parsed.ascendancyName
        : undefined;
    return {
      class: parsed.className,
      ...(ascendancy ? { ascendancy } : {}),
      level: parsed.level,
      ...(mainSkill ? { mainSkill } : {})
    };
  } catch {
    return undefined;
  }
}

function detectProfileDrift(
  profile: BuildProfile | undefined,
  parsedAscendancy: string | undefined,
  parsedMainSkill: string | undefined
): string | undefined {
  if (!profile) return undefined;
  const diffs: string[] = [];
  const profileAsc = normalizeComparable(profile.ascendancy);
  const snapAsc = normalizeComparable(parsedAscendancy);
  if (profileAsc && snapAsc && profileAsc !== snapAsc) {
    diffs.push(`ascendancy (${profile.ascendancy} -> ${parsedAscendancy})`);
  }
  const profileSkill = normalizeComparable(profile.mainSkill);
  const snapSkill = normalizeComparable(parsedMainSkill);
  if (profileSkill && snapSkill && profileSkill !== snapSkill) {
    diffs.push(`mainSkill (${profile.mainSkill} -> ${parsedMainSkill})`);
  }
  if (diffs.length === 0) return undefined;
  return `Imported snapshot diverges from buildProfile "${profile.buildName}": ${diffs.join(", ")}. Confirm whether you switched builds or want to update buildProfile.`;
}

const buildCoreLogicSchema = z.object({
  summary: z.string(),
  minLevel: z.number().int().min(1).max(100).optional(),
  requiredAscendancy: z.string().optional(),
  requiredSkills: z.array(z.string()).max(20).optional(),
  requiredKeystones: z.array(z.string()).max(20).optional(),
  requiredUniques: z.array(z.string()).max(20).optional(),
  minSpirit: z.number().min(0).optional(),
  minAttributes: z
    .object({
      str: z.number().min(0).optional(),
      dex: z.number().min(0).optional(),
      int: z.number().min(0).optional()
    })
    .optional()
});

const buildProfileInputSchema = z.object({
  buildName: z.string(),
  sourceKind: z.enum(["web_guide", "pob_guide", "self_made", "web_recommended"]),
  class: z.string(),
  ascendancy: z.string().optional(),
  mainSkill: z.string(),
  coreLogic: buildCoreLogicSchema,
  guideUrl: z.string().optional(),
  guideVariant: z.string().optional(),
  stage: z.string().optional(),
  gamePatch: z.string().optional(),
  notes: z.string().optional()
});

server.tool(
  "poe2_build_profile",
  "Fast local context gate for per-character build profile, 24h web-guide freshness tracking, and mid-leveling transition lifecycle.",
  {
    action: z.enum([
      "get_context",
      "set",
      "mark_checked",
      "set_transition",
      "commit_transition",
      "cancel_transition"
    ]),
    characterId: z.string().optional(),
    profile: buildProfileInputSchema.optional(),
    target: buildProfileInputSchema.optional(),
    status: z.enum(["up_to_date", "failed", "evaluating", "in_progress"]).optional(),
    error: z.string().optional(),
    targetGuideSnapshotHash: z.string().optional()
  },
  async (args) => {
    try {
      switch (args.action) {
        case "get_context": {
          const state = store.loadState();
          const targetId = args.characterId ?? state.activeCharacterId;
          if (!targetId) {
            return jsonResult(computeBuildContext(null));
          }
          const char = store.getActiveOrTargetCharacter(state, args.characterId);
          const inferred = char.activeSnapshot
            ? inferFromSnapshotXml(store.readSnapshotXml(char.id, char.activeSnapshot.contentHash))
            : undefined;
          return jsonResult(computeBuildContext(char, inferred));
        }
        case "set": {
          if (!args.profile) {
            throw new Poe2McpError({
              errorCode: "ERR_INVALID_INPUT",
              message: "profile is required for set.",
              retryable: false
            });
          }
          const res = await store.setBuildProfile(args.characterId, args.profile);
          return jsonResult(res);
        }
        case "mark_checked": {
          if (args.status !== "up_to_date" && args.status !== "failed") {
            throw new Poe2McpError({
              errorCode: "ERR_INVALID_INPUT",
              message: "status ('up_to_date' | 'failed') is required for mark_checked.",
              retryable: false
            });
          }
          const res = await store.markBuildProfileChecked(args.characterId, args.status, args.error);
          return jsonResult(res);
        }
        case "set_transition": {
          if (!args.target) {
            throw new Poe2McpError({
              errorCode: "ERR_INVALID_INPUT",
              message: "target is required for set_transition.",
              retryable: false
            });
          }
          const transitionStatus =
            args.status === "in_progress" || args.status === "evaluating" ? args.status : "evaluating";
          const res = await store.setTransitionTarget(
            args.characterId,
            args.target,
            transitionStatus,
            args.targetGuideSnapshotHash
          );
          return jsonResult(res);
        }
        case "commit_transition": {
          const res = await store.commitTransition(args.characterId);
          return jsonResult(res);
        }
        case "cancel_transition": {
          const res = await store.cancelTransition(args.characterId);
          return jsonResult(res);
        }
      }
    } catch (err) {
      return formatError(err);
    }
  }
);

server.tool(
  "poe2_character",
  "Manage PoE2 character slots, poe.ninja shortcuts, and attached build guide URLs.",
  {
    action: z.enum([
      "list",
      "register",
      "select",
      "unlink",
      "open_page",
      "record_refresh",
      "set_guide",
      "unlink_guide",
      "set_guide_stage",
      "clear_working_patch"
    ]),
    characterId: z.string().optional(),
    label: z.string().optional(),
    provider: z.enum(["kakao", "ggg", "steam", "unknown"]).optional(),
    characterPageUrl: z.string().optional(),
    expectedClass: z.string().optional(),
    expectedAscendancy: z.string().optional(),
    league: z.string().optional(),
    guideUrl: z.string().optional(),
    guideVariant: z.string().optional(),
    stage: z.string().optional()
  },
  async (args) => {
    try {
      switch (args.action) {
        case "list": {
          const state = store.loadState();
          return jsonResult(state);
        }
        case "register": {
          if (!args.label?.trim()) {
            throw new Poe2McpError({
              errorCode: "ERR_INVALID_INPUT",
              message: "label is required for register.",
              retryable: false
            });
          }
          const char = await store.registerCharacter({
            label: args.label.trim(),
            provider: args.provider ?? "kakao",
            characterPageUrl: args.characterPageUrl,
            expectedClass: args.expectedClass,
            expectedAscendancy: args.expectedAscendancy,
            league: args.league
          });
          return jsonResult({ character: char, activeCharacterId: char.id });
        }
        case "select": {
          if (!args.characterId) {
            throw new Poe2McpError({
              errorCode: "ERR_CHARACTER_NOT_FOUND",
              message: "characterId is required for select.",
              retryable: false
            });
          }
          const state = await store.selectCharacter(args.characterId);
          return jsonResult({ activeCharacterId: state.activeCharacterId });
        }
        case "unlink": {
          if (!args.characterId) {
            throw new Poe2McpError({
              errorCode: "ERR_CHARACTER_NOT_FOUND",
              message: "characterId is required for unlink.",
              retryable: false
            });
          }
          const state = await store.unlinkCharacter(args.characterId);
          return jsonResult({
            removed: true,
            activeCharacterId: state.activeCharacterId,
            gggRevocationSeparate: true
          });
        }
        case "open_page": {
          const state = store.loadState();
          const char = store.getActiveOrTargetCharacter(state, args.characterId);
          if (!char.characterPageUrl) {
            throw new Poe2McpError({
              errorCode: "ERR_NO_CHARACTER_URL",
              message: "No characterPageUrl is saved for this character.",
              retryable: false
            });
          }
          try {
            const clip = await readWindowsClipboardOnce();
            clipboardHashAtOpen = clip.trim() ? sha256Hex(clip.trim()) : null;
          } catch {
            clipboardHashAtOpen = null;
          }
          const cooldown = await store.checkAndRecordRefreshCooldown(args.characterId);
          const opened = await launchBrowserUrl(char.characterPageUrl);
          return jsonResult({
            opened,
            url: char.characterPageUrl,
            lastRefreshAt: cooldown.lastRefreshAt,
            nextAllowedAt: cooldown.nextAllowedAt,
            cooldownSeconds: cooldown.cooldownSeconds
          });
        }
        case "record_refresh": {
          const cooldown = await store.checkAndRecordRefreshCooldown(args.characterId);
          return jsonResult({ allowed: true, ...cooldown });
        }
        case "set_guide": {
          if (!args.guideUrl) {
            throw new Poe2McpError({
              errorCode: "ERR_INVALID_URL",
              message: "guideUrl is required for set_guide.",
              retryable: false
            });
          }
          const guide = await store.setGuide(args.characterId, args.guideUrl, args.guideVariant);
          return jsonResult({ guide });
        }
        case "unlink_guide": {
          await store.unlinkGuide(args.characterId);
          return jsonResult({ removed: true });
        }
        case "set_guide_stage": {
          const stage = args.stage?.trim();
          if (!stage) {
            throw new Poe2McpError({
              errorCode: "ERR_INVALID_INPUT",
              message: "stage is required for set_guide_stage.",
              retryable: false
            });
          }
          const updated = await store.setGuideStage(args.characterId, stage);
          return jsonResult(updated);
        }
        case "clear_working_patch": {
          const char = await store.clearWorkingPatch(args.characterId);
          return jsonResult({ cleared: true, characterId: char.id });
        }
      }
    } catch (err) {
      return formatError(err);
    }
  }
);

server.tool(
  "poe2_engine",
  "Inspect PoB2 v0.28.0 headless runtime status, install on explicit approval, or read sanitized diagnostics.",
  {
    action: z.enum(["status", "install", "diagnostics"]),
    userApproved: z.boolean().optional()
  },
  async (args) => {
    try {
      if (args.action === "status") {
        const active = store.loadEngineActive();
        return jsonResult({
          installedVersion: active?.version ?? null,
          latestCompatible: ENGINE_MANIFEST_V0_28_0.version,
          activeReady: Boolean(active?.lastSelfTest.passed),
          updateAvailable: active ? active.version !== ENGINE_MANIFEST_V0_28_0.version : true,
          lastSelfTest: active?.lastSelfTest ?? null
        });
      }
      if (args.action === "diagnostics") {
        const active = store.loadEngineActive();
        return jsonResult({
          engineReady: Boolean(active?.lastSelfTest.passed),
          installedVersion: active?.version ?? null,
          recentEvents: store.readDiagnostics()
        });
      }
      if (!args.userApproved) {
        throw new Poe2McpError({
          errorCode: "ERR_USER_APPROVAL_REQUIRED",
          message: "Explicit user approval (userApproved: true) is required before downloading PoB2 v0.28.0.",
          retryable: false
        });
      }
      let installMeta: EngineInstallMeta | undefined;
      const active = await installEngine(store, {
        manifest: ENGINE_MANIFEST_V0_28_0,
        onResultMeta: (meta) => {
          installMeta = meta;
        },
        runSelfTest: async (stagingDir) => {
          const tempWorker = new WarmLuaWorker();
          try {
            const summary = await getCalculatedSummary(
              tempWorker,
              stagingDir,
              SELFTEST_POE2_XML,
              BATCH_SIM_TIMEOUT_MS
            );
            const ringSim = await simulateBatchChanges(tempWorker, stagingDir, SELFTEST_POE2_XML, [
              {
                kind: "item_swap",
                candidateId: "selftest_iron_ring",
                slot: "Ring 1",
                source: {
                  rawItemText: "Rarity: NORMAL\nIron Ring\nImplicits: 0\n+50 to maximum Life"
                }
              }
            ]);
            return {
              passed:
                summary.defense.life > 0 &&
                !ringSim[0]?.error &&
                ringSim[0]?.currentConfigDelta?.lifeDelta === 50,
              missingNodeCount: ENGINE_MANIFEST_V0_28_0.knownMissingNodeIds.length
            };
          } finally {
            await tempWorker.dispose();
          }
        }
      });
      return jsonResult({
        installedVersion: active.version,
        selfTestPassed: active.lastSelfTest.passed,
        subsetSha256: active.subsetSha256,
        ...(installMeta
          ? {
              downloadMode: installMeta.downloadMode,
              rangeRequests: installMeta.rangeRequests,
              downloadedBytes: installMeta.downloadedBytes,
              extractedFileCount: installMeta.extractedFileCount
            }
          : {}),
        lastSelfTest: active.lastSelfTest
      });
    } catch (err) {
      return formatError(err);
    }
  }
);

server.tool(
  "poe2_import_pob",
  "Import and validate a PoE2 PoB code from clipboard, local file, or inline fallback, or confirm a pending snapshot.",
  {
    target: z.enum(["character", "guide"]).default("character"),
    characterId: z.string().optional(),
    mode: z.enum(["clipboard", "file", "inline"]).default("clipboard"),
    path: z.string().optional(),
    code: z.string().optional(),
    confirmHash: z.string().optional(),
    confirmMismatch: z.boolean().optional()
  },
  async (args) => {
    const startMs = Date.now();
    try {
      let state = store.loadState();

      if (args.confirmHash) {
        const char = store.getActiveOrTargetCharacter(state, args.characterId);
        const promoted = await store.confirmPendingSnapshot(char.id, args.confirmHash);
        const inferred = inferFromSnapshotXml(store.readSnapshotXml(char.id, promoted.contentHash));
        const profileDriftWarning = detectProfileDrift(
          char.buildProfile,
          promoted.ascendancy,
          inferred?.mainSkill
        );
        const res: ImportPobResult = {
          status: "updated",
          characterId: char.id,
          contentHash: promoted.contentHash,
          sourceUpdatedAt: promoted.sourceUpdatedAt,
          localReadAt: promoted.localReadAt,
          identityStatus: promoted.identityStatus,
          stale: false,
          class: promoted.class,
          ascendancy: promoted.ascendancy,
          level: promoted.level,
          missingFields: promoted.missingFields,
          ...(profileDriftWarning ? { profileDriftWarning } : {})
        };
        return jsonResult(res);
      }

      let rawCode = "";
      if (args.mode === "clipboard") {
        rawCode = await readWindowsClipboardOnce();
      } else if (args.mode === "file") {
        if (!args.path) {
          throw new Poe2McpError({
            errorCode: "ERR_FILE_READ_FAILED",
            message: "File path is required when mode is 'file'.",
            retryable: false
          });
        }
        rawCode = readLocalPobFile(args.path);
      } else {
        rawCode = args.code ?? "";
      }

      if (args.target === "guide") {
        const char = store.getActiveOrTargetCharacter(state, args.characterId);
        let parsed;
        try {
          parsed = await decodePobCode(rawCode);
        } catch (err) {
          const code = err instanceof Poe2McpError ? err.envelope.errorCode : "ERR_INVALID_XML";
          store.appendDiagnostic({
            stage: "import_pob_guide",
            durationMs: Date.now() - startMs,
            errorCode: code,
            version: "0.2.0"
          });
          throw err;
        }

        const nowIso = new Date().toISOString();
        const prevGuideXml = char.guide?.snapshotHash
          ? store.readSnapshotXml(char.id, char.guide.snapshotHash)
          : null;
        const prevGuideParsed = prevGuideXml ? parseAndValidatePobXml(prevGuideXml) : undefined;
        const diffSummary = computeInMemoryDiff(prevGuideParsed, parsed);

        if (char.guide?.snapshotHash && char.guide.snapshotHash === parsed.contentHash) {
          const currentClipHash = rawCode.trim() ? sha256Hex(rawCode.trim()) : null;
          let unchangedReason: "clipboard_unchanged" | "source_unchanged" | "unknown" = "unknown";
          if (args.mode === "clipboard" && clipboardHashAtOpen && currentClipHash) {
            unchangedReason =
              currentClipHash === clipboardHashAtOpen ? "clipboard_unchanged" : "source_unchanged";
          }
          const res: ImportPobResult = {
            status: "unchanged",
            characterId: char.id,
            contentHash: parsed.contentHash,
            unchangedReason,
            sourceUpdatedAt: parsed.sourceUpdatedAt,
            localReadAt: nowIso,
            identityStatus: "user-confirmed",
            stale: char.stale,
            class: parsed.className,
            ascendancy: parsed.ascendancyName,
            level: parsed.level,
            missingFields: parsed.missingFields
          };
          return jsonResult(res);
        }

        await store.writeImmutableSnapshot(char.id, parsed.contentHash, parsed.canonicalXml);
        await store.setGuideSnapshot(char.id, parsed.contentHash, nowIso);
        const res: ImportPobResult = {
          status: "updated",
          characterId: char.id,
          contentHash: parsed.contentHash,
          sourceUpdatedAt: parsed.sourceUpdatedAt,
          localReadAt: nowIso,
          identityStatus: "user-confirmed",
          stale: char.stale,
          class: parsed.className,
          ascendancy: parsed.ascendancyName,
          level: parsed.level,
          diffSummary,
          missingFields: parsed.missingFields
        };
        return jsonResult(res);
      }

      if (!args.characterId && !state.activeCharacterId) {
        await store.registerCharacter({ label: "Direct PoB Character", provider: "unknown" });
        state = store.loadState();
      }

      const char = store.getActiveOrTargetCharacter(state, args.characterId);

      let parsed;
      try {
        parsed = await decodePobCode(rawCode, {
          className: char.expectedClass,
          ascendancyName: char.expectedAscendancy,
          confirmMismatch: args.confirmMismatch
        });
      } catch (err) {
        const code = err instanceof Poe2McpError ? err.envelope.errorCode : "ERR_INVALID_XML";
        await store.markStale(char.id, code);
        store.appendDiagnostic({
          stage: "import_pob",
          durationMs: Date.now() - startMs,
          errorCode: code,
          version: "0.2.0"
        });
        throw err;
      }

      const nowIso = new Date().toISOString();
      const prevXml = char.activeSnapshot
        ? store.readSnapshotXml(char.id, char.activeSnapshot.contentHash)
        : null;
      const prevParsed = prevXml ? parseAndValidatePobXml(prevXml) : undefined;
      const diffSummary = computeInMemoryDiff(prevParsed, parsed);

      if (char.activeSnapshot && char.activeSnapshot.contentHash === parsed.contentHash) {
        const currentClipHash = rawCode.trim() ? sha256Hex(rawCode.trim()) : null;
        let unchangedReason: "clipboard_unchanged" | "source_unchanged" | "unknown" = "unknown";
        if (args.mode === "clipboard" && clipboardHashAtOpen && currentClipHash) {
          unchangedReason =
            currentClipHash === clipboardHashAtOpen ? "clipboard_unchanged" : "source_unchanged";
        }
        const res: ImportPobResult = {
          status: "unchanged",
          characterId: char.id,
          contentHash: parsed.contentHash,
          unchangedReason,
          sourceUpdatedAt: parsed.sourceUpdatedAt,
          localReadAt: nowIso,
          identityStatus: char.activeSnapshot.identityStatus,
          stale: char.stale,
          class: parsed.className,
          ascendancy: parsed.ascendancyName,
          level: parsed.level,
          missingFields: parsed.missingFields
        };
        return jsonResult(res);
      }

      await store.writeImmutableSnapshot(char.id, parsed.contentHash, parsed.canonicalXml);
      const meta: SnapshotMeta = {
        contentHash: parsed.contentHash,
        sourceUpdatedAt: parsed.sourceUpdatedAt,
        localReadAt: nowIso,
        identityStatus: parsed.identityStatus,
        missingFields: parsed.missingFields,
        class: parsed.className,
        ascendancy: parsed.ascendancyName,
        level: parsed.level
      };

      if (parsed.identityStatus === "unconfirmed") {
        await store.stagePendingSnapshot(char.id, meta);
        const res: ImportPobResult = {
          status: "pending_confirmation",
          characterId: char.id,
          pendingHash: parsed.contentHash,
          sourceUpdatedAt: parsed.sourceUpdatedAt,
          localReadAt: nowIso,
          identityStatus: "unconfirmed",
          stale: char.stale,
          class: parsed.className,
          ascendancy: parsed.ascendancyName,
          level: parsed.level,
          diffSummary,
          missingFields: parsed.missingFields
        };
        return jsonResult(res);
      }

      await store.commitActiveSnapshot(char.id, meta);
      const profileDriftWarning = detectProfileDrift(
        char.buildProfile,
        parsed.ascendancyName,
        getMainSkillFromParsed(parsed)
      );
      const res: ImportPobResult = {
        status: "updated",
        characterId: char.id,
        contentHash: parsed.contentHash,
        sourceUpdatedAt: parsed.sourceUpdatedAt,
        localReadAt: nowIso,
        identityStatus: parsed.identityStatus,
        stale: false,
        class: parsed.className,
        ascendancy: parsed.ascendancyName,
        level: parsed.level,
        diffSummary,
        missingFields: parsed.missingFields,
        ...(profileDriftWarning ? { profileDriftWarning } : {})
      };
      return jsonResult(res);
    } catch (err) {
      return formatError(err);
    }
  }
);

server.tool(
  "poe2_get_build_summary",
  "Return structured, PII-redacted character or guide build summary and freshness metadata.",
  {
    target: z.enum(["character", "guide"]).default("character"),
    characterId: z.string().optional(),
    sections: z.array(z.enum(["items", "skills", "passives", "offense", "defense", "config"])).optional(),
    itemSetId: z.string().optional(),
    skillSetId: z.string().optional(),
    specIndex: z.number().int().positive().optional(),
    useWorkingPatch: z.boolean().optional(),
    compareGuidePassives: z.boolean().optional()
  },
  async (args) => {
    try {
      const state = store.loadState();
      const char = store.getActiveOrTargetCharacter(state, args.characterId);
      let xml: string | null;
      let freshness: BuildSummaryResult["freshness"];
      let missingFields: string[];

      if (args.target === "guide") {
        if (!char.guide?.snapshotHash) {
          throw new Poe2McpError({
            errorCode: "ERR_NO_SNAPSHOT",
            message: char.guide
              ? "Attached guide is web_url_only and has no imported PoB2 snapshot. Import a guide PoB2 code via poe2_import_pob(target='guide') or read guideUrl directly."
              : "No guide is attached for this character.",
            retryable: false
          });
        }
        xml = store.readSnapshotXml(char.id, char.guide.snapshotHash);
        if (!xml) {
          throw new Poe2McpError({
            errorCode: "ERR_NO_SNAPSHOT",
            message: "Guide snapshot XML file is missing from local store.",
            retryable: false
          });
        }
        const parsedGuideMeta = parseAndValidatePobXml(xml);
        freshness = {
          sourceUpdatedAt: null,
          localReadAt: char.guide.attachedAt,
          stale: false,
          identityStatus: "user-confirmed"
        };
        missingFields = [...parsedGuideMeta.missingFields];
      } else {
        if (!char.activeSnapshot) {
          throw new Poe2McpError({
            errorCode: "ERR_NO_SNAPSHOT",
            message: "No active snapshot exists for this character. Import a PoB code first.",
            retryable: false
          });
        }
        const usePatch = args.useWorkingPatch ?? true;
        xml =
          usePatch && char.workingPatchXmlHash
            ? (store.readSnapshotXml(char.id, char.workingPatchXmlHash) ??
              store.readSnapshotXml(char.id, char.activeSnapshot.contentHash))
            : store.readSnapshotXml(char.id, char.activeSnapshot.contentHash);
        if (!xml) {
          throw new Poe2McpError({
            errorCode: "ERR_NO_SNAPSHOT",
            message: "Snapshot XML file is missing from local store.",
            retryable: false
          });
        }
        freshness = {
          sourceUpdatedAt: char.activeSnapshot.sourceUpdatedAt,
          localReadAt: char.activeSnapshot.localReadAt,
          stale: char.stale,
          identityStatus: char.activeSnapshot.identityStatus
        };
        missingFields = [...char.activeSnapshot.missingFields];
      }

      const parsed = parseAndValidatePobXml(xml, undefined, {
        itemSetId: args.itemSetId,
        skillSetId: args.skillSetId,
        specIndex: args.specIndex
      });
      const requested = new Set(args.sections ?? ["items", "skills", "passives", "config"]);
      const versionWarning = checkTreeVersionWarning(parsed.treeVersion);

      const result: BuildSummaryResult = {
        target: args.target,
        freshness,
        missingFields,
        presets: parsed.availablePresets,
        ...(versionWarning ? { versionWarning } : {})
      };

      if (requested.has("items")) result.items = parsed.itemsBySlot;
      if (requested.has("skills")) result.skills = parsed.skills;
      if (requested.has("passives")) {
        result.passives = {
          allocatedCount: parsed.allocatedNodesCount,
          allocatedNodeIds: parsed.allocatedNodeIds,
          keystones: [],
          ascendancyNodes: []
        };
      }
      if (requested.has("config")) {
        result.config = {
          ...(parsed.enemyLevel !== undefined ? { enemyLevel: parsed.enemyLevel } : {}),
          activeBuffs: parsed.configBuffs
        };
      }

      const needsEngine = requested.has("offense") || requested.has("defense");
      const wantsPassives = requested.has("passives");

      if (needsEngine) {
        const engineDir = getReadyEngineDir();
        const calc = await getCalculatedSummary(luaWorker, engineDir, xml);
        if (requested.has("offense")) result.offense = calc.offense;
        if (requested.has("defense")) result.defense = calc.defense;
        if (calc.attributes) {
          result.attributes = calc.attributes;
        }
        if (calc.spirit && (calc.spirit.used !== undefined || calc.spirit.max !== undefined)) {
          result.config = {
            ...(result.config ?? {
              ...(parsed.enemyLevel !== undefined ? { enemyLevel: parsed.enemyLevel } : {}),
              activeBuffs: parsed.configBuffs
            }),
            ...(calc.spirit.used !== undefined ? { spiritUsed: calc.spirit.used } : {}),
            ...(calc.spirit.max !== undefined ? { spiritMax: calc.spirit.max } : {})
          };
        }
        if (wantsPassives && result.passives && calc.passives) {
          result.passives.keystones = calc.passives.keystones;
          result.passives.ascendancyNodes = calc.passives.ascendancyNodes;
          result.passives.notables = calc.passives.notables;
          result.passives.nodeDetails = calc.passives.nodeDetails;
        }
      } else if (wantsPassives) {
        const engineDir = tryGetReadyEngineDir();
        if (engineDir) {
          const calc = await getCalculatedSummary(luaWorker, engineDir, xml);
          if (result.passives && calc.passives) {
            result.passives.keystones = calc.passives.keystones;
            result.passives.ascendancyNodes = calc.passives.ascendancyNodes;
            result.passives.notables = calc.passives.notables;
            result.passives.nodeDetails = calc.passives.nodeDetails;
          }
        } else if (!result.missingFields.includes("passive_node_names_require_engine")) {
          result.missingFields.push("passive_node_names_require_engine");
        }
      }

      if (args.compareGuidePassives && args.target === "character" && char.guide?.snapshotHash) {
        const guideXml = store.readSnapshotXml(char.id, char.guide.snapshotHash);
        if (guideXml) {
          const guideParsed = parseAndValidatePobXml(guideXml);
          const charNodeSet = new Set(parsed.allocatedNodeIds);
          const missingFromGuideNodeIds = guideParsed.allocatedNodeIds.filter((id) => !charNodeSet.has(id));
          if (!result.passives) {
            result.passives = {
              allocatedCount: parsed.allocatedNodesCount,
              allocatedNodeIds: parsed.allocatedNodeIds,
              keystones: [],
              ascendancyNodes: []
            };
          }
          result.passives.missingFromGuideNodeIds = missingFromGuideNodeIds;
        }
      }

      return jsonResult(result);
    } catch (err) {
      return formatError(err);
    }
  }
);

const atomicSimChangeSchema = z.union([
  z.object({
    kind: z.literal("item_swap"),
    candidateId: z.string(),
    slot: z.string(),
    source: z.union([
      z.object({ guideItemId: z.string() }),
      z.object({ rawItemText: z.string() }),
      z.object({ clipboard: z.literal(true) })
    ])
  }),
  z.object({
    kind: z.literal("passive_delta"),
    candidateId: z.string(),
    addNodeIds: z.array(z.number()).optional(),
    removeNodeIds: z.array(z.number()).optional()
  }),
  z.object({
    kind: z.literal("skill_change"),
    candidateId: z.string(),
    socketGroupIndex: z.number().int().positive().optional(),
    setMainSocketGroup: z.number().int().positive().optional(),
    addSupports: z
      .array(
        z.object({
          nameSpec: z.string(),
          level: z.number().int().positive().optional(),
          quality: z.number().int().min(0).optional()
        })
      )
      .optional(),
    removeSupports: z.array(z.string()).optional(),
    replaceGem: z
      .object({
        from: z.string(),
        to: z.string(),
        level: z.number().int().positive().optional(),
        quality: z.number().int().min(0).optional()
      })
      .optional()
  }),
  z.object({
    kind: z.literal("config_change"),
    candidateId: z.string(),
    inputs: z.array(
      z.object({
        name: z.string(),
        boolean: z.boolean().optional(),
        number: z.number().optional(),
        string: z.string().optional()
      })
    )
  })
]);

const simChangeSchema = z.union([
  atomicSimChangeSchema,
  z.object({
    kind: z.literal("composite"),
    candidateId: z.string(),
    steps: z.array(atomicSimChangeSchema).min(1)
  })
]);

server.tool(
  "poe2_simulate_change",
  "Run isolated batch delta simulations (max 10 candidates) via the headless PoB2 worker.",
  {
    characterId: z.string().optional(),
    changes: z.array(simChangeSchema).max(10),
    compareGuide: z.boolean().optional(),
    applyAsWorkingPatch: z.boolean().optional(),
    useWorkingPatch: z.boolean().optional()
  },
  async (args) => {
    try {
      const engineDir = getReadyEngineDir();
      const state = store.loadState();
      const char = store.getActiveOrTargetCharacter(state, args.characterId);
      if (!char.activeSnapshot) {
        throw new Poe2McpError({
          errorCode: "ERR_NO_SNAPSHOT",
          message: "No active snapshot exists for this character. Import a PoB code first.",
          retryable: false
        });
      }
      const usePatch = args.useWorkingPatch ?? true;
      const baseXml =
        usePatch && char.workingPatchXmlHash
          ? (store.readSnapshotXml(char.id, char.workingPatchXmlHash) ??
            store.readSnapshotXml(char.id, char.activeSnapshot.contentHash))
          : store.readSnapshotXml(char.id, char.activeSnapshot.contentHash);
      if (!baseXml) {
        throw new Poe2McpError({
          errorCode: "ERR_NO_SNAPSHOT",
          message: "Snapshot XML file is missing from local store.",
          retryable: false
        });
      }
      const guideXml =
        args.compareGuide && char.guide?.snapshotHash
          ? (store.readSnapshotXml(char.id, char.guide.snapshotHash) ?? undefined)
          : undefined;
      const resolvedChanges = await resolveClipboardChanges(args.changes);
      const results = await simulateBatchChanges(luaWorker, engineDir, baseXml, resolvedChanges, guideXml);
      if (args.applyAsWorkingPatch) {
        if (resolvedChanges.length !== 1 || results[0]?.error) {
          throw new Poe2McpError({
            errorCode: "ERR_INVALID_INPUT",
            message: "applyAsWorkingPatch requires exactly 1 successful simulation change.",
            retryable: false
          });
        }
        const mutatedXml = applySimChangeToXml(baseXml, resolvedChanges[0], guideXml);
        const patchHash = sha256Hex(mutatedXml);
        await store.writeImmutableSnapshot(char.id, patchHash, mutatedXml);
        await store.setWorkingPatch(char.id, patchHash);
        return jsonResult({ characterId: char.id, results, workingPatchHash: patchHash });
      }
      return jsonResult({ characterId: char.id, results });
    } catch (err) {
      return formatError(err);
    }
  }
);

async function main() {
  cleanupStaleStaging(store.engineDir);
  process.on("SIGINT", () => {
    luaWorker.dispose();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    luaWorker.dispose();
    process.exit(0);
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal poe2-mcp server error:", err);
  process.exit(1);
});
