export type ProviderKind = "kakao" | "ggg" | "steam" | "unknown";
export type IdentityStatus = "export-verified" | "user-confirmed" | "unconfirmed";
export type BuildSection = "items" | "skills" | "passives" | "offense" | "defense" | "config";
export type BuildSourceKind = "web_guide" | "pob_guide" | "self_made" | "web_recommended";
export type EvidenceMode = "pob_calculated" | "guide_text_only" | "mixed";

export const PROFILE_TTL_MS = 24 * 60 * 60 * 1000;
export const PROFILE_RETRY_COOLDOWN_MS = 60 * 60 * 1000;
export const POE_NINJA_REFRESH_COOLDOWN_MS = 60 * 1000;

export interface RefreshCooldownStatus {
  onCooldown: boolean;
  remainingSeconds: number;
  lastRefreshAt: string | null;
  nextAllowedAt: string | null;
}

export interface BuildCoreLogic {
  summary: string;
  minLevel?: number;
  requiredAscendancy?: string;
  requiredSkills?: string[];
  requiredKeystones?: string[];
  requiredUniques?: string[];
  minSpirit?: number;
  minAttributes?: {
    str?: number;
    dex?: number;
    int?: number;
  };
}

export interface BuildProfileInput {
  buildName: string;
  sourceKind: BuildSourceKind;
  class: string;
  ascendancy?: string;
  mainSkill: string;
  coreLogic: BuildCoreLogic;
  guideUrl?: string;
  guideVariant?: string;
  stage?: string;
  gamePatch?: string;
  notes?: string;
}

export interface BuildProfile extends BuildProfileInput {
  profileUpdatedAt: string;
  sourceCheckedAt?: string;
  lastCheckAttemptAt?: string;
  lastCheckError?: string;
}

export interface TransitionTarget {
  target: BuildProfile;
  setAt: string;
  status: "evaluating" | "in_progress";
  targetGuideSnapshotHash?: string;
}

export interface InferredSnapshotProfile {
  class: string;
  ascendancy?: string;
  level: number;
  mainSkill?: string;
}

export interface BuildContextResult {
  activeCharacterId: string | null;
  characterLabel?: string;
  buildProfile: BuildProfile | null;
  transitionTarget: TransitionTarget | null;
  hasSnapshot: boolean;
  inferredFromSnapshot?: InferredSnapshotProfile;
  needsProfileSetup: boolean;
  profileStale: boolean;
  profileAgeHours: number | null;
  checkRecentlyFailed: boolean;
  hasTransitionTarget: boolean;
  evidenceMode: EvidenceMode;
}

export interface SnapshotMeta {
  contentHash: string;
  sourceUpdatedAt: string | null;
  localReadAt: string;
  identityStatus: IdentityStatus;
  missingFields: string[];
  class: string;
  ascendancy?: string;
  level: number;
}

export interface GuideRef {
  guideId: string;
  url: string;
  kind: "pob_link" | "local_build_json" | "web_url_only";
  attachedAt: string;
  snapshotHash?: string;
  variant?: string;
  lastConfirmedStage?: string;
}

export interface CharacterRecord {
  id: string;
  label: string;
  provider: ProviderKind;
  characterPageUrl?: string;
  expectedClass?: string;
  expectedAscendancy?: string;
  league?: string;
  activeSnapshot?: SnapshotMeta;
  pendingSnapshot?: SnapshotMeta;
  stale: boolean;
  lastRefreshError?: string;
  lastRefreshAt?: string;
  guide?: GuideRef;
  workingPatchXmlHash?: string;
  buildProfile?: BuildProfile;
  transitionTarget?: TransitionTarget;
}

export interface StateFile {
  schemaVersion: 2;
  activeCharacterId: string | null;
  characters: CharacterRecord[];
}

export interface EngineActiveFile {
  schemaVersion: 1;
  version: string;
  installedAt: string;
  subsetSha256: string;
  lastSelfTest: {
    passed: boolean;
    ranAt: string;
    missingNodeCount: number;
  };
}

export interface DiffSummary {
  levelDelta?: number;
  changedSlots: string[];
  gemChangesCount: number;
  passivePointsDelta?: number;
}

export interface ImportPobResult {
  status: "updated" | "unchanged" | "pending_confirmation" | "rejected";
  characterId: string;
  contentHash?: string;
  pendingHash?: string;
  unchangedReason?: "clipboard_unchanged" | "source_unchanged" | "unknown";
  sourceUpdatedAt: string | null;
  localReadAt: string;
  identityStatus: IdentityStatus | "mismatch";
  stale: boolean;
  class?: string;
  ascendancy?: string;
  level?: number;
  diffSummary?: DiffSummary;
  missingFields: string[];
  profileDriftWarning?: string;
}

export interface ParsedItemSummary {
  name: string;
  baseType: string;
  mods: string[];
  itemId?: string;
  rarity?: string;
  itemLevel?: number;
  quality?: number;
  sockets?: string;
  runes?: string[];
  implicits?: string[];
}

export interface ParsedSkillSummary {
  slot: string;
  activeGem: string;
  supports: string[];
  enabled: boolean;
  activeGemLevel?: number;
  activeGemQuality?: number;
  isMainSkill?: boolean;
  supportDetails?: Array<{ name: string; level?: number; quality?: number; enabled: boolean }>;
}

export interface PassiveNodeSummary {
  id: number;
  name: string;
  kind: "keystone" | "notable" | "ascendancy" | "jewel" | "small";
  stats?: string[];
}

export interface BuildPresetsSummary {
  itemSets: Array<{ id: string; title: string }>;
  skillSets: Array<{ id: string; title: string }>;
  specs: Array<{ index: number; title: string; treeVersion?: string }>;
}

export interface PresetSelection {
  itemSetId?: string;
  skillSetId?: string;
  specIndex?: number;
}

export interface CharacterAttributesSummary {
  str: number;
  dex: number;
  int: number;
  reqStr?: number;
  reqDex?: number;
  reqInt?: number;
  unmetRequirements?: string[];
}

export interface BuildSummaryResult {
  target: "character" | "guide";
  freshness: {
    sourceUpdatedAt: string | null;
    localReadAt: string;
    stale: boolean;
    identityStatus: IdentityStatus;
  };
  missingFields: string[];
  items?: Record<string, ParsedItemSummary>;
  skills?: ParsedSkillSummary[];
  passives?: {
    allocatedCount: number;
    keystones: string[];
    ascendancyNodes: string[];
    allocatedNodeIds?: number[];
    notables?: string[];
    nodeDetails?: PassiveNodeSummary[];
    missingFromGuideNodeIds?: number[];
  };
  offense?: {
    mainSkill: string;
    totalDps: number;
    hitDps?: number;
    critChance?: number;
    attackOrCastSpeed?: number;
    hitChance?: number;
    critMultiplier?: number;
    fullDps?: number;
    dotDps?: number;
    manaCost?: number;
    manaRegen?: number;
  };
  defense?: {
    life: number;
    energyShield: number;
    evasion?: number;
    armour?: number;
    resistances: Record<string, number>;
    totalEhp?: number;
    physMaxHit?: number;
    fireMaxHit?: number;
    coldMaxHit?: number;
    lightningMaxHit?: number;
    chaosMaxHit?: number;
    blockChance?: number;
    lifeRegen?: number;
    esRegen?: number;
    movementSpeed?: number;
  };
  config?: { enemyLevel?: number; activeBuffs: string[]; spiritUsed?: number; spiritMax?: number };
  attributes?: CharacterAttributesSummary;
  presets?: BuildPresetsSummary;
  versionWarning?: string;
}

export type AtomicSimChange =
  | {
      kind: "item_swap";
      candidateId: string;
      slot: string;
      source: { guideItemId: string } | { rawItemText: string } | { clipboard: true };
    }
  | {
      kind: "passive_delta";
      candidateId: string;
      addNodeIds?: number[];
      removeNodeIds?: number[];
    }
  | {
      kind: "skill_change";
      candidateId: string;
      socketGroupIndex?: number;
      setMainSocketGroup?: number;
      addSupports?: Array<{ nameSpec: string; level?: number; quality?: number }>;
      removeSupports?: string[];
      replaceGem?: { from: string; to: string; level?: number; quality?: number };
    }
  | {
      kind: "config_change";
      candidateId: string;
      inputs: Array<{ name: string; boolean?: boolean; number?: number; string?: string }>;
    };

export type SimChange =
  | AtomicSimChange
  | {
      kind: "composite";
      candidateId: string;
      steps: AtomicSimChange[];
    };

export interface DeltaMetrics {
  lifeDelta: number;
  energyShieldDelta: number;
  totalDpsDelta: number;
  totalDpsPercent: number;
  resistanceDeltas: Record<string, number>;
  totalEhpDelta?: number;
  physMaxHitDelta?: number;
  manaCostDelta?: number;
  spiritUsedDelta?: number;
  hitChanceDelta?: number;
  unmetRequirements?: string[];
}

export interface SimCandidateResult {
  candidateId: string;
  error?: string;
  currentConfigDelta?: DeltaMetrics;
  guideAlignedConfigDelta?: {
    delta: DeltaMetrics;
    unmetPrerequisites: string[];
  };
  assumptions: string[];
  unparsedModLines: string[];
  warnings: string[];
}

export interface McpErrorEnvelope {
  errorCode: string;
  message: string;
  retryable: boolean;
  stale?: boolean;
  guidanceKey?: string;
}

export class Poe2McpError extends Error {
  readonly envelope: McpErrorEnvelope;

  constructor(envelope: McpErrorEnvelope) {
    super(envelope.message);
    this.name = "Poe2McpError";
    this.envelope = envelope;
  }
}
