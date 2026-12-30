import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  BuildContextResult,
  BuildCoreLogic,
  BuildProfile,
  BuildProfileInput,
  BuildSourceKind,
  CharacterRecord,
  EngineActiveFile,
  EvidenceMode,
  GuideRef,
  InferredSnapshotProfile,
  Poe2McpError,
  POE_NINJA_REFRESH_COOLDOWN_MS,
  PROFILE_RETRY_COOLDOWN_MS,
  PROFILE_TTL_MS,
  ProviderKind,
  RefreshCooldownStatus,
  SnapshotMeta,
  StateFile,
  TransitionTarget
} from "./types.js";
import { sha256Hex } from "./pob-codec.js";

const RETRY_DELAYS_MS = [20, 40, 80, 120, 200];
const MAX_DIAGNOSTICS_LINES = 200;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const inProcessQueues = new Map<string, Promise<void>>();

function getLockEndpoint(normalizedLockKey: string): string {
  const hash = sha256Hex(normalizedLockKey).slice(0, 32);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\poe2-mcp-lock-${hash}`;
  }
  return path.join(os.tmpdir(), `poe2-mcp-lock-${hash}.sock`);
}

function isStaleUnixSocket(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(endpoint);
    let settled = false;
    const finish = (stale: boolean) => {
      if (settled) return;
      settled = true;
      socket.removeListener("connect", onConnect);
      socket.removeListener("error", onError);
      socket.destroy();
      resolve(stale);
    };
    const onConnect = () => finish(false);
    const onError = (err: NodeJS.ErrnoException) => {
      finish(err.code === "ECONNREFUSED" || err.code === "ENOENT");
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

function tryBindLock(endpoint: string): Promise<{ server: net.Server } | { busy: true; code: string }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.destroy();
    });
    const onError = (err: NodeJS.ErrnoException) => {
      server.removeListener("listening", onListening);
      try {
        server.close();
      } catch {
        // ignore close failure on unsuccessful bind
      }
      if (err.code === "EADDRINUSE" || err.code === "EACCES" || err.code === "EEXIST") {
        resolve({ busy: true, code: err.code });
      } else {
        reject(err);
      }
    };
    const onListening = () => {
      server.removeListener("error", onError);
      server.on("error", () => {
        // ignore transient server errors while lock is held
      });
      resolve({ server });
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(endpoint);
  });
}

async function tryListenLock(endpoint: string): Promise<net.Server | null> {
  const first = await tryBindLock(endpoint);
  if ("server" in first) {
    return first.server;
  }
  if (process.platform !== "win32" && (first.code === "EADDRINUSE" || first.code === "EEXIST")) {
    const stale = await isStaleUnixSocket(endpoint);
    if (stale) {
      try {
        fs.unlinkSync(endpoint);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          return null;
        }
      }
      const retry = await tryBindLock(endpoint);
      if ("server" in retry) {
        return retry.server;
      }
    }
  }
  return null;
}

async function withOsLock<T>(
  lockFilePath: string,
  fn: () => Promise<T> | T,
  timeoutMs: number = DEFAULT_LOCK_TIMEOUT_MS
): Promise<T> {
  const normalizedKey = path.resolve(lockFilePath).toLowerCase();
  fs.mkdirSync(path.dirname(lockFilePath), { recursive: true });
  fs.closeSync(fs.openSync(lockFilePath, "a"));

  const endpoint = getLockEndpoint(normalizedKey);
  const deadline = Date.now() + timeoutMs;
  const previous = inProcessQueues.get(normalizedKey) ?? Promise.resolve();

  let releaseQueue!: () => void;
  const currentQueue = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  inProcessQueues.set(normalizedKey, previous.then(() => currentQueue));

  const waitOutcome = await Promise.race([
    previous.then(() => "ready" as const),
    sleep(Math.max(0, deadline - Date.now())).then(() => "timeout" as const)
  ]);
  if (waitOutcome === "timeout") {
    releaseQueue();
    if (inProcessQueues.get(normalizedKey) === currentQueue) {
      inProcessQueues.delete(normalizedKey);
    }
    throw new Poe2McpError({
      errorCode: "ERR_STATE_LOCK_TIMEOUT",
      message: `Timed out acquiring lock ${path.basename(lockFilePath)} after ${timeoutMs}ms.`,
      retryable: true
    });
  }

  let server: net.Server | null = null;
  try {
    while (true) {
      server = await tryListenLock(endpoint);
      if (server) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Poe2McpError({
          errorCode: "ERR_STATE_LOCK_TIMEOUT",
          message: `Timed out acquiring lock ${path.basename(lockFilePath)} after ${timeoutMs}ms.`,
          retryable: true
        });
      }
      const backoff = Math.min(remaining, 30 + Math.floor(Math.random() * 40));
      await sleep(backoff);
    }
    return await fn();
  } finally {
    if (server) {
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
      });
      if (process.platform !== "win32") {
        try {
          fs.unlinkSync(endpoint);
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            // ignore unexpected unlink error during lock release
          }
        }
      }
    }
    releaseQueue();
    if (inProcessQueues.get(normalizedKey) === currentQueue) {
      inProcessQueues.delete(normalizedKey);
    }
  }
}

export function getPoe2McpHome(): string {
  if (process.env.POE2_MCP_HOME?.trim()) {
    return path.resolve(process.env.POE2_MCP_HOME.trim());
  }
  const localAppData = process.env.LOCALAPPDATA ?? path.join(process.env.USERPROFILE ?? ".", "AppData", "Local");
  return path.join(localAppData, "poe2-mcp");
}

export function validatePoeNinjaUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_URL",
      message: "Invalid URL format.",
      retryable: false
    });
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || (host !== "poe.ninja" && host !== "www.poe.ninja")) {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_URL",
      message: "Only https://poe.ninja URLs are allowed for character pages.",
      retryable: false
    });
  }
  return parsed.toString();
}

export function validateGuideUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_URL",
      message: "Invalid guide URL.",
      retryable: false
    });
  }
  if (parsed.protocol !== "https:") {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_URL",
      message: "Guide URL must use https://.",
      retryable: false
    });
  }
  return parsed.toString();
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function atomicWriteFile(targetPath: string, content: string | Buffer): Promise<void> {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID()}`;
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }
}

const VALID_SOURCE_KINDS = new Set<BuildSourceKind>([
  "web_guide",
  "pob_guide",
  "self_made",
  "web_recommended"
]);

function assertBoundedString(value: unknown, field: string, maxLen: number, required: boolean): string | undefined {
  if (value === undefined || value === null) {
    if (required) {
      throw new Poe2McpError({
        errorCode: "ERR_INVALID_INPUT",
        message: `${field} is required.`,
        retryable: false
      });
    }
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_INPUT",
      message: `${field} must be a string.`,
      retryable: false
    });
  }
  const trimmed = value.trim();
  if (required && !trimmed) {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_INPUT",
      message: `${field} must be a non-empty string.`,
      retryable: false
    });
  }
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.length > maxLen) {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_INPUT",
      message: `${field} exceeds maximum length of ${maxLen} characters.`,
      retryable: false
    });
  }
  return trimmed;
}

function assertBoundedStringArray(value: unknown, field: string, maxItems = 20, maxItemLen = 120): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_INPUT",
      message: `${field} must be an array of strings.`,
      retryable: false
    });
  }
  if (value.length > maxItems) {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_INPUT",
      message: `${field} exceeds maximum of ${maxItems} items.`,
      retryable: false
    });
  }
  const result: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = assertBoundedString(value[i], `${field}[${i}]`, maxItemLen, true)!;
    result.push(item);
  }
  return result;
}

function sanitizeCheckError(raw: string | undefined): string {
  const cleaned = (raw ?? "web_check_failed").replace(/[\r\n\t]+/g, " ").trim();
  if (!cleaned) return "web_check_failed";
  return cleaned.length > 240 ? cleaned.slice(0, 240) : cleaned;
}

export function validateBuildProfileInput(input: BuildProfileInput): BuildProfileInput {
  if (!input || typeof input !== "object") {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_INPUT",
      message: "Build profile input must be an object.",
      retryable: false
    });
  }
  if (!VALID_SOURCE_KINDS.has(input.sourceKind)) {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_INPUT",
      message: `Invalid sourceKind: ${String(input.sourceKind)}.`,
      retryable: false
    });
  }
  const buildName = assertBoundedString(input.buildName, "buildName", 120, true)!;
  const charClass = assertBoundedString(input.class, "class", 64, true)!;
  const ascendancy = assertBoundedString(input.ascendancy, "ascendancy", 64, false);
  const mainSkill = assertBoundedString(input.mainSkill, "mainSkill", 120, true)!;
  const guideVariant = assertBoundedString(input.guideVariant, "guideVariant", 120, false);
  const stage = assertBoundedString(input.stage, "stage", 120, false);
  const gamePatch = assertBoundedString(input.gamePatch, "gamePatch", 32, false);
  const notes = assertBoundedString(input.notes, "notes", 2000, false);
  const guideUrl = input.guideUrl !== undefined && input.guideUrl.trim() !== ""
    ? validateGuideUrl(input.guideUrl.trim())
    : undefined;

  if (!input.coreLogic || typeof input.coreLogic !== "object") {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_INPUT",
      message: "coreLogic is required.",
      retryable: false
    });
  }
  const summary = assertBoundedString(input.coreLogic.summary, "coreLogic.summary", 2000, true)!;
  const coreLogic: BuildCoreLogic = { summary };

  if (input.coreLogic.minLevel !== undefined) {
    if (!Number.isInteger(input.coreLogic.minLevel) || input.coreLogic.minLevel < 1 || input.coreLogic.minLevel > 100) {
      throw new Poe2McpError({
        errorCode: "ERR_INVALID_INPUT",
        message: "coreLogic.minLevel must be an integer between 1 and 100.",
        retryable: false
      });
    }
    coreLogic.minLevel = input.coreLogic.minLevel;
  }
  const requiredAscendancy = assertBoundedString(
    input.coreLogic.requiredAscendancy,
    "coreLogic.requiredAscendancy",
    64,
    false
  );
  if (requiredAscendancy) coreLogic.requiredAscendancy = requiredAscendancy;

  const requiredSkills = assertBoundedStringArray(input.coreLogic.requiredSkills, "coreLogic.requiredSkills");
  if (requiredSkills) coreLogic.requiredSkills = requiredSkills;

  const requiredKeystones = assertBoundedStringArray(input.coreLogic.requiredKeystones, "coreLogic.requiredKeystones");
  if (requiredKeystones) coreLogic.requiredKeystones = requiredKeystones;

  const requiredUniques = assertBoundedStringArray(input.coreLogic.requiredUniques, "coreLogic.requiredUniques");
  if (requiredUniques) coreLogic.requiredUniques = requiredUniques;

  if (input.coreLogic.minSpirit !== undefined) {
    if (typeof input.coreLogic.minSpirit !== "number" || Number.isNaN(input.coreLogic.minSpirit) || input.coreLogic.minSpirit < 0) {
      throw new Poe2McpError({
        errorCode: "ERR_INVALID_INPUT",
        message: "coreLogic.minSpirit must be a non-negative number.",
        retryable: false
      });
    }
    coreLogic.minSpirit = input.coreLogic.minSpirit;
  }

  if (input.coreLogic.minAttributes !== undefined) {
    const attrs: NonNullable<BuildCoreLogic["minAttributes"]> = {};
    for (const key of ["str", "dex", "int"] as const) {
      const val = input.coreLogic.minAttributes[key];
      if (val !== undefined) {
        if (typeof val !== "number" || Number.isNaN(val) || val < 0) {
          throw new Poe2McpError({
            errorCode: "ERR_INVALID_INPUT",
            message: `coreLogic.minAttributes.${key} must be a non-negative number.`,
            retryable: false
          });
        }
        attrs[key] = val;
      }
    }
    if (Object.keys(attrs).length > 0) {
      coreLogic.minAttributes = attrs;
    }
  }

  return {
    buildName,
    sourceKind: input.sourceKind,
    class: charClass,
    ...(ascendancy ? { ascendancy } : {}),
    mainSkill,
    coreLogic,
    ...(guideUrl ? { guideUrl } : {}),
    ...(guideVariant ? { guideVariant } : {}),
    ...(stage ? { stage } : {}),
    ...(gamePatch ? { gamePatch } : {}),
    ...(notes ? { notes } : {})
  };
}

export function computeBuildContext(
  char: CharacterRecord | null,
  inferredFromSnapshot?: InferredSnapshotProfile,
  nowMs: number = Date.now()
): BuildContextResult {
  if (!char) {
    return {
      activeCharacterId: null,
      buildProfile: null,
      transitionTarget: null,
      hasSnapshot: false,
      needsProfileSetup: true,
      profileStale: false,
      profileAgeHours: null,
      checkRecentlyFailed: false,
      hasTransitionTarget: false,
      evidenceMode: "guide_text_only"
    };
  }

  const buildProfile = char.buildProfile ?? null;
  const transitionTarget = char.transitionTarget ?? null;
  const hasSnapshot = Boolean(char.activeSnapshot);
  const needsProfileSetup = !buildProfile;
  const hasTransitionTarget = Boolean(transitionTarget);

  let profileStale = false;
  let profileAgeHours: number | null = null;

  if (buildProfile?.guideUrl) {
    if (!buildProfile.sourceCheckedAt) {
      profileStale = true;
    } else {
      const checkedMs = Date.parse(buildProfile.sourceCheckedAt);
      if (Number.isNaN(checkedMs)) {
        profileStale = true;
      } else {
        const ageMs = Math.max(0, nowMs - checkedMs);
        profileAgeHours = Math.round((ageMs / 3_600_000) * 10) / 10;
        profileStale = ageMs >= PROFILE_TTL_MS;
      }
    }
  }

  const attemptMs = buildProfile?.lastCheckAttemptAt ? Date.parse(buildProfile.lastCheckAttemptAt) : Number.NaN;
  const checkRecentlyFailed = Boolean(
    buildProfile?.lastCheckError &&
      !Number.isNaN(attemptMs) &&
      nowMs - attemptMs < PROFILE_RETRY_COOLDOWN_MS
  );

  let evidenceMode: EvidenceMode;
  if (!hasSnapshot) {
    evidenceMode = "guide_text_only";
  } else if (hasTransitionTarget && !transitionTarget!.targetGuideSnapshotHash) {
    evidenceMode = "mixed";
  } else {
    evidenceMode = "pob_calculated";
  }

  return {
    activeCharacterId: char.id,
    characterLabel: char.label,
    buildProfile,
    transitionTarget,
    hasSnapshot,
    ...(inferredFromSnapshot ? { inferredFromSnapshot } : {}),
    needsProfileSetup,
    profileStale,
    profileAgeHours,
    checkRecentlyFailed,
    hasTransitionTarget,
    evidenceMode
  };
}

export const CURRENT_STATE_SCHEMA_VERSION = 2;

type StateMigrationFn = (raw: Record<string, unknown>) => Record<string, unknown>;

function migrateV1ToV2(raw: Record<string, unknown>): Record<string, unknown> {
  const characters = Array.isArray(raw.characters) ? raw.characters : [];
  return {
    ...raw,
    schemaVersion: 2,
    activeCharacterId: typeof raw.activeCharacterId === "string" ? raw.activeCharacterId : null,
    characters
  };
}

const STATE_MIGRATIONS: Record<number, StateMigrationFn> = {
  1: migrateV1ToV2
};

function atomicWriteFileSync(targetPath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID()}`;
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export class LocalStateStore {
  readonly homeDir: string;
  readonly statePath: string;
  readonly stateLockPath: string;
  readonly engineLockPath: string;
  readonly snapshotsDir: string;
  readonly engineDir: string;
  readonly diagnosticsPath: string;

  constructor(homeDir = getPoe2McpHome()) {
    this.homeDir = homeDir;
    this.statePath = path.join(homeDir, "state.json");
    this.stateLockPath = path.join(homeDir, "state.lock");
    this.engineLockPath = path.join(homeDir, "engine.lock");
    this.snapshotsDir = path.join(homeDir, "snapshots");
    this.engineDir = path.join(homeDir, "engine");
    this.diagnosticsPath = path.join(homeDir, "diagnostics.jsonl");
  }

  withStateLock<T>(fn: () => Promise<T> | T, timeoutMs?: number): Promise<T> {
    return withOsLock(this.stateLockPath, fn, timeoutMs);
  }

  withEngineLock<T>(fn: () => Promise<T> | T, timeoutMs?: number): Promise<T> {
    return withOsLock(this.engineLockPath, fn, timeoutMs);
  }

  loadState(): StateFile {
    if (!fs.existsSync(this.statePath)) {
      return { schemaVersion: CURRENT_STATE_SCHEMA_VERSION, activeCharacterId: null, characters: [] };
    }
    const raw = fs.readFileSync(this.statePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const version = parsed?.schemaVersion;
    if (
      typeof version !== "number" ||
      !Number.isInteger(version) ||
      version < 1 ||
      version > CURRENT_STATE_SCHEMA_VERSION ||
      !Array.isArray(parsed.characters)
    ) {
      throw new Poe2McpError({
        errorCode: "ERR_UNSUPPORTED_STATE_VERSION",
        message: `Unsupported state.json schemaVersion: ${String(version)}`,
        retryable: false
      });
    }

    if (version < CURRENT_STATE_SCHEMA_VERSION) {
      const startMs = Date.now();
      const backupPath = path.join(this.homeDir, `state.v${version}.bak.json`);
      if (!fs.existsSync(backupPath)) {
        atomicWriteFileSync(backupPath, raw);
      }

      let current: Record<string, unknown> = parsed;
      let currentVersion = version;
      while (currentVersion < CURRENT_STATE_SCHEMA_VERSION) {
        const migrate = STATE_MIGRATIONS[currentVersion];
        if (!migrate) {
          throw new Poe2McpError({
            errorCode: "ERR_UNSUPPORTED_STATE_VERSION",
            message: `No migration path from state.json schemaVersion ${currentVersion} to ${CURRENT_STATE_SCHEMA_VERSION}.`,
            retryable: false
          });
        }
        current = migrate(current);
        currentVersion = Number(current.schemaVersion);
      }

      const migrated = current as unknown as StateFile;
      atomicWriteFileSync(this.statePath, JSON.stringify(migrated, null, 2));
      this.appendDiagnostic({
        stage: "state_migration",
        durationMs: Date.now() - startMs,
        version: `v${version}->v${CURRENT_STATE_SCHEMA_VERSION}`
      });
      return migrated;
    }

    return parsed as unknown as StateFile;
  }

  async saveState(state: StateFile): Promise<void> {
    await atomicWriteFile(this.statePath, JSON.stringify(state, null, 2));
  }

  loadEngineActive(): EngineActiveFile | null {
    const activePath = path.join(this.engineDir, "active.json");
    if (!fs.existsSync(activePath)) return null;
    return JSON.parse(fs.readFileSync(activePath, "utf8")) as EngineActiveFile;
  }

  async writeEngineActive(activeFile: EngineActiveFile): Promise<void> {
    await this.withStateLock(async () => {
      await atomicWriteFile(path.join(this.engineDir, "active.json"), JSON.stringify(activeFile, null, 2));
    });
  }

  getActiveOrTargetCharacter(state: StateFile, characterId?: string): CharacterRecord {
    const targetId = characterId ?? state.activeCharacterId;
    if (!targetId) {
      throw new Poe2McpError({
        errorCode: "ERR_NO_ACTIVE_CHARACTER",
        message: "No active character is selected.",
        retryable: false
      });
    }
    const found = state.characters.find((c) => c.id === targetId);
    if (!found) {
      throw new Poe2McpError({
        errorCode: "ERR_CHARACTER_NOT_FOUND",
        message: `Character ${targetId} not found.`,
        retryable: false
      });
    }
    return found;
  }

  async registerCharacter(input: {
    label: string;
    provider: ProviderKind;
    characterPageUrl?: string;
    expectedClass?: string;
    expectedAscendancy?: string;
    league?: string;
  }): Promise<CharacterRecord> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const record: CharacterRecord = {
        id: randomUUID(),
        label: input.label,
        provider: input.provider,
        characterPageUrl: input.characterPageUrl ? validatePoeNinjaUrl(input.characterPageUrl) : undefined,
        expectedClass: input.expectedClass,
        expectedAscendancy: input.expectedAscendancy,
        league: input.league,
        stale: false
      };
      state.characters.push(record);
      state.activeCharacterId = record.id;
      await this.saveState(state);
      return record;
    });
  }

  async selectCharacter(characterId: string): Promise<StateFile> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      this.getActiveOrTargetCharacter(state, characterId);
      state.activeCharacterId = characterId;
      await this.saveState(state);
      return state;
    });
  }

  async unlinkCharacter(characterId: string): Promise<StateFile> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const idx = state.characters.findIndex((c) => c.id === characterId);
      if (idx < 0) {
        throw new Poe2McpError({
          errorCode: "ERR_CHARACTER_NOT_FOUND",
          message: `Character ${characterId} not found.`,
          retryable: false
        });
      }
      state.characters.splice(idx, 1);
      if (state.activeCharacterId === characterId) {
        state.activeCharacterId = state.characters[0]?.id ?? null;
      }
      const charSnapDir = path.join(this.snapshotsDir, characterId);
      if (fs.existsSync(charSnapDir)) {
        fs.rmSync(charSnapDir, { recursive: true, force: true });
      }
      await this.saveState(state);
      return state;
    });
  }

  async setGuide(characterId: string | undefined, url: string, variant?: string): Promise<GuideRef> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      const validatedUrl = validateGuideUrl(url);
      const existing = char.guide;
      const sameGuide =
        existing && existing.url === validatedUrl && (existing.variant ?? undefined) === (variant ?? undefined);
      const guide: GuideRef =
        sameGuide && existing.snapshotHash
          ? {
              ...existing,
              attachedAt: new Date().toISOString()
            }
          : {
              guideId: sha256Hex(`${validatedUrl}|${variant ?? ""}`),
              url: validatedUrl,
              kind: "web_url_only",
              attachedAt: new Date().toISOString(),
              variant,
              ...(sameGuide && existing.lastConfirmedStage !== undefined
                ? { lastConfirmedStage: existing.lastConfirmedStage }
                : {})
            };
      char.guide = guide;
      await this.saveState(state);
      return guide;
    });
  }

  async setGuideSnapshot(
    characterId: string | undefined,
    contentHash: string,
    attachedAt: string
  ): Promise<{ character: CharacterRecord; guide: GuideRef }> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      const existing = char.guide;
      const guide: GuideRef = {
        guideId: existing?.guideId ?? sha256Hex(`pob:${contentHash}`),
        url: existing?.url ?? "",
        kind: "pob_link",
        attachedAt,
        snapshotHash: contentHash,
        ...(existing?.variant !== undefined ? { variant: existing.variant } : {}),
        ...(existing?.lastConfirmedStage !== undefined ? { lastConfirmedStage: existing.lastConfirmedStage } : {})
      };
      char.guide = guide;
      await this.saveState(state);
      return { character: char, guide };
    });
  }

  async unlinkGuide(characterId?: string): Promise<void> {
    await this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      delete char.guide;
      await this.saveState(state);
    });
  }

  async setGuideStage(
    characterId: string | undefined,
    stage: string
  ): Promise<{ stage: string; guide?: GuideRef; buildProfile?: BuildProfile }> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      const trimmed = assertBoundedString(stage, "stage", 120, true)!;
      if (char.buildProfile) {
        char.buildProfile.stage = trimmed;
        char.buildProfile.profileUpdatedAt = new Date().toISOString();
        await this.saveState(state);
        return { stage: trimmed, buildProfile: char.buildProfile, ...(char.guide ? { guide: char.guide } : {}) };
      }
      if (!char.guide) {
        throw new Poe2McpError({
          errorCode: "ERR_NO_SNAPSHOT",
          message: "No buildProfile or guide is attached to this character. Set a profile via poe2_build_profile(action='set') first.",
          retryable: false
        });
      }
      char.guide.lastConfirmedStage = trimmed;
      await this.saveState(state);
      return { stage: trimmed, guide: char.guide };
    });
  }

  async setBuildProfile(
    characterId: string | undefined,
    input: BuildProfileInput,
    nowMs: number = Date.now()
  ): Promise<{ characterId: string; buildProfile: BuildProfile }> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      const validated = validateBuildProfileInput(input);
      const nowIso = new Date(nowMs).toISOString();
      const profile: BuildProfile = {
        ...validated,
        profileUpdatedAt: nowIso,
        ...(validated.guideUrl ? { sourceCheckedAt: nowIso } : {})
      };
      char.buildProfile = profile;
      await this.saveState(state);
      return { characterId: char.id, buildProfile: profile };
    });
  }

  async markBuildProfileChecked(
    characterId: string | undefined,
    status: "up_to_date" | "failed",
    error?: string,
    nowMs: number = Date.now()
  ): Promise<{ characterId: string; buildProfile: BuildProfile; profileStale: boolean }> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      if (!char.buildProfile || !char.buildProfile.guideUrl) {
        throw new Poe2McpError({
          errorCode: "ERR_INVALID_INPUT",
          message: "Character has no guideUrl-backed buildProfile to mark as checked.",
          retryable: false
        });
      }
      const nowIso = new Date(nowMs).toISOString();
      char.buildProfile.lastCheckAttemptAt = nowIso;
      if (status === "up_to_date") {
        char.buildProfile.sourceCheckedAt = nowIso;
        delete char.buildProfile.lastCheckError;
      } else {
        char.buildProfile.lastCheckError = sanitizeCheckError(error);
      }
      await this.saveState(state);
      const ctx = computeBuildContext(char, undefined, nowMs);
      return { characterId: char.id, buildProfile: char.buildProfile, profileStale: ctx.profileStale };
    });
  }

  async setTransitionTarget(
    characterId: string | undefined,
    targetInput: BuildProfileInput,
    status: "evaluating" | "in_progress" = "evaluating",
    targetGuideSnapshotHash?: string,
    nowMs: number = Date.now()
  ): Promise<{ characterId: string; transitionTarget: TransitionTarget }> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      const validated = validateBuildProfileInput(targetInput);
      const nowIso = new Date(nowMs).toISOString();
      const targetProfile: BuildProfile = {
        ...validated,
        profileUpdatedAt: nowIso,
        ...(validated.guideUrl ? { sourceCheckedAt: nowIso } : {})
      };
      const transitionTarget: TransitionTarget = {
        target: targetProfile,
        setAt: nowIso,
        status,
        ...(targetGuideSnapshotHash?.trim() ? { targetGuideSnapshotHash: targetGuideSnapshotHash.trim() } : {})
      };
      char.transitionTarget = transitionTarget;
      await this.saveState(state);
      return { characterId: char.id, transitionTarget };
    });
  }

  async commitTransition(
    characterId?: string,
    nowMs: number = Date.now()
  ): Promise<{ characterId: string; buildProfile: BuildProfile; transitionCleared: true }> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      if (!char.transitionTarget) {
        throw new Poe2McpError({
          errorCode: "ERR_INVALID_INPUT",
          message: "No transitionTarget exists for this character.",
          retryable: false
        });
      }
      const nowIso = new Date(nowMs).toISOString();
      const promoted: BuildProfile = {
        ...char.transitionTarget.target,
        profileUpdatedAt: nowIso
      };
      char.buildProfile = promoted;
      delete char.transitionTarget;
      await this.saveState(state);
      return { characterId: char.id, buildProfile: promoted, transitionCleared: true };
    });
  }

  async cancelTransition(
    characterId?: string
  ): Promise<{ characterId: string; transitionCleared: true }> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      delete char.transitionTarget;
      await this.saveState(state);
      return { characterId: char.id, transitionCleared: true };
    });
  }

  async setWorkingPatch(characterId: string | undefined, contentHash: string): Promise<CharacterRecord> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      char.workingPatchXmlHash = contentHash;
      await this.saveState(state);
      return char;
    });
  }

  async clearWorkingPatch(characterId?: string): Promise<CharacterRecord> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      delete char.workingPatchXmlHash;
      await this.saveState(state);
      return char;
    });
  }

  snapshotFilePath(characterId: string, contentHash: string): string {
    return path.join(this.snapshotsDir, characterId, `${contentHash}.xml`);
  }

  readSnapshotXml(characterId: string, contentHash: string): string | null {
    const filePath = this.snapshotFilePath(characterId, contentHash);
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, "utf8");
  }

  async writeImmutableSnapshot(characterId: string, contentHash: string, canonicalXml: string): Promise<void> {
    const filePath = this.snapshotFilePath(characterId, contentHash);
    if (!fs.existsSync(filePath)) {
      await atomicWriteFile(filePath, canonicalXml);
    }
  }

  async stagePendingSnapshot(characterId: string, meta: SnapshotMeta): Promise<void> {
    await this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      char.pendingSnapshot = meta;
      await this.saveState(state);
    });
  }

  async commitActiveSnapshot(characterId: string, meta: SnapshotMeta): Promise<void> {
    await this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      char.activeSnapshot = meta;
      delete char.pendingSnapshot;
      delete char.workingPatchXmlHash;
      char.stale = false;
      delete char.lastRefreshError;
      await this.saveState(state);
    });
  }

  async confirmPendingSnapshot(characterId: string, confirmHash: string): Promise<SnapshotMeta> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      if (!char.pendingSnapshot || char.pendingSnapshot.contentHash !== confirmHash) {
        throw new Poe2McpError({
          errorCode: "ERR_NO_SNAPSHOT",
          message: "No matching pending snapshot found to confirm.",
          retryable: false
        });
      }
      const promoted: SnapshotMeta = {
        ...char.pendingSnapshot,
        identityStatus: "user-confirmed"
      };
      char.activeSnapshot = promoted;
      delete char.pendingSnapshot;
      delete char.workingPatchXmlHash;
      char.stale = false;
      delete char.lastRefreshError;
      await this.saveState(state);
      return promoted;
    });
  }

  async markStale(characterId: string, errorCode: string): Promise<void> {
    await this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      if (char.activeSnapshot) {
        char.stale = true;
        char.lastRefreshError = errorCode;
        await this.saveState(state);
      }
    });
  }

  appendDiagnostic(entry: { stage: string; durationMs: number; errorCode?: string; version: string }): void {
    fs.mkdirSync(this.homeDir, { recursive: true });
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
    const existing = fs.existsSync(this.diagnosticsPath)
      ? fs.readFileSync(this.diagnosticsPath, "utf8").split("\n").filter(Boolean)
      : [];
    existing.push(line);
    const trimmed = existing.slice(-MAX_DIAGNOSTICS_LINES);
    fs.writeFileSync(this.diagnosticsPath, trimmed.join("\n") + "\n", "utf8");
  }

  readDiagnostics(): Array<Record<string, unknown>> {
    if (!fs.existsSync(this.diagnosticsPath)) return [];
    return fs
      .readFileSync(this.diagnosticsPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  async checkAndRecordRefreshCooldown(
    characterId?: string,
    nowMs: number = Date.now()
  ): Promise<{
    characterId: string;
    lastRefreshAt: string;
    nextAllowedAt: string;
    cooldownSeconds: number;
  }> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      const status = getRefreshCooldownStatus(char, nowMs);
      if (status.onCooldown) {
        throw new Poe2McpError({
          errorCode: "ERR_REFRESH_COOLDOWN",
          message: `poe.ninja refresh is on a 1-minute cooldown. Wait ${status.remainingSeconds}s (until ${status.nextAllowedAt}) before refreshing again.`,
          retryable: true
        });
      }
      const lastRefreshAt = new Date(nowMs).toISOString();
      const nextAllowedAt = new Date(nowMs + POE_NINJA_REFRESH_COOLDOWN_MS).toISOString();
      char.lastRefreshAt = lastRefreshAt;
      await this.saveState(state);
      return {
        characterId: char.id,
        lastRefreshAt,
        nextAllowedAt,
        cooldownSeconds: POE_NINJA_REFRESH_COOLDOWN_MS / 1000
      };
    });
  }
}

export function getRefreshCooldownStatus(
  char: CharacterRecord,
  nowMs: number = Date.now()
): RefreshCooldownStatus {
  if (!char.lastRefreshAt) {
    return { onCooldown: false, remainingSeconds: 0, lastRefreshAt: null, nextAllowedAt: null };
  }
  const lastMs = Date.parse(char.lastRefreshAt);
  if (!Number.isFinite(lastMs)) {
    return { onCooldown: false, remainingSeconds: 0, lastRefreshAt: null, nextAllowedAt: null };
  }
  const elapsed = Math.max(0, nowMs - lastMs);
  if (elapsed < POE_NINJA_REFRESH_COOLDOWN_MS) {
    return {
      onCooldown: true,
      remainingSeconds: Math.ceil((POE_NINJA_REFRESH_COOLDOWN_MS - elapsed) / 1000),
      lastRefreshAt: char.lastRefreshAt,
      nextAllowedAt: new Date(lastMs + POE_NINJA_REFRESH_COOLDOWN_MS).toISOString()
    };
  }
  return { onCooldown: false, remainingSeconds: 0, lastRefreshAt: char.lastRefreshAt, nextAllowedAt: null };
}
