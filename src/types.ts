export type ProviderKind = "kakao" | "ggg" | "steam" | "unknown";
export type IdentityStatus = "export-verified" | "user-confirmed" | "unconfirmed";
export type BuildSection = "items" | "skills" | "passives" | "offense" | "defense" | "config";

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
  guide?: GuideRef;
}

export interface StateFile {
  schemaVersion: 1;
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
  items?: Record<string, { name: string; baseType: string; mods: string[] }>;
  skills?: Array<{ slot: string; activeGem: string; supports: string[]; enabled: boolean }>;
  passives?: { allocatedCount: number; keystones: string[]; ascendancyNodes: string[] };
  offense?: { mainSkill: string; totalDps: number; hitDps?: number; critChance?: number };
  defense?: { life: number; energyShield: number; evasion?: number; armour?: number; resistances: Record<string, number> };
  config?: { enemyLevel?: number; activeBuffs: string[]; spiritUsed?: number; spiritMax?: number };
}

export type SimChange =
  | {
      kind: "item_swap";
      candidateId: string;
      slot: string;
      source: { guideItemId: string } | { rawItemText: string };
    }
  | {
      kind: "passive_delta";
      candidateId: string;
      addNodeIds?: number[];
      removeNodeIds?: number[];
    };

export interface DeltaMetrics {
  lifeDelta: number;
  energyShieldDelta: number;
  totalDpsDelta: number;
  totalDpsPercent: number;
  resistanceDeltas: Record<string, number>;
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
