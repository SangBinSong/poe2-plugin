import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { cleanupStaleStaging, type EngineInstallMeta, installEngine } from "./engine-installer.js";
import { ENGINE_MANIFEST_V0_28_0 } from "./engine-manifest.js";
import { BATCH_SIM_TIMEOUT_MS, getCalculatedSummary, simulateBatchChanges, WarmLuaWorker } from "./lua-worker.js";
import {
  computeInMemoryDiff,
  decodePobCode,
  MAX_RAW_POB_BYTES,
  parseAndValidatePobXml,
  sha256Hex
} from "./pob-codec.js";
import { LocalStateStore, validatePoeNinjaUrl } from "./state-store.js";
import {
  BuildSummaryResult,
  ImportPobResult,
  McpErrorEnvelope,
  Poe2McpError,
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
  version: "0.1.0"
});

server.tool(
  "poe2_character",
  "Manage PoE2 character slots, poe.ninja shortcuts, and attached build guide URLs.",
  {
    action: z.enum(["list", "register", "select", "unlink", "open_page", "set_guide", "unlink_guide"]),
    characterId: z.string().optional(),
    label: z.string().optional(),
    provider: z.enum(["kakao", "ggg", "steam", "unknown"]).optional(),
    characterPageUrl: z.string().optional(),
    expectedClass: z.string().optional(),
    expectedAscendancy: z.string().optional(),
    league: z.string().optional(),
    guideUrl: z.string().optional(),
    guideVariant: z.string().optional()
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
          const opened = await launchBrowserUrl(char.characterPageUrl);
          return jsonResult({ opened, url: char.characterPageUrl });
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
          missingFields: promoted.missingFields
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
            version: "0.1.0"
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
          version: "0.1.0"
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
        missingFields: parsed.missingFields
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
    sections: z.array(z.enum(["items", "skills", "passives", "offense", "defense", "config"])).optional()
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
        missingFields = parsedGuideMeta.missingFields;
      } else {
        if (!char.activeSnapshot) {
          throw new Poe2McpError({
            errorCode: "ERR_NO_SNAPSHOT",
            message: "No active snapshot exists for this character. Import a PoB code first.",
            retryable: false
          });
        }
        xml = store.readSnapshotXml(char.id, char.activeSnapshot.contentHash);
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
        missingFields = char.activeSnapshot.missingFields;
      }

      const parsed = parseAndValidatePobXml(xml);
      const requested = new Set(args.sections ?? ["items", "skills", "passives", "config"]);

      const result: BuildSummaryResult = {
        target: args.target,
        freshness,
        missingFields
      };

      if (requested.has("items")) result.items = parsed.itemsBySlot;
      if (requested.has("skills")) result.skills = parsed.skills;
      if (requested.has("passives")) {
        result.passives = {
          allocatedCount: parsed.allocatedNodesCount,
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
      if (requested.has("offense") || requested.has("defense")) {
        const engineDir = getReadyEngineDir();
        const calc = await getCalculatedSummary(luaWorker, engineDir, xml);
        if (requested.has("offense")) result.offense = calc.offense;
        if (requested.has("defense")) result.defense = calc.defense;
      }
      return jsonResult(result);
    } catch (err) {
      return formatError(err);
    }
  }
);

server.tool(
  "poe2_simulate_change",
  "Run isolated batch delta simulations (max 10 candidates) via the headless PoB2 worker.",
  {
    characterId: z.string().optional(),
    changes: z
      .array(
        z.union([
          z.object({
            kind: z.literal("item_swap"),
            candidateId: z.string(),
            slot: z.string(),
            source: z.union([
              z.object({ guideItemId: z.string() }),
              z.object({ rawItemText: z.string() })
            ])
          }),
          z.object({
            kind: z.literal("passive_delta"),
            candidateId: z.string(),
            addNodeIds: z.array(z.number()).optional(),
            removeNodeIds: z.array(z.number()).optional()
          })
        ])
      )
      .max(10),
    compareGuide: z.boolean().optional()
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
      const xml = store.readSnapshotXml(char.id, char.activeSnapshot.contentHash);
      if (!xml) {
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
      const results = await simulateBatchChanges(luaWorker, engineDir, xml, args.changes, guideXml);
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
