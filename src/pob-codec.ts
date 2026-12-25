import { createHash } from "node:crypto";
import zlib from "node:zlib";
import { XMLParser } from "fast-xml-parser";
import { DiffSummary, IdentityStatus, Poe2McpError } from "./types.js";

export const MAX_RAW_POB_BYTES = 512 * 1024;
export const MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024;

export interface ParsedPobBuild {
  canonicalXml: string;
  contentHash: string;
  className: string;
  ascendancyName?: string;
  level: number;
  characterName?: string;
  accountName?: string;
  league?: string;
  sourceUpdatedAt: string | null;
  identityStatus: IdentityStatus;
  missingFields: string[];
  allocatedNodesCount: number;
  itemsBySlot: Record<string, { name: string; baseType: string; mods: string[] }>;
  skills: Array<{ slot: string; activeGem: string; supports: string[]; enabled: boolean }>;
  configBuffs: string[];
  enemyLevel?: number;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function decodeBase64Url(rawInput: string): Buffer {
  const normalized = rawInput.trim().replace(/\s+/g, "");
  if (!normalized) {
    throw new Poe2McpError({
      errorCode: "ERR_CLIPBOARD_EMPTY",
      message: "No PoB code was provided.",
      retryable: true,
      guidanceKey: "copy_pob_code"
    });
  }
  if (Buffer.byteLength(normalized, "utf8") > MAX_RAW_POB_BYTES) {
    throw new Poe2McpError({
      errorCode: "ERR_INPUT_TOO_LARGE",
      message: "Input exceeds the 512 KB limit.",
      retryable: false
    });
  }
  if (!/^[A-Za-z0-9\-_+/=]+$/.test(normalized)) {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_ENCODING",
      message: "Input is not a valid base64url PoB code.",
      retryable: true
    });
  }
  let b64 = normalized.replace(/-/g, "+").replace(/_/g, "/");
  const mod = b64.length % 4;
  if (mod === 1) {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_ENCODING",
      message: "Input has invalid base64url length.",
      retryable: true
    });
  }
  if (mod === 2) b64 += "==";
  if (mod === 3) b64 += "=";
  return Buffer.from(b64, "base64");
}

function inflateSingleStream(compressed: Buffer, rawDeflate: boolean, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const stream = rawDeflate ? zlib.createInflateRaw() : zlib.createInflate();
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Poe2McpError) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      reject(err);
    };

    stream.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(
          new Poe2McpError({
            errorCode: "ERR_DECOMPRESSION_LIMIT",
            message: "Decompressed payload exceeded the 4 MB safety limit.",
            retryable: false
          })
        );
        return;
      }
      chunks.push(chunk);
    });

    stream.on("error", () => {
      fail(
        new Poe2McpError({
          errorCode: "ERR_INVALID_ENCODING",
          message: "Failed to inflate compressed PoB payload.",
          retryable: true
        })
      );
    });

    stream.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });

    stream.end(compressed);
  });
}

export async function inflateBounded(compressed: Buffer, maxBytes = MAX_DECOMPRESSED_BYTES): Promise<Buffer> {
  try {
    return await inflateSingleStream(compressed, false, maxBytes);
  } catch (err) {
    if (err instanceof Poe2McpError && err.envelope.errorCode === "ERR_DECOMPRESSION_LIMIT") {
      throw err;
    }
    return await inflateSingleStream(compressed, true, maxBytes);
  }
}

export function canonicalizeXml(xmlBytes: Buffer): string {
  return xmlBytes.toString("utf8").trim().replace(/\r\n/g, "\n");
}

type XmlNode = Record<string, unknown>;

function asNodeArray(val: unknown): XmlNode[] {
  if (!val || typeof val !== "object") return [];
  if (Array.isArray(val)) {
    return val.filter((v): v is XmlNode => Boolean(v && typeof v === "object"));
  }
  return [val as XmlNode];
}

function parseItemText(rawText: string): { name: string; baseType: string; mods: string[] } {
  const lines = rawText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const withoutRarity = lines[0]?.startsWith("Rarity:") ? lines.slice(1) : lines;
  const name = withoutRarity[0] ?? "Unknown Item";
  const baseType = withoutRarity[1] ?? name;
  const mods = withoutRarity.slice(2).filter((l) => !l.startsWith("Unique ID:") && !l.startsWith("Implicits:"));
  return { name, baseType, mods };
}

export function parseAndValidatePobXml(
  canonicalXml: string,
  expected?: { className?: string; ascendancyName?: string; confirmMismatch?: boolean }
): ParsedPobBuild {
  if (/<!DOCTYPE\b|<!ENTITY\b/i.test(canonicalXml)) {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_XML",
      message: "XML DOCTYPE and entity declarations are prohibited.",
      retryable: false
    });
  }

  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    processEntities: false,
    allowBooleanAttributes: true
  });

  let parsed: Record<string, unknown>;
  try {
    parsed = parser.parse(canonicalXml) as Record<string, unknown>;
  } catch {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_XML",
      message: "Malformed XML payload.",
      retryable: true
    });
  }

  if (parsed.PathOfBuilding && !parsed.PathOfBuilding2) {
    throw new Poe2McpError({
      errorCode: "ERR_WRONG_GAME_OR_CLASS",
      message: "PoE1 PathOfBuilding XML detected; PoE2 PathOfBuilding2 format is required.",
      retryable: false
    });
  }

  const root = parsed.PathOfBuilding2 as Record<string, unknown> | undefined;
  if (!root || typeof root !== "object") {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_XML",
      message: "Missing PathOfBuilding2 root element.",
      retryable: true
    });
  }

  const build = (root.Build as Record<string, unknown> | undefined) ?? {};
  const className = typeof build["@_className"] === "string" ? build["@_className"].trim() : "";
  const rawAsc = typeof build["@_ascendClassName"] === "string" ? build["@_ascendClassName"].trim() : "";
  const ascendancyName = rawAsc && rawAsc !== "None" ? rawAsc : undefined;
  const level = Number(build["@_level"] ?? 1) || 1;

  if (!className) {
    throw new Poe2McpError({
      errorCode: "ERR_INVALID_XML",
      message: "Build element is missing className.",
      retryable: true
    });
  }

  if (!expected?.confirmMismatch) {
    if (expected?.className && expected.className.toLowerCase() !== className.toLowerCase()) {
      throw new Poe2McpError({
        errorCode: "ERR_WRONG_GAME_OR_CLASS",
        message: `Class mismatch: expected ${expected.className}, got ${className}.`,
        retryable: false
      });
    }
    if (
      expected?.ascendancyName &&
      ascendancyName &&
      expected.ascendancyName.toLowerCase() !== ascendancyName.toLowerCase()
    ) {
      throw new Poe2McpError({
        errorCode: "ERR_WRONG_GAME_OR_CLASS",
        message: `Ascendancy mismatch: expected ${expected.ascendancyName}, got ${ascendancyName}.`,
        retryable: false
      });
    }
  }

  const characterName =
    typeof build["@_characterName"] === "string" && build["@_characterName"].trim()
      ? build["@_characterName"].trim()
      : undefined;
  const accountName =
    typeof build["@_accountName"] === "string" && build["@_accountName"].trim()
      ? build["@_accountName"].trim()
      : undefined;
  const league =
    typeof build["@_league"] === "string" && build["@_league"].trim() ? build["@_league"].trim() : undefined;

  const missingFields: string[] = [];
  if (!characterName) missingFields.push("characterName");
  if (!accountName) missingFields.push("accountName");
  if (!league) missingFields.push("league");

  const tree = root.Tree as XmlNode | undefined;
  const specs = asNodeArray(tree?.Spec);
  const activeSpecIdx = Number(tree?.["@_activeSpec"] ?? 1);
  const firstSpec =
    (Number.isInteger(activeSpecIdx) && activeSpecIdx >= 1 ? specs[activeSpecIdx - 1] : undefined) ?? specs[0];
  const nodesStr = typeof firstSpec?.["@_nodes"] === "string" ? firstSpec["@_nodes"].trim() : "";
  const allocatedNodesCount = nodesStr ? nodesStr.split(",").filter(Boolean).length : 0;

  const itemsSection = root.Items as XmlNode | undefined;
  const itemById = new Map<string, { name: string; baseType: string; mods: string[] }>();
  for (const itemNode of asNodeArray(itemsSection?.Item)) {
    const id = String(itemNode["@_id"] ?? "");
    const text = typeof itemNode["#text"] === "string" ? itemNode["#text"] : "";
    if (id) {
      itemById.set(id, parseItemText(text));
    }
  }
  const itemsBySlot: Record<string, { name: string; baseType: string; mods: string[] }> = {};
  const itemSets = asNodeArray(itemsSection?.ItemSet);
  const activeItemSetId =
    itemsSection?.["@_activeItemSet"] !== undefined ? String(itemsSection["@_activeItemSet"]) : "";
  const activeSet =
    (activeItemSetId ? itemSets.find((s) => String(s["@_id"] ?? "") === activeItemSetId) : undefined) ?? itemSets[0];
  for (const slotNode of asNodeArray(activeSet?.Slot)) {
    const slotName = typeof slotNode["@_name"] === "string" ? slotNode["@_name"] : "";
    const itemId = String(slotNode["@_itemId"] ?? "");
    const parsedItem = itemById.get(itemId);
    if (slotName && parsedItem) {
      itemsBySlot[slotName] = parsedItem;
    }
  }

  const skillsSection = root.Skills as XmlNode | undefined;
  const skillSets = asNodeArray(skillsSection?.SkillSet);
  const activeSkillSetId =
    skillsSection?.["@_activeSkillSet"] !== undefined ? String(skillsSection["@_activeSkillSet"]) : "";
  const activeSkillSet =
    skillSets.length > 0
      ? (activeSkillSetId ? skillSets.find((s) => String(s["@_id"] ?? "") === activeSkillSetId) : undefined) ??
        skillSets[0]
      : undefined;
  const rawSkills = activeSkillSet ? asNodeArray(activeSkillSet.Skill) : asNodeArray(skillsSection?.Skill);
  const skills: Array<{ slot: string; activeGem: string; supports: string[]; enabled: boolean }> = [];
  for (const sk of rawSkills) {
    const gems = asNodeArray(sk.Gem);
    const activeGem = typeof gems[0]?.["@_nameSpec"] === "string" ? gems[0]["@_nameSpec"] : "Unknown";
    const supports = gems
      .slice(1)
      .map((g) => (typeof g["@_nameSpec"] === "string" ? g["@_nameSpec"] : ""))
      .filter(Boolean);
    skills.push({
      slot: typeof sk["@_slot"] === "string" ? sk["@_slot"] : "Unspecified",
      activeGem,
      supports,
      enabled: sk["@_enabled"] !== "false"
    });
  }
  if (skills.length === 0) {
    missingFields.push("skills");
  }

  const configSection = root.Config as XmlNode | undefined;
  const configSets = asNodeArray(configSection?.ConfigSet);
  const activeConfigSetId =
    configSection?.["@_activeConfigSet"] !== undefined ? String(configSection["@_activeConfigSet"]) : "";
  const activeConfigSet =
    configSets.length > 0
      ? (activeConfigSetId ? configSets.find((s) => String(s["@_id"] ?? "") === activeConfigSetId) : undefined) ??
        configSets[0]
      : undefined;
  const configInputs = activeConfigSet ? asNodeArray(activeConfigSet.Input) : asNodeArray(configSection?.Input);
  const configBuffs = configInputs
    .filter((i) => i["@_boolean"] === "true")
    .map((i) => String(i["@_name"] ?? ""))
    .filter(Boolean);
  const enemyLevelInput = configInputs.find((i) => i["@_name"] === "enemyLevel" && i["@_number"] !== undefined);
  const enemyLevelRaw = enemyLevelInput ? Number(enemyLevelInput["@_number"]) : NaN;
  const enemyLevel = Number.isFinite(enemyLevelRaw) && enemyLevelRaw > 0 ? enemyLevelRaw : undefined;

  const identityStatus: IdentityStatus = characterName && league ? "export-verified" : "unconfirmed";

  return {
    canonicalXml,
    contentHash: sha256Hex(canonicalXml),
    className,
    ascendancyName,
    level,
    characterName,
    accountName,
    league,
    sourceUpdatedAt: null,
    identityStatus,
    missingFields,
    allocatedNodesCount,
    itemsBySlot,
    skills,
    configBuffs,
    ...(enemyLevel !== undefined ? { enemyLevel } : {})
  };
}

export async function decodePobCode(
  rawCode: string,
  expected?: { className?: string; ascendancyName?: string; confirmMismatch?: boolean }
): Promise<ParsedPobBuild> {
  const compressed = decodeBase64Url(rawCode);
  const xmlBytes = await inflateBounded(compressed, MAX_DECOMPRESSED_BYTES);
  const canonicalXml = canonicalizeXml(xmlBytes);
  return parseAndValidatePobXml(canonicalXml, expected);
}

export function computeInMemoryDiff(prev: ParsedPobBuild | undefined, next: ParsedPobBuild): DiffSummary {
  if (!prev) {
    return {
      changedSlots: Object.keys(next.itemsBySlot),
      gemChangesCount: next.skills.length
    };
  }
  const allSlots = new Set([...Object.keys(prev.itemsBySlot), ...Object.keys(next.itemsBySlot)]);
  const changedSlots: string[] = [];
  for (const slot of allSlots) {
    const a = JSON.stringify(prev.itemsBySlot[slot] ?? null);
    const b = JSON.stringify(next.itemsBySlot[slot] ?? null);
    if (a !== b) changedSlots.push(slot);
  }
  return {
    levelDelta: next.level - prev.level,
    changedSlots,
    gemChangesCount: Math.abs(next.skills.length - prev.skills.length),
    passivePointsDelta: next.allocatedNodesCount - prev.allocatedNodesCount
  };
}
