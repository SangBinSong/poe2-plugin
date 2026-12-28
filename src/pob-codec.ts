import { createHash } from "node:crypto";
import zlib from "node:zlib";
import { XMLParser } from "fast-xml-parser";
import {
  BuildPresetsSummary,
  DiffSummary,
  IdentityStatus,
  ParsedItemSummary,
  ParsedSkillSummary,
  Poe2McpError,
  PresetSelection
} from "./types.js";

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
  allocatedNodeIds: number[];
  treeVersion?: string;
  availablePresets: BuildPresetsSummary;
  itemsBySlot: Record<string, ParsedItemSummary>;
  skills: ParsedSkillSummary[];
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

const ITEM_METADATA_PREFIXES = [
  "Rarity:",
  "Unique ID:",
  "Item Level:",
  "Quality:",
  "Sockets:",
  "LevelReq:",
  "Armour:",
  "Evasion:",
  "Energy Shield:",
  "Physical Damage:",
  "Elemental Damage:",
  "Critical Hit Chance:",
  "Attacks per Second:",
  "Weapon Range:",
  "Crafted:",
  "Prefix:",
  "Suffix:",
  "Variant:",
  "Selected Variant:",
  "League:",
  "Radius:",
  "Limited to:",
  "Implicits:",
  "Rune:",
  "Soul Core:"
];

function isItemMetadataLine(line: string): boolean {
  return ITEM_METADATA_PREFIXES.some((prefix) => line.startsWith(prefix));
}

function parseOptionalNumber(val: unknown): number | undefined {
  if (val === undefined || val === null || val === "") return undefined;
  const num = Number(val);
  return Number.isFinite(num) ? num : undefined;
}

export function parseItemText(rawText: string, itemId?: string): ParsedItemSummary {
  const lines = rawText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  let idx = 0;
  let rarity: string | undefined;
  if (lines[idx]?.startsWith("Rarity:")) {
    const parsedRarity = lines[idx].slice("Rarity:".length).trim();
    if (parsedRarity) {
      rarity = parsedRarity;
    }
    idx += 1;
  }

  const upperRarity = rarity?.toUpperCase();
  const maxTitleLines = upperRarity === "NORMAL" || upperRarity === "MAGIC" ? 1 : 2;
  const titleLines: string[] = [];
  while (idx < lines.length && titleLines.length < maxTitleLines && !isItemMetadataLine(lines[idx])) {
    titleLines.push(lines[idx]);
    idx += 1;
  }
  const name = titleLines[0] ?? "Unknown Item";
  const baseType = titleLines[1] ?? name;

  let itemLevel: number | undefined;
  let quality: number | undefined;
  let sockets: string | undefined;
  const runes: string[] = [];
  const implicits: string[] = [];
  const mods: string[] = [];
  let implicitsRemaining = 0;

  for (const line of lines.slice(idx)) {
    if (line.startsWith("Item Level:")) {
      const m = /^Item Level:\s*(\d+)/.exec(line);
      if (m) itemLevel = parseInt(m[1], 10);
      continue;
    }
    if (line.startsWith("Quality:")) {
      const m = /^Quality:\s*\+?(\d+)/.exec(line);
      if (m) quality = parseInt(m[1], 10);
      continue;
    }
    if (line.startsWith("Sockets:")) {
      const value = line.slice("Sockets:".length).trim();
      if (value) sockets = value;
      continue;
    }
    if (line.startsWith("Rune:")) {
      const value = line.slice("Rune:".length).trim();
      if (value) runes.push(value);
      continue;
    }
    if (line.startsWith("Soul Core:")) {
      const value = line.slice("Soul Core:".length).trim();
      if (value) runes.push(value);
      continue;
    }
    if (line.startsWith("Implicits:")) {
      const m = /^Implicits:\s*(\d+)/.exec(line);
      if (m) implicitsRemaining = parseInt(m[1], 10);
      continue;
    }
    if (isItemMetadataLine(line)) {
      continue;
    }
    if (implicitsRemaining > 0) {
      implicits.push(line);
      implicitsRemaining -= 1;
    } else {
      mods.push(line);
    }
  }

  return {
    name,
    baseType,
    mods,
    ...(itemId ? { itemId } : {}),
    ...(rarity ? { rarity } : {}),
    ...(itemLevel !== undefined ? { itemLevel } : {}),
    ...(quality !== undefined ? { quality } : {}),
    ...(sockets ? { sockets } : {}),
    ...(runes.length > 0 ? { runes } : {}),
    ...(implicits.length > 0 ? { implicits } : {})
  };
}

export function parseAndValidatePobXml(
  canonicalXml: string,
  expected?: { className?: string; ascendancyName?: string; confirmMismatch?: boolean },
  preset?: PresetSelection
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
  const specPresets = specs.map((s, idx) => {
    const title =
      typeof s["@_title"] === "string" && s["@_title"].trim() ? s["@_title"].trim() : `Tree ${idx + 1}`;
    const tv =
      typeof s["@_treeVersion"] === "string" && s["@_treeVersion"].trim()
        ? s["@_treeVersion"].trim()
        : undefined;
    return { index: idx + 1, title, ...(tv ? { treeVersion: tv } : {}) };
  });
  const activeSpecIdx = Number(tree?.["@_activeSpec"] ?? 1);
  const requestedSpec =
    preset?.specIndex !== undefined &&
    Number.isInteger(preset.specIndex) &&
    preset.specIndex >= 1 &&
    preset.specIndex <= specs.length
      ? specs[preset.specIndex - 1]
      : undefined;
  const selectedSpec =
    requestedSpec ??
    (Number.isInteger(activeSpecIdx) && activeSpecIdx >= 1 ? specs[activeSpecIdx - 1] : undefined) ??
    specs[0];
  const nodesStr = typeof selectedSpec?.["@_nodes"] === "string" ? selectedSpec["@_nodes"].trim() : "";
  const allocatedNodeIds = nodesStr
    ? nodesStr
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
        .map(Number)
        .filter(Number.isInteger)
    : [];
  const allocatedNodesCount = allocatedNodeIds.length;
  const treeVersion =
    typeof selectedSpec?.["@_treeVersion"] === "string" && selectedSpec["@_treeVersion"].trim()
      ? selectedSpec["@_treeVersion"].trim()
      : undefined;

  const itemsSection = root.Items as XmlNode | undefined;
  const itemById = new Map<string, ParsedItemSummary>();
  for (const itemNode of asNodeArray(itemsSection?.Item)) {
    const id = String(itemNode["@_id"] ?? "");
    const text = typeof itemNode["#text"] === "string" ? itemNode["#text"] : "";
    if (id) {
      itemById.set(id, parseItemText(text, id));
    }
  }
  const itemsBySlot: Record<string, ParsedItemSummary> = {};
  const itemSets = asNodeArray(itemsSection?.ItemSet);
  const itemSetPresets = itemSets.map((s, idx) => ({
    id: String(s["@_id"] ?? idx + 1),
    title:
      typeof s["@_title"] === "string" && s["@_title"].trim() ? s["@_title"].trim() : `Item Set ${idx + 1}`
  }));
  const activeItemSetId =
    itemsSection?.["@_activeItemSet"] !== undefined ? String(itemsSection["@_activeItemSet"]) : "";
  const requestedItemSet = preset?.itemSetId
    ? itemSets.find((s) => String(s["@_id"] ?? "") === preset.itemSetId)
    : undefined;
  const activeSet =
    requestedItemSet ??
    (activeItemSetId ? itemSets.find((s) => String(s["@_id"] ?? "") === activeItemSetId) : undefined) ??
    itemSets[0];
  for (const slotNode of asNodeArray(activeSet?.Slot)) {
    const slotName = typeof slotNode["@_name"] === "string" ? slotNode["@_name"] : "";
    const itemId = String(slotNode["@_itemId"] ?? "");
    const parsedItem = itemById.get(itemId);
    if (slotName && parsedItem) {
      itemsBySlot[slotName] = parsedItem;
    }
  }

  const rawMainSocketGroup = Number(build["@_mainSocketGroup"] ?? 1);
  const mainSocketGroup =
    Number.isInteger(rawMainSocketGroup) && rawMainSocketGroup >= 1 ? rawMainSocketGroup : 1;

  const skillsSection = root.Skills as XmlNode | undefined;
  const skillSets = asNodeArray(skillsSection?.SkillSet);
  const skillSetPresets = skillSets.map((s, idx) => ({
    id: String(s["@_id"] ?? idx + 1),
    title:
      typeof s["@_title"] === "string" && s["@_title"].trim() ? s["@_title"].trim() : `Skill Set ${idx + 1}`
  }));
  const activeSkillSetId =
    skillsSection?.["@_activeSkillSet"] !== undefined ? String(skillsSection["@_activeSkillSet"]) : "";
  const requestedSkillSet = preset?.skillSetId
    ? skillSets.find((s) => String(s["@_id"] ?? "") === preset.skillSetId)
    : undefined;
  const activeSkillSet =
    skillSets.length > 0
      ? requestedSkillSet ??
        (activeSkillSetId ? skillSets.find((s) => String(s["@_id"] ?? "") === activeSkillSetId) : undefined) ??
        skillSets[0]
      : undefined;
  const rawSkills = activeSkillSet ? asNodeArray(activeSkillSet.Skill) : asNodeArray(skillsSection?.Skill);
  const skills: ParsedSkillSummary[] = [];
  for (let idx = 0; idx < rawSkills.length; idx += 1) {
    const sk = rawSkills[idx];
    const gems = asNodeArray(sk.Gem);
    const firstGem = gems[0];
    const activeGem = typeof firstGem?.["@_nameSpec"] === "string" ? firstGem["@_nameSpec"] : "Unknown";
    const activeGemLevel = parseOptionalNumber(firstGem?.["@_level"]);
    const activeGemQuality = parseOptionalNumber(firstGem?.["@_quality"]);
    const isMainSkill = idx + 1 === mainSocketGroup;
    const supportDetails = gems
      .slice(1)
      .filter((g) => typeof g["@_nameSpec"] === "string" && g["@_nameSpec"].trim().length > 0)
      .map((g) => {
        const level = parseOptionalNumber(g["@_level"]);
        const quality = parseOptionalNumber(g["@_quality"]);
        return {
          name: g["@_nameSpec"] as string,
          ...(level !== undefined ? { level } : {}),
          ...(quality !== undefined ? { quality } : {}),
          enabled: g["@_enabled"] !== "false"
        };
      });
    const supports = supportDetails.map((s) => s.name);
    skills.push({
      slot: typeof sk["@_slot"] === "string" ? sk["@_slot"] : "Unspecified",
      activeGem,
      supports,
      enabled: sk["@_enabled"] !== "false",
      ...(activeGemLevel !== undefined ? { activeGemLevel } : {}),
      ...(activeGemQuality !== undefined ? { activeGemQuality } : {}),
      isMainSkill,
      supportDetails
    });
  }
  if (skills.length === 0) {
    missingFields.push("skills");
  }

  const availablePresets: BuildPresetsSummary = {
    itemSets: itemSetPresets,
    skillSets: skillSetPresets,
    specs: specPresets
  };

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
    allocatedNodeIds,
    ...(treeVersion ? { treeVersion } : {}),
    availablePresets,
    itemsBySlot,
    skills,
    configBuffs,
    ...(enemyLevel !== undefined ? { enemyLevel } : {})
  };
}

export async function decodePobCode(
  rawCode: string,
  expected?: { className?: string; ascendancyName?: string; confirmMismatch?: boolean },
  preset?: PresetSelection
): Promise<ParsedPobBuild> {
  const compressed = decodeBase64Url(rawCode);
  const xmlBytes = await inflateBounded(compressed, MAX_DECOMPRESSED_BYTES);
  const canonicalXml = canonicalizeXml(xmlBytes);
  return parseAndValidatePobXml(canonicalXml, expected, preset);
}

function skillFingerprint(skill: ParsedSkillSummary): string {
  return JSON.stringify({
    slot: skill.slot,
    activeGem: skill.activeGem,
    activeGemLevel: skill.activeGemLevel ?? null,
    activeGemQuality: skill.activeGemQuality ?? null,
    enabled: skill.enabled,
    supports: skill.supports,
    supportDetails: skill.supportDetails ?? null
  });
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
  const maxSkills = Math.max(prev.skills.length, next.skills.length);
  let gemChangesCount = 0;
  for (let i = 0; i < maxSkills; i += 1) {
    const a = prev.skills[i];
    const b = next.skills[i];
    if (!a || !b || skillFingerprint(a) !== skillFingerprint(b)) {
      gemChangesCount += 1;
    }
  }
  return {
    levelDelta: next.level - prev.level,
    changedSlots,
    gemChangesCount,
    passivePointsDelta: next.allocatedNodesCount - prev.allocatedNodesCount
  };
}
