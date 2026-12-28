import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  CharacterRecord,
  EngineActiveFile,
  GuideRef,
  Poe2McpError,
  ProviderKind,
  SnapshotMeta,
  StateFile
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
      return { schemaVersion: 1, activeCharacterId: null, characters: [] };
    }
    const raw = fs.readFileSync(this.statePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<StateFile>;
    if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.characters)) {
      throw new Poe2McpError({
        errorCode: "ERR_UNSUPPORTED_STATE_VERSION",
        message: `Unsupported state.json schemaVersion: ${String(parsed.schemaVersion)}`,
        retryable: false
      });
    }
    return parsed as StateFile;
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

  async setGuideStage(characterId: string | undefined, stage: string): Promise<GuideRef> {
    return this.withStateLock(async () => {
      const state = this.loadState();
      const char = this.getActiveOrTargetCharacter(state, characterId);
      const trimmed = stage.trim();
      if (!trimmed) {
        throw new Poe2McpError({
          errorCode: "ERR_INVALID_INPUT",
          message: "Guide stage must be a non-empty string.",
          retryable: false
        });
      }
      if (!char.guide) {
        throw new Poe2McpError({
          errorCode: "ERR_NO_SNAPSHOT",
          message: "No guide is attached to this character.",
          retryable: false
        });
      }
      char.guide.lastConfirmedStage = trimmed;
      await this.saveState(state);
      return char.guide;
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
}
